package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"github.com/dop251/goja"
	"regexp"
	"strings"
	"testing"
)

func TestRules(t *testing.T) {
	for _, v := range []struct {
		name     string
		args     any
		contains string
	}{
		{"history", object{"text": "#1234\npwd\nls", "truncated": false}, "pwd"},
		{"operation", object{"kind": "performance", "input": object{}}, "performance"},
		{"validate", object{snippetDoc: `{"version":1,"entries":[]}`, vaultDoc: `{"version":1,"entries":[],"bindings":[]}`}, "true"},
		{"merge", object{"incoming": object{snippetDoc: `{"version":1,"entries":[{"id":"d4ddccac-3f0b-4ba8-88e0-e4258fd38f67","command":"pwd","name":"test","createdAt":1,"updatedAt":1}]}`}, "local": object{}}, "pwd"},
	} {
		t.Run(v.name, func(t *testing.T) {
			raw, err := rule(v.name, v.args)
			if err != nil || !json.Valid(raw) || !bytes.Contains(raw, []byte(v.contains)) {
				t.Fatal("rules failed", err)
			}
		})
	}
}

func TestAccountReaders(t *testing.T) {
	for _, op := range []string{"ssh:is-root-session", "ssh:list-linux-users", "ssh:initialization-used", "ssh:root-policy"} {
		t.Run(op, func(t *testing.T) {
			calls := 0
			_, err := evaluate("sessionRules", object{"action": op}, func(vm *goja.Runtime) error {
				return vm.Set("sessionRead", func(cmd, input string, limit, timeout int) string {
					calls++
					answer := "0"
					if calls == 2 {
						if op == "ssh:initialization-used" {
							answer = "available"
						}
						if op == "ssh:root-policy" {
							answer = "yes"
						}
					}
					return string(encode(object{"code": 0, "output": answer}))
				})
			})
			if err != nil || calls == 0 {
				t.Fatalf("read failed calls=%d err=%v", calls, err)
			}
		})
	}
}

func TestOriginalOperations(t *testing.T) {
	for _, tc := range []struct {
		kind, uid, reply string
		ok               bool
	}{
		{"performance", "1000", `{"data":{"cpu":1}}`, true},
		{"softwareInventory", "0", `{"data":{"databases":{}}}`, true},
		{"serviceAction", "1000", "", false},
		{"performance", "nested-ssh", `{"data":{"cpu":1}}`, true},
		{"firewall", "nested-ssh", "", false},
		{"softwareInventory", "nested-ssh", "", false},
	} {
		t.Run(tc.kind+tc.uid, func(t *testing.T) {
			calls := 0
			raw, err := evaluate("sessionRules", object{"action": "actions", "actionName": "ssh:operation", "kind": tc.kind, "host": object{"username": "fixture"}}, func(vm *goja.Runtime) error {
				vm.Set("sessionCheck", func() {})
				vm.Set("sessionStatus", func() string { return `{"state":"connected","revision":0}` })
				vm.Set("sessionRead", func(cmd, script string, limit, ms int) string {
					return string(encode(object{"code": 0, "output": tc.uid}))
				})
				return vm.Set("sessionExec", func(cmd, body string, ms int, install bool) string {
					calls++
					if ms <= 0 || len(cmd) < 100 || !json.Valid([]byte(body)) || install {
						t.Fatal("unexpected exec")
					}
					return string(encode(object{"code": 0, "output": tc.reply}))
				})
			})
			if (err == nil) != tc.ok || tc.ok != (calls == 1) || tc.ok && !bytes.Contains(raw, []byte("result")) {
				t.Fatal("operation check", err, calls)
			}
		})
	}
}

func TestOriginalAccountMaintenance(t *testing.T) {
	host := fixtureHost(22)
	host["username"] = "fixture"
	input := object{"username": "fixture", "mode": "maintenance", "sudo": false, "rootPolicy": "yes"}
	for _, verified := range []bool{false, true} {
		operations := 0
		_, err := evaluate("sessionRules", object{"action": "actions", "actionName": "ssh:create-account", "kind": "account", "host": host, "params": []any{input}}, func(vm *goja.Runtime) error {
			vm.Set("sessionCheck", func() {})
			vm.Set("sessionStatus", func() string { return `{"state":"connected","revision":0}` })
			vm.Set("sessionNamespace", func(user string) string { return "termdesk-sudo-" + strings.Repeat("1", 64) })
			return vm.Set("sessionRead", func(cmd, script string, limit, ms int) string {
				operations++
				if !verified {
					return `{"code":0,"output":"1000"}`
				}
				output := "0"
				if operations >= 3 {
					output = "yes"
				}
				return string(encode(object{"code": 0, "output": output}))
			})
		})
		if verified && (err != nil || operations < 3) || !verified && (err == nil || operations > 1) {
			t.Fatal("verification guard", verified, operations, err)
		}
	}
}

func TestTerminalTool(t *testing.T) {
	calls := 0
	_, err := evaluate("sessionRules", object{"action": "actions", "actionName": "ssh:operation", "kind": "directories", "input": object{"path": "/tmp"}, "host": object{"username": "fixture"}}, func(vm *goja.Runtime) error {
		vm.Set("sessionCheck", func() {})
		vm.Set("sessionStatus", func() string { return `{"state":"connected","revision":0}` })
		return vm.Set("sessionExec", func() string {
			calls++
			return string(encode(object{"code": 0, "output": `{"error":"Permission denied"}`}))
		})
	})
	if err == nil || calls != 1 {
		t.Fatal("unexpected scan fallback", calls, err)
	}
}

func TestElevatedTerminalLock(t *testing.T) {
	c := &connection{s: &service{}, ctx: context.Background(), state: "connected"}
	c.line = "root# "
	locked := false
	writes := 0
	raw, err := evaluate("sessionRules", object{"action": "actions", "actionName": "ssh:operation", "kind": "setZoneTarget", "input": object{"zone": "public", "target": "DROP", "previous": "default", "confirmReload": true}, "host": object{"username": "fixture"}}, func(vm *goja.Runtime) error {
		if err := c.actionVM(vm, c.ctx, 0, &job{}); err != nil {
			return err
		}
		vm.Set("sessionInputLock", func(value bool) {
			if locked == value {
				t.Fatal("unexpected lock transition")
			}
			locked = value
		})
		vm.Set("sessionRead", func(cmd, script string) string {
			output := "0"
			if strings.Contains(cmd, "mktemp") {
				output = "/tmp/termdesk-op.0123456789ab"
			}
			if strings.Contains(cmd, "SSH_CONNECTION") {
				output = "192.0.2.1 1111 192.0.2.2 22"
			}
			return string(encode(object{"code": 0, "output": output}))
		})
		return vm.Set("sessionTerminal", func(cmd string, ms int, ready func(), step func(string) string) {
			writes++
			marker := regexp.MustCompile("TD_[a-f0-9]{32}").FindString(cmd)
			if !locked || marker == "" || ms <= 0 || strings.Contains(cmd, "DROP") {
				t.Fatal("unsafe dispatch")
			}
			ready()
			reply := "\r\n" + marker + "\r\n" + marker + "|{\"data\":{\"target\":\"DROP\"}}\r\n" + marker + "|" + marker + ":0\r\nroot# "
			step(base64.StdEncoding.EncodeToString([]byte(reply)))
		})
	})
	if err != nil || locked || writes != 1 || !bytes.Contains(raw, []byte("DROP")) {
		t.Fatal("elevated operation", err, locked, writes)
	}
}
