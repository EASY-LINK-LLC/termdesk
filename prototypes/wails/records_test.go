package main

import (
	"bytes"
	"os"
	"strings"
	"testing"
)

func TestServiceCredentialFlows(t *testing.T) {
	h := newServiceTest(t)
	password := uniqueID()
	h.must("security:setup", password, 5)
	input := object{"name": "  工作凭据  ", "username": "fixture", "password": uniqueID(), "kind": "password"}
	saved := decode[object](t, h.must("vault:save", input))
	id := str(saved["id"])
	if id == "" || saved["name"] != "工作凭据" {
		t.Fatal("name normalization")
	}
	input["name"] = "其他别名"
	if decode[object](t, h.must("vault:save", input))["id"] != id {
		t.Fatal("duplicate saved")
	}
	input["name"] = "工作凭据"
	secret := str(input["password"])
	input["password"] = uniqueID()
	if !strings.Contains(h.call("vault:save", input).Error, "名称已存在") {
		t.Fatal("duplicate name")
	}
	host := fixtureHost(22)
	h.must("vault:bind", host, id, nil)
	if h.call("vault:bind", host, nil, nil).Error == "" {
		t.Fatal("stale expected binding")
	}
	updated := decode[object](t, h.must("vault:update", id, object{"expectedRevision": 0, "name": "更新后", "username": "fixture", "password": ""}))
	if number(updated["revision"]) != 1 || decode[string](t, h.must("vault:export-credential", id, 1, password)) != secret {
		t.Fatal("empty edit replaced password")
	}
	if h.call("vault:update", id, object{"expectedRevision": 0, "name": "stale", "username": "fixture"}).Error == "" {
		t.Fatal("stale revision")
	}
	// Native dialog defaults to cancel in this test harness.
	h.must("vault:unbind", host["id"])
	h.must("vault:remove", id, 1)
	if !bytes.Contains(h.must("vault:host", host), []byte(id)) {
		t.Fatal("cancelled change applied")
	}
	h.expected.Store(str(host["address"]))
	h.must("vault:unbind", host["id"])
	if string(h.must("vault:host", host)) != "null" {
		t.Fatal("confirmed unbind ignored")
	}
	h.expected.Store("更新后")
	if h.call("vault:remove", id, 0).Error == "" {
		t.Fatal("deleted changed row")
	}
	h.must("vault:remove", id, 1)
	if string(h.must("vault:list")) != "[]" {
		t.Fatal("confirmed deletion ignored")
	}
}

func TestServiceRemember(t *testing.T) {
	h := newServiceTest(t)
	h.must("security:setup", uniqueID(), 5)
	a, b := fixtureHost(22), fixtureHost(2222)
	first, other := uniqueID(), uniqueID()
	apply := func(host object, value string) {
		h.s.mu.Lock()
		_, err := h.s.credentials(1, host, object{"remember": true, "password": value})
		h.s.mu.Unlock()
		if err != nil {
			t.Fatal("remember failed")
		}
	}
	apply(a, first)
	apply(b, first)
	if len(decode[[]object](t, h.must("vault:list"))) != 1 {
		t.Fatal("should share credential")
	}
	apply(a, other)
	if len(decode[[]object](t, h.must("vault:list"))) != 2 {
		t.Fatal("overwrote shared credential")
	}
	for _, tc := range []struct {
		host   object
		secret string
	}{{a, other}, {b, first}} {
		h.s.mu.Lock()
		auth, err := h.s.credentials(1, tc.host, object{"useSaved": true})
		h.s.mu.Unlock()
		if err != nil || auth["password"] != tc.secret {
			t.Fatal("saved credential mismatch")
		}
	}
}

func TestServiceKeySources(t *testing.T) {
	h := newServiceTest(t)
	pw := uniqueID()
	h.must("security:setup", pw, 5)
	created := decode[object](t, h.must("vault:generate", "临时", ""))
	host := fixtureHost(22)
	host["auth"] = "key"
	id := str(created["id"])
	h.must("vault:bind", host, id, nil)
	if decode[object](t, h.must("vault:host", host))["username"] != "fixture" {
		t.Fatal("missing legacy username backfill")
	}
	secret := decode[string](t, h.must("vault:export-credential", id, 1, pw))
	if os.WriteFile(h.backup, []byte(secret), 0600) != nil {
		t.Fatal("fixture")
	}
	token := decode[object](t, h.must("ssh:key"))["token"]
	input := object{"name": "副本", "username": "fixture", "kind": "key", "keyToken": token, "privateKey": secret}
	if h.call("vault:save", input).Error == "" {
		t.Fatal("accepted conflicting key sources")
	}
	delete(input, "privateKey")
	h.must("window:create")
	result := h.s.request(h.ctx, 2, "vault:save", string(encode([]any{input})), nil)
	if result.Error == "" {
		t.Fatal("other window consumed token")
	}
	if decode[object](t, h.must("vault:save", input))["id"] != id || h.call("vault:save", input).Error == "" {
		t.Fatal("invalid token lifetime")
	}
	if bytes.Contains(h.must("vault:list"), []byte("PRIVATE KEY")) {
		t.Fatal("key exposed")
	}
}

func TestServiceSnippetFlows(t *testing.T) {
	h := newServiceTest(t)
	h.must("security:setup", uniqueID(), 5)
	cmd := strings.Repeat("测", 4000)
	a := decode[object](t, h.must("snippets:save", object{"name": " 第一条 ", "command": cmd + "\rtest"}))
	if a["name"] != "第一条" || a["command"] != cmd+"\ntest" {
		t.Fatal("snippet normalization")
	}
	h.must("snippets:save", object{"name": "第二条", "command": "pwd"})
	b := decode[object](t, h.must("snippets:save", object{"name": "重复", "command": "pwd"}))
	if b["name"] != "第二条" {
		t.Fatal("duplicate snippet")
	}
	change := object{"id": a["id"], "expectedUpdatedAt": a["updatedAt"], "name": "最新", "command": "ls"}
	h.must("snippets:save", change)
	if h.call("snippets:save", change).Error == "" || h.call("snippets:remove", a["id"], a["updatedAt"]).Error == "" {
		t.Fatal("stale edit accepted")
	}
	rows := decode[[]object](t, h.must("snippets:list"))
	if len(rows) != 2 || rows[0]["id"] != a["id"] {
		t.Fatal("snippet sort")
	}
	h.must("snippets:remove", a["id"], rows[0]["updatedAt"])
	if h.call("snippets:remove", a["id"]).Error == "" {
		t.Fatal("missing row not reported")
	}
}
