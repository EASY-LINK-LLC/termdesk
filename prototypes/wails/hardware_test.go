package main

import (
	"bytes"
	"context"
	"encoding/json"
	"reflect"
	"testing"
	"time"
)

func TestBackupLabels(t *testing.T) {
	for _, test := range []struct {
		names  []string
		remove int
		vacant bool
		want   []string
	}{
		{[]string{"主钥匙", "备用钥匙", "备用钥匙 2"}, 0, false, []string{"备用钥匙", "备用钥匙 2"}},
		{[]string{"主钥匙", "自定义", "备用钥匙 2", "我的备用"}, 1, false, []string{"主钥匙", "备用钥匙 1", "我的备用"}},
		{[]string{"备用钥匙 1", "备用钥匙 2", "备用钥匙 3"}, 0, true, []string{"备用钥匙 1", "备用钥匙 2"}},
	} {
		if !reflect.DeepEqual(retainedLabels(test.names, test.remove, test.vacant), test.want) {
			t.Fatal("default numbering or custom label changed")
		}
	}
	enrolled := []any{object{"serial": 1, "public": "one"}}
	connected := []any{object{"serial": 1, "public": "other"}, object{"serial": 3, "public": "one"}, object{"serial": 4, "public": "four"}}
	choices, _ := pivCandidates(connected, enrolled, true, false)
	if len(choices) != 1 || choices[0]["serial"] != 4 {
		t.Fatal("registration candidates")
	}
}

func TestServiceNeverLock(t *testing.T) {
	h := newServiceTest(t)
	pw, token := uniqueID(), uniqueID()
	h.must("security:setup", pw, 0)
	h.must("security:begin", "export", token)
	h.s.send(object{"lifecycle": "lock"})
	if decode[object](t, h.must("security:status"))["locked"] != false || h.call("database:export", token).Error == "" {
		t.Fatal("system lock did not invalidate authorization or ignored Never")
	}
	h.must("security:lock")
	if h.call("vault:list").Error == "" {
		t.Fatal("manual lock was suppressed")
	}
	h.must("security:unlock", pw)
	h.must("security:minutes", 5)
	h.s.send(object{"lifecycle": "lock"})
	if h.call("vault:list").Error == "" {
		t.Fatal("system lock did not lock")
	}
}

func TestServicePIVChoices(t *testing.T) {
	h := newPIVTest(t)
	prompts := make(chan object, 64)
	h.s.event = func(p packet, _ []byte) {
		if p.Event != "security:yubikey-prompt" {
			return
		}
		var args []object
		if json.Unmarshal(p.Args, &args) == nil && len(args) == 1 {
			prompts <- args[0]
		}
	}
	prompt := func(stage string) object {
		t.Helper()
		deadline := time.After(8 * time.Second)
		for {
			select {
			case v := <-prompts:
				if v["stage"] == stage {
					return v
				}
			case <-deadline:
				t.Fatal("missing prompt", stage)
			}
		}
	}
	run := func(name string, args ...any) <-chan result {
		ch := make(chan result, 1)
		go func() { ch <- h.call(name, args...) }()
		return ch
	}
	token := uniqueID()
	h.must("security:begin", "pair", token)
	t.Setenv("TERMDESK_TEST_PIV_DEVICE", "2,1")
	registration := run("security:pair", "primary", "主钥匙", token)
	choice := prompt("devices")
	if choice["selected"] != nil || len(list(choice["choices"])) != 2 {
		t.Fatal("guessed first device")
	}
	if h.call("security:select-device", choice["id"], 42).Error == "" {
		t.Fatal("unknown serial")
	}
	h.must("security:select-device", choice["id"], 1)
	if r := <-registration; r.Error != "" || string(encode(r.Value)) != "1" {
		t.Fatal("selected registration")
	}
	h.must("security:pair", "backup", "备用钥匙 1", token)
	h.must("security:hardware", 5, "", token)
	h.must("security:end", token)
	h.must("snippets:save", object{"name": "test", "command": "pwd"})
	h.must("security:lock")
	for len(prompts) > 0 {
		<-prompts
	}
	t.Setenv("TERMDESK_TEST_PIV_WAIT", "1")
	unlocking := run("security:unlock", "")
	choice = prompt("devices")
	if number(choice["selected"]) != 1 || len(list(choice["choices"])) != 2 || obj(list(choice["choices"])[0])["role"] != "primary" {
		t.Fatal("stored primary did not take precedence")
	}
	prompt("touch")
	if h.call("security:select-device", uniqueID(), 2).Error == "" {
		t.Fatal("stale touch request")
	}
	h.must("security:select-device", choice["id"], 2)
	if response := <-unlocking; response.Error != "" {
		t.Fatal("switch to backup")
	}
	t.Setenv("TERMDESK_TEST_PIV_WAIT", "")
	h.must("security:begin", "manage", token)
	before := h.s.db
	h.must("security:rename-key", 2, "工作备用", token)
	if !bytes.Equal(before.Documents, h.s.db.Documents) || authInfo(before)["key"] != authInfo(h.s.db)["key"] || bytes.Equal(before.Auth, h.s.db.Auth) {
		t.Fatal("rename rotated data or failed to encrypt name")
	}
	h.must("security:prepare-key", "add", token)
	h.must("security:rename-key", 2, "备用钥匙 1", token)
	if h.call("security:register-key", token).Error == "" {
		t.Fatal("stale approval survived rename")
	}
	h.must("security:prepare-key", "add", token)
	h.s.mu.Lock()
	h.s.hardware.until = time.Now().Add(-time.Second)
	h.s.mu.Unlock()
	if h.call("security:register-key", token).Error != approvalExpired.Error() {
		t.Fatal("expired key request")
	}
	h.must("security:end", token)
	h.must("security:begin", "password", token)
	h.must("security:verify-switch", token)
	h.s.mu.Lock()
	h.s.hardware.until = time.Now().Add(-time.Second)
	h.s.mu.Unlock()
	if h.call("security:password", "", uniqueID(), token).Error != approvalExpired.Error() {
		t.Fatal("expired switch")
	}
	h.must("security:end", token)
}

func TestPIVSwitchInvalidatesPreviousTouch(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	attempt, stop := context.WithCancel(ctx)
	defer stop()
	d := &prompt{w: 1, id: uniqueID(), ctx: ctx, cancel: cancel, reply: make(chan object, 1), candidates: map[int]object{1: {}, 2: {}}, selected: 1, stopAttempt: stop}
	s := &service{hardware: hardwareState{active: d}}
	selectKey := func(w, n int) error {
		_, err := s.deviceReply(w, "security:select-device", params{encode(d.id), encode(n)})
		return err
	}
	if selectKey(2, 2) == nil || attempt.Err() != nil {
		t.Fatal("foreign prompt changed selection")
	}
	if selectKey(1, 2) != nil || attempt.Err() != context.Canceled || number((<-d.reply)["serial"]) != 2 {
		t.Fatal("old touch remained valid after switch")
	}
	if selectKey(1, 1) == nil {
		t.Fatal("switch accepted after previous attempt ended")
	}
	c := &connection{host: object{"username": "fixture", "address": "localhost", "port": 22}}
	a := &elevationAgent{c: c, target: object{"username": "test", "port": 2200}}
	if a.elevationTarget() != "test@localhost:2200" {
		t.Fatal("wrong verification target")
	}
}
