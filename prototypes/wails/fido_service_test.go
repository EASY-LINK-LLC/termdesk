package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// Exercise the packaged reader and the real Go client against a loopback SSH
// server. Only the CTAP boundary is substituted. The stub is never packaged.
func TestServiceFIDO(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS packaged reader")
	}
	h := newServiceTest(t)
	seed := make([]byte, 16)
	rand.Read(seed)
	if err := os.WriteFile(filepath.Join(h.profile, "test-seed"), seed, 0600); err != nil {
		t.Fatal(err)
	}
	pin := hex.EncodeToString(seed)
	var mode atomic.Value
	var helpers atomic.Int32
	mode.Store("primary")
	python := h.s.fidoHelper(h.ctx).Path
	h.s.fidoCommand = func(ctx context.Context) *exec.Cmd {
		helpers.Add(1)
		return exec.CommandContext(ctx, python, "-I", "-B", "testdata/fido_reader.py", filepath.Join(h.root, "fido2"), h.profile, mode.Load().(string))
	}
	prompts := make(chan object, 64)
	original := h.s.event
	h.s.event = func(p packet, frame []byte) {
		if p.Event == "security:yubikey-prompt" {
			var args []object
			if json.Unmarshal(p.Args, &args) == nil && len(args) == 1 {
				prompts <- args[0]
			}
		}
		original(p, frame)
	}
	prompt := func(stage string) object {
		t.Helper()
		deadline := time.After(6 * time.Second)
		for {
			select {
			case m := <-prompts:
				if m["stage"] == stage {
					return m
				}
				if m["stage"] == "failed" {
					t.Fatal("device operation failed before", stage)
				}
			case <-deadline:
				t.Fatal("no prompt for", stage)
			}
		}
	}
	h.must("security:setup", uniqueID(), 0)
	for _, serial := range []int{1, 2} {
		action := "read"
		if serial == 2 {
			action = "create"
		}
		finished := make(chan result, 1)
		go func() { finished <- h.call("fido:manage", action) }()
		choice := prompt("fido-devices")
		if len(list(choice["serials"])) != 2 {
			t.Fatal("missing choices")
		}
		if h.call("fido:pin", choice["id"], object{"action": action, "serial": 9, "pin": pin}).Error == "" {
			t.Fatal("unknown serial accepted")
		}
		fields := object{"action": action, "serial": serial, "pin": pin, "name": "lab-2", "username": "fixture"}
		h.must("fido:pin", choice["id"], fields)
		if h.call("fido:pin", choice["id"], fields).Error == "" {
			t.Fatal("duplicate PIN accepted")
		}
		if action == "create" {
			prompt("touch")
		}
		if r := <-finished; r.Error != "" {
			t.Fatal("read resident keys")
		}
		prompt("closed")
	}
	stored := decode[[]object](t, h.must("fido:list"))
	if len(stored) != 2 {
		t.Fatal("lost key")
	}
	refs := []string{}
	for _, e := range stored {
		if e["handle"] != nil || e["deviceSerial"] != nil || e["requiresPin"] != nil {
			t.Fatal("internal data crossed bridge")
		}
		refs = append(refs, "fido:"+str(e["id"]))
	}
	device, _, _, _, err := ssh.ParseAuthorizedKey([]byte(str(stored[0]["publicKey"])))
	if err != nil {
		t.Fatal("fixture public key")
	}
	h.jumpPath(device, refs[0], pin)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(key)
	h.expected.Store(ssh.FingerprintSHA256(signer.PublicKey()))
	host := fixtureHost(listener.Addr().(*net.TCPAddr).Port)
	host["auth"] = "key"
	h.must("vault:bind", host, refs[0], nil, refs[1:])
	start := func(which string, index int, rejectFirst bool) string {
		t.Helper()
		mode.Store(which)
		expected, _, _, _, err := ssh.ParseAuthorizedKey([]byte(str(stored[index]["publicKey"])))
		if err != nil {
			t.Fatal("reader key")
		}
		config := &ssh.ServerConfig{PublicKeyCallback: func(_ ssh.ConnMetadata, pub ssh.PublicKey) (*ssh.Permissions, error) {
			if !bytes.Equal(expected.Marshal(), pub.Marshal()) {
				return nil, errors.New("wrong public key")
			}
			return nil, nil
		}, VerifiedPublicKeyCallback: func(_ ssh.ConnMetadata, _ ssh.PublicKey, _ *ssh.Permissions, _ string) (*ssh.Permissions, error) {
			if rejectFirst {
				rejectFirst = false
				return nil, errors.New("require verification")
			}
			return nil, nil
		}}
		config.AddHostKey(signer)
		go func() {
			raw, err := listener.Accept()
			if err != nil {
				return
			}
			defer raw.Close()
			raw.SetDeadline(time.Now().Add(12 * time.Second))
			conn, ch, req, err := ssh.NewServerConn(raw, config)
			if err != nil {
				return
			}
			defer conn.Close()
			go ssh.DiscardRequests(req)
			for item := range ch {
				item.Reject(ssh.UnknownChannelType, "auth only")
			}
		}()
		id := decode[string](t, h.must("ssh:create", host, "sftp"))
		auth := object{"credentialId": refs[index]}
		if which == "backup" {
			auth = object{"useSaved": true}
		}
		h.must("ssh:connect", id, auth)
		return id
	}
	for _, tc := range []struct {
		name          string
		index         int
		retry         bool
		pins, touches int
	}{
		{"primary", 0, false, 0, 1}, {"backup", 1, false, 1, 1}, {"uv", 0, false, 1, 1}, {"retry", 0, true, 1, 2},
	} {
		t.Log("SSH authentication", tc.name)
		id := start(tc.name, tc.index, tc.retry)
		pins, touches := 0, 0
		h.until(id, func(e serviceEvent) bool {
			if e.Type == "fido-pin" {
				pins++
				h.must("ssh:fido-pin", id, pin)
			}
			if e.Message == "等待触摸 YubiKey" {
				touches++
			}
			return e.State == "connected"
		})
		if pins != tc.pins || touches != tc.touches {
			t.Fatal("unexpected PIN or touch count", pins, touches)
		}
		h.must("ssh:close", id)
	}
	// Both paths start with device selection. A failure before signing
	// must not be presented as the same error as a refused signed login.
	for _, tc := range []struct {
		index   int
		signed  bool
		message string
	}{
		{0, false, "SSH 服务未确认 YubiKey 公钥，请核对目标账号和已授权的公钥"},
		{1, true, "YubiKey 已签名，但 SSH 登录未通过，请核对服务器认证策略"},
	} {
		id := start("backup", tc.index, tc.signed)
		selected, touched := false, false
		h.until(id, func(e serviceEvent) bool {
			if e.Message == "等待插入 YubiKey" {
				selected = true
			}
			if e.Type == "fido-pin" {
				h.must("ssh:fido-pin", id, pin)
			}
			if e.Message == "等待触摸 YubiKey" {
				touched = true
			}
			return e.State == "error" && e.Message == tc.message
		})
		if !selected || touched != tc.signed {
			t.Fatal("wrong hardware login stage")
		}
		h.must("ssh:close", id)
	}
	id := start("backup", 1, false)
	h.until(id, func(e serviceEvent) bool { return e.Type == "fido-pin" })
	h.must("ssh:fido-pin", id, uniqueID())
	h.until(id, func(e serviceEvent) bool { return e.State == "error" && e.Message == "FIDO2 PIN 错误" })
	h.must("ssh:close", id)
	id = start("backup", 1, false)
	h.until(id, func(e serviceEvent) bool { return e.Type == "fido-pin" })
	h.s.send(object{"lifecycle": "lock"})
	h.until(id, func(e serviceEvent) bool { return e.State == "closed" })
	if h.call("ssh:fido-pin", id, pin).Error == "" {
		t.Fatal("late PIN accepted")
	}
	id = start("delay", 0, false)
	h.until(id, func(e serviceEvent) bool { return e.Message == "等待触摸 YubiKey" })
	h.must("ssh:close", id)
	until := time.Now().Add(3 * time.Second)
	for h.s.fidoBusy.Load() && time.Now().Before(until) {
		time.Sleep(time.Millisecond)
	}
	if h.s.fidoBusy.Load() {
		t.Fatal("reader left running")
	}
	count := helpers.Load()
	id = start("backup", 1, false)
	h.until(id, func(e serviceEvent) bool {
		return e.State == "error" && e.Message == "YubiKey 正在准备，请稍后重试"
	})
	end := prompt("cooldown")["until"]
	if h.call("fido:manage", "read").Error == "" || prompt("cooldown")["until"] != end || helpers.Load() != count {
		t.Fatal("cooldown restarted or bypassed")
	}
	h.must("ssh:close", id)
	h.expected.Store("lab-2")
	if !decode[bool](t, h.must("fido:remove-local", stored[1]["id"])) || len(decode[[]object](t, h.must("fido:list"))) != 1 {
		t.Fatal("remove local credential")
	}
}
