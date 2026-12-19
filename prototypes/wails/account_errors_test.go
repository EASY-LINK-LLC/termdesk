package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"regexp"
	"strings"
	"testing"

	"github.com/dop251/goja"
)

// Exercise the original renderer payload and bundled account rules without
// opening an SSH connection, executing commands, or reading a user profile.
func TestAccountTerminalResults(t *testing.T) {
	for _, tc := range []struct {
		name          string
		code          int
		want, pending string
	}{
		{"exists", 22, "账户已存在，请更换用户名", ""},
		{"busy", 32, "服务器正在处理其他账户操作，请稍后重试", ""},
		{"rootChanged", 20, "当前终端已退出 root，请重新提权并刷新", ""},
		{"partial", 39, "", "keys"},
		{"allowUsers", 0, "", "allowUsers"},
		{"verify", 0, "", "verify"},
		{"login", 0, "", "verify"},
		{"unknown", 0, "", "verify"},
		{"sudo", 40, "", "sudo"},
		{"completed", 0, "", ""},
		{"hardware", 0, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &connection{s: &service{}, ctx: context.Background(), state: "connected"}
			c.line = "root@fixture:/home/fixture# "
			host := fixtureHost(22)
			ids := []string{uniqueID(), uniqueID()}
			if tc.name == "hardware" {
				ids = []string{"fido:" + strings.Repeat("a", 64), "fido:" + strings.Repeat("b", 64)}
			}
			input := object{"mode": "bind", "username": "devops", "credentialIds": ids, "port": 22, "sudo": true}
			args := object{"action": "actions", "actionName": "ssh:create-account", "kind": "account", "params": []any{input}, "host": host, "verified": true}
			calls, saves := 0, 0
			checks, logins, updates := 0, 0, 0
			allow := false
			configure := func(vm *goja.Runtime) error {
				if err := c.actionVM(vm, c.ctx, 0, &job{}); err != nil {
					return err
				}
				vm.Set("sessionNamespace", func(string) string { return "termdesk-sudo-" + strings.Repeat("1", 64) })
				vm.Set("accountRead", func(name string) any {
					switch name {
					case fidoDoc:
						return string(encode(object{"version": 1, "entries": []object{
							{"id": strings.TrimPrefix(ids[0], "fido:"), "username": "devops", "publicKey": "sk-ssh-ed25519@openssh.com YQ=="},
							{"id": strings.TrimPrefix(ids[1], "fido:"), "username": "devops", "publicKey": "sk-ssh-ed25519@openssh.com Yg=="},
						}}))
					case vaultDoc:
						if tc.name == "hardware" {
							return nil
						}
						return string(encode(object{"version": 1, "bindings": []any{}, "entries": []object{
							{"id": ids[0], "username": "devops", "kind": "key", "publicKey": "ssh-ed25519 YQ=="},
							{"id": ids[1], "username": "devops", "kind": "key", "publicKey": "ssh-ed25519 Yg=="},
						}}))
					case document:
						return string(encode(object{"version": 1, "hosts": []object{host}, "groups": []string{}, "demo": false, "theme": "dark"}))
					}
					return nil
				})
				vm.Set("accountCommit", func(string) { saves++ })
				vm.Set("accountProbe", func(port int, user, key string) loginResult {
					if updates == 0 {
						t.Fatal("missing AllowUsers check before public key")
					}
					checks++
					if port != 22 || user != "devops" {
						t.Error("wrong verification target")
					}
					if checks == 2 && tc.name == "verify" {
						return loginKeyUnconfirmed
					}
					if checks == 1 && tc.name == "unknown" {
						return "untrusted fixture text"
					}
					return loginOK
				})
				vm.Set("accountLogin", func() loginResult {
					logins++
					if checks < 2 {
						t.Error("login started before both checks")
					}
					if logins == 1 && tc.name == "login" {
						return loginAuthFailed
					}
					return loginOK
				})
				vm.Set("sessionRead", func(cmd, input string) string {
					answer := "0"
					if strings.Contains(cmd, "SSH_CONNECTION") {
						answer = "192.0.2.1 44444 192.0.2.2 22"
					}
					if strings.Contains(cmd, "mktemp") {
						allow = strings.Contains(input, "policy=allowUsers")
					}
					if cmd == "id -u" {
						answer = "1000"
					}
					if strings.Contains(cmd, "mktemp") {
						answer = "/tmp/termdesk-account.000000000000"
					}
					return string(encode(object{"code": 0, "output": answer}))
				})
				return vm.Set("sessionTerminal", func(cmd string, ms int, ready func(), step func(string) string) {
					if allow {
						updates++
					} else {
						calls++
					}
					marker := regexp.MustCompile("TD_[a-f0-9]{32}").FindString(cmd)
					if marker == "" {
						t.Fatal("missing marker")
					}
					ready()
					code := tc.code
					if calls > 1 {
						code = 0
					}
					output := "TD_UID=1001"
					if allow {
						output = "added"
						if updates == 1 && tc.name == "allowUsers" {
							code = 66
						}
					}
					text := marker + "\r\n" + marker + "|" + output + "\r\n" + marker + "|" + marker + ":" + string(encode(code)) + "\r\n"
					step(base64.StdEncoding.EncodeToString([]byte(text)))
				})
			}
			raw, err := evaluate("sessionRules", args, configure)
			if calls != 1 {
				t.Fatalf("expected one simulated response, got %d (%v)", calls, err)
			}
			if tc.want != "" {
				if err == nil || err.Error() != tc.want || saves != 0 {
					t.Fatalf("unexpected failure: %v, saves=%d", err, saves)
				}
				return
			}
			var reply struct {
				Result  struct{ PendingStep, KeyStatus, Detail string }
				Pending json.RawMessage
			}
			if err != nil || json.Unmarshal(raw, &reply) != nil || reply.Result.PendingStep != tc.pending {
				t.Fatalf("bad result %v, step=%q", err, reply.Result.PendingStep)
			}
			if tc.pending != "" {
				if len(reply.Pending) == 0 || saves != 0 {
					t.Error("retry state lost or account saved too early")
				}
				if tc.pending == "allowUsers" && (checks != 0 || !strings.Contains(reply.Result.Detail, "Match")) {
					t.Fatal("whitelist failure did not stop verification")
				}
				if tc.pending == "verify" {
					if reply.Result.Detail == "" || strings.Contains(reply.Result.Detail, "新端口") || strings.Contains(reply.Result.Detail, "untrusted") {
						t.Fatal("invalid verification diagnostic")
					}
					switch tc.name {
					case "verify":
						if logins != 0 || !strings.Contains(reply.Result.Detail, "第 2 把公钥") || !strings.Contains(reply.Result.Detail, "未确认公钥") {
							t.Error("second key failure misreported")
						}
					case "login":
						if logins != 1 || !strings.HasPrefix(reply.Result.Detail, "SSH 登录认证未通过") {
							t.Error("login and key checks conflated")
						}
					case "unknown":
						if logins != 0 || !strings.Contains(reply.Result.Detail, "未收到有效") {
							t.Error("unsanitized failure")
						}
					}
				}
				args["actionName"] = "ssh:retry-account-key"
				args["pending"] = reply.Pending
				values, missing := (params{encode("devops"), encode(""), nil}).ruleArgs()
				args["params"], args["missing"] = values, missing
				retried, err := evaluate("sessionRules", args, configure)
				var next struct {
					Result  struct{ PendingStep, KeyStatus string }
					Pending json.RawMessage
				}
				if tc.pending == "allowUsers" && (updates != 2 || calls != 1) {
					t.Fatal("incorrect whitelist retry")
				}
				if tc.pending == "verify" && (calls != 1 || updates != 1) {
					t.Error("verification retry repeated account creation")
				}
				if err != nil || json.Unmarshal(retried, &next) != nil || next.Result.PendingStep != "" || next.Result.KeyStatus != "installed" || len(next.Pending) != 0 || saves != 1 {
					t.Fatalf("retry with omitted port: %v, saves=%d", err, saves)
				}
			} else if saves != 1 || reply.Result.KeyStatus != "installed" {
				t.Error("completed operation was not saved exactly once")
			}
		})
	}
}

