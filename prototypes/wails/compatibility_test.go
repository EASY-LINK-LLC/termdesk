package main

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
)

func TestServiceRecovery(t *testing.T) {
	h := newServiceTest(t)
	pw := uniqueID()
	h.must("security:setup", pw, 5)
	if decode[object](t, h.must("workspace:load"))["data"] != nil {
		t.Fatal("new workspace should be empty")
	}
	host := fixtureHost(22)
	ws := func(hosts ...any) object {
		if hosts == nil {
			hosts = []any{}
		}
		return object{"version": 1, "theme": "dark", "demo": false, "groups": []any{}, "hosts": hosts}
	}
	base := ws(host)
	h.must("workspace:save", base, ws())
	update := func() {
		h.s.mu.Lock()
		defer h.s.mu.Unlock()
		roots := []object{{"hostId": host["id"], "address": host["address"], "port": 22, "password": uniqueID()}}
		if err := h.s.writeRaw(map[string]json.RawMessage{recoveryDoc: encode(roots)}); err != nil {
			t.Fatal("fixture write")
		}
	}
	check := func(count int) {
		h.s.mu.Lock()
		defer h.s.mu.Unlock()
		docs, err := h.s.db.contents(h.s.key)
		if err != nil || len(decode[[]object](t, []byte(docs[recoveryDoc]))) != count {
			t.Fatal("recovery record lifetime")
		}
	}
	update()
	edited := decode[object](t, encode(host))
	edited["name"] = "renamed"
	h.must("workspace:save", ws(edited), base)
	check(1)
	host["address"] = "localhost"
	h.must("workspace:save", ws(host), ws(edited))
	check(0)
	update()
	h.must("workspace:save", ws(), ws(host))
	check(0)
	h.s.stop()
	broken := randomBytes(128)
	file := h.s.databaseFile()
	if os.WriteFile(file, broken, 0600) != nil {
		t.Fatal("corrupt fixture")
	}
	h.start()
	status := decode[object](t, h.must("security:status"))
	if status["configured"] != true || status["locked"] != true || status["error"] != brokenDB || h.call("security:setup", pw, 5).Error == "" || h.call("security:begin", "import", uniqueID()).Error == "" {
		t.Fatal("corruption fallback")
	}
	if raw, err := os.ReadFile(file); err != nil || !bytes.Equal(raw, broken) {
		t.Fatal("corrupt file replaced")
	}
}

func TestServiceMultiWindow(t *testing.T) {
	h := newServiceTest(t)
	pw := uniqueID()
	h.must("security:setup", pw, 5)
	host := fixtureHost(22)
	host["password"] = uniqueID()
	h.must("window:duplicate", host)
	peer := func(channel string, args ...any) result {
		return h.s.request(h.ctx, 2, channel, string(encode(args)), nil)
	}
	bootstrap := peer("window:bootstrap")
	if bootstrap.Error != "" || bytes.Contains(encode(bootstrap.Value), []byte("password\":")) || !bytes.Contains(encode(bootstrap.Value), []byte(str(host["id"]))) {
		t.Fatal("unsafe bootstrap")
	}
	token := uniqueID()
	if peer("security:begin", "export", token).Error != "" {
		t.Fatal("owner")
	}
	if h.call("security:minutes", 10).Error == "" || h.call("security:begin", "password", uniqueID()).Error == "" || h.call("database:export", token).Error == "" {
		t.Fatal("security flow isolation")
	}
	h.must("security:end", token)
	if decode[object](t, h.must("security:status"))["otherTask"] != "export" {
		t.Fatal("peer ended task")
	}
	h.s.send(object{"window": 2, "lifecycle": "closed"})
	h.must("security:minutes", 10)
	host["protocol"] = "rdp"
	if h.call("ssh:create", host).Error == "" {
		t.Fatal("incorrect protocol")
	}
	host["username"] = ""
	if h.call("window:duplicate", host).Error == "" {
		t.Fatal("invalid metadata")
	}
}