func TestRuleDiagnostics(t *testing.T) {
	for _, tc := range []struct {
		kind  string
		input object
		want  string
	}{
		{"serial", object{}, "波特率须为 1 到 4000000 之间的整数"},
		{"rdpPort", object{"current": 3389, "next": 3389}, "请输入与当前端口不同的有效 RDP 端口（1 到 65535）"},
		{"operation", object{"kind": "unknown"}, "未知运维工具"},
		{"rememberFido", object{"previous": object{"version": 1, "entries": []any{}}, "entries": []object{{"deviceSerial": -1}}}, "FIDO2 凭据引用无效"},
		{"platform", object{"command": "user-info", "args": []string{"old"}, "record": "null"}, "账号已变化"},
		{"sessionRules", object{"action": "actions", "actionName": "ssh:create-account", "host": fixtureHost(22), "params": []any{object{"username": "devops", "mode": "bind", "port": 22, "sudo": false, "credentialIds": []string{}}}}, "请选择已登记的 SSH 密钥或 YubiKey"},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			_, err := rule(tc.kind, tc.input)
			if err != ruleMessage(tc.want) {
				t.Fatalf("wanted %q, got %v", tc.want, err)
			}
		})
	}
}
func TestRuleErrorsThroughDesktopService(t *testing.T) {
	h := newServiceTest(t)
	h.must("security:setup", uniqueID(), 5)
	id := decode[string](t, h.must("ssh:create", fixtureHost(22), "terminal"))
	// Connected simulated session with no SSH transport. Both invalid requests
	// must stop before any network operation.
	h.s.mu.Lock()
	h.s.sessions[id].state = "connected"
	h.s.mu.Unlock()
	input := object{"username": "devops", "mode": "bind", "port": 22, "sudo": true, "credentialIds": []string{uniqueID(), uniqueID()}}
	if got := h.call("ssh:create-account", id, input); got.Error != "所选 SSH 密钥不存在或用户名与目标账户不一致，请重新选择" || got.Value != nil {
		t.Errorf("account message: %q", got.Error)
	}
	input["port"] = 22001
	if got := h.call("ssh:create-account", id, input); got.Error != "切换登录账号不能同时修改 SSH 端口" {
		t.Errorf("account validation: %q", got.Error)
	}
	if got := h.call("vmrack:user-info", "stale"); got.Error != "账号已变化" {
		t.Errorf("platform message: %q", got.Error)
	}
	if got := h.call("vault:save", object{"kind": "password", "name": strings.Repeat("x", 121), "username": "fixture", "password": "fake"}); got.Error != "凭据名称不能超过 120 字" {
		t.Errorf("vault message: %q", got.Error)
	}
	if got := h.call("workspace:save", object{}, object{}); got.Error != "配置版本或结构无效" {
		t.Errorf("workspace message: %q", got.Error)
	}
}
func TestOperationMessages(t *testing.T) {
	for _, tc := range []struct {
		status        int
		message, want string
	}{
		{127, "", "远端缺少 Python 3"},
		{0, "服务已变化，请刷新列表", "服务已变化，请刷新列表"},
		{0, "远端未审查信息 fixtureSecret", ""},
		{0, "账户已存在，请更换用户名\nfixtureSecret", ""},
	} {
		_, err := evaluate("sessionRules", object{"action": "actions", "actionName": "ssh:operation", "kind": "performance", "host": fixtureHost(22)}, func(vm *goja.Runtime) error {
			vm.Set("sessionCheck", func() {})
			vm.Set("sessionStatus", func() string { return `{"state":"connected","revision":0}` })
			vm.Set("sessionRead", func() string { return `{"code":0,"output":"1000"}` })
			return vm.Set("sessionExec", func() string {
				return string(encode(object{"code": tc.status, "output": string(encode(object{"error": tc.message}))}))
			})
		})
		if err == nil {
			t.Fatal("expected operation failure")
		}
		if tc.want != "" && err != ruleMessage(tc.want) {
			t.Errorf("expected %q, got %v", tc.want, err)
		}
		if tc.want == "" && (ruleOr(err, invalid) != invalid || strings.Contains(err.Error(), "fixtureSecret")) {
			t.Error("untrusted output returned to UI")
		}
	}
}

// LinuxAccountPanel uses exact string comparisons for these two transitions.
func TestAccountPanelTransitions(t *testing.T) {
	for _, tc := range []struct {
		name     string
		verified bool
		want     string
	}{
		{"refresh", false, "请在当前终端切换到 root 后刷新"},
		{"alreadyInitialized", true, "此主机已执行过一键初始化，请使用对应的单独功能。"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := object{"mode": "maintenance", "oneClick": true, "username": "fixture", "rootPolicy": "yes", "sudo": false}
			args := object{"action": "actions", "actionName": "ssh:create-account", "kind": "account", "params": []any{input}, "host": fixtureHost(22), "verified": tc.verified}
			_, err := evaluate("sessionRules", args, func(vm *goja.Runtime) error {
				vm.Set("sessionStatus", func() string { return `{"state":"connected","revision":0}` })
				return vm.Set("sessionRead", func(cmd, script string) string {
					if strings.HasPrefix(script, "action=claim\n") {
						return `{"code":0,"output":"used"}`
					}
					return `{"code":0,"output":"0"}`
				})
			})
			if err != ruleMessage(tc.want) {
				t.Fatalf("expected %q, got %v", tc.want, err)
			}
		})
	}
}
