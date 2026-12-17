package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

type serviceTest struct {
	t                            *testing.T
	ctx                          context.Context
	root, profile, local, backup string
	expected                     atomic.Value
	s                            *service
	events                       chan packet
}

func newServiceTest(t *testing.T) *serviceTest {
	t.Helper()
	if os.Getenv("TERMDESK_WAILS_SERVICE_TEST") != "1" {
		t.Skip("build the Wails preview and enable TERMDESK_WAILS_SERVICE_TEST")
	}
	base := os.Getenv("TERMDESK_WAILS_TEST_RESOURCES")
	if base == "" {
		raw, err := os.ReadFile("../../package.json")
		var pkg struct{ Version string }
		if err != nil || json.Unmarshal(raw, &pkg) != nil || pkg.Version == "" {
			t.Fatal("cannot determine package version")
		}
		stage := filepath.Join("../../release/wails/.packages.noindex", pkg.Version)
		if runtime.GOOS == "windows" {
			base = filepath.Join(stage, "windows-x64/resources")
		} else {
			base = filepath.Join(stage, "mac-arm64/TermDesk.app/Contents/Resources")
			if _, err := os.Stat(base); os.IsNotExist(err) {
				base = filepath.Join(stage, "mac-arm64/TermDesk.unpacked/Contents/Resources")
			}
		}
	}
	root, err := filepath.Abs(base)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	t.Cleanup(cancel)
	h := &serviceTest{t: t, ctx: ctx, root: root, profile: t.TempDir(), local: t.TempDir(), backup: filepath.Join(t.TempDir(), "backup.db")}
	h.start()
	t.Cleanup(func() { h.s.stop() })
	return h
}
func (h *serviceTest) start() {
	q := make(chan packet, 256)
	h.events = q
	s, err := launch(h.root, h.profile, func(p packet, frame []byte) {
		if p.Event == "rdp:event" || p.Event == "ssh:event" || p.Event == "files:event" {
			if len(frame) > 0 {
				p.Args = eventPayload(p, frame)
			}
			select {
			case q <- p:
			case <-h.ctx.Done():
			}
		}
	}, func(p packet) (any, error) {
		var o struct {
			Detail     string
			Properties []string
		}
		json.Unmarshal(p.Options, &o)
		switch p.Native {
		case "confirm":
			expected, _ := h.expected.Load().(string)
			actual := o.Detail
			if len(expected) == 64 {
				actual = strings.ToLower(strings.ReplaceAll(actual, ":", ""))
			}
			if expected != "" && strings.Contains(actual, expected) {
				return map[string]int{"response": 1}, nil
			}
			return map[string]int{"response": 0}, nil
		case "open":
			path := h.backup
			if len(o.Properties) > 0 && o.Properties[0] == "openDirectory" {
				path = h.local
			}
			return map[string]any{"canceled": false, "filePaths": []string{path}}, nil
		case "save":
			return map[string]any{"canceled": false, "filePath": h.backup}, nil
		case "readClipboard":
			return "", nil
		}
		return nil, errors.New("unexpected native request")
	})
	if err != nil {
		h.t.Fatal(err)
	}
	h.s = s
	if err = s.wait(h.ctx); err != nil {
		h.t.Fatal(err)
	}
	s.send(map[string]any{"lifecycle": "focus", "window": 1, "geometry": map[string]any{"focused": true, "handle": "0", "width": 1440, "height": 920, "scale": 1}})
}
func (h *serviceTest) call(channel string, args ...any) result {
	if args == nil {
		args = []any{}
	}
	raw, _ := json.Marshal(args)
	return h.s.request(h.ctx, 1, channel, string(raw), nil)
}
func (h *serviceTest) must(channel string, args ...any) json.RawMessage {
	h.t.Helper()
	r := h.call(channel, args...)
	if r.Error != "" {
		h.t.Fatalf("%s failed", channel)
	}
	if r.Value == nil {
		return nil
	}
	return r.Value.(json.RawMessage)
}
func decode[T any](t *testing.T, data []byte) (v T) {
	t.Helper()
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

type serviceEvent struct {
	ID, Type, State, Code, Data, Message string
	Frame                                struct {
		Width, Height, Seq int
		Data               []byte
	}
}

func (h *serviceTest) until(id string, check func(serviceEvent) bool) {
	h.t.Helper()
	for {
		select {
		case p := <-h.events:
			ev := decode[[]serviceEvent](h.t, p.Args)[0]
			if ev.ID != id {
				continue
			}
			if check(ev) {
				return
			}
			if ev.State == "error" || ev.State == "failed" {
				h.t.Fatalf("%s failed (%s)", p.Event, ev.Code)
			}
		case <-h.ctx.Done():
			h.t.Fatal("timed out waiting for service event")
		}
	}
}
func fixtureHost(port int) map[string]any {
	return map[string]any{"id": uniqueID(), "port": port, "username": "fixture", "address": "127.0.0.1", "name": "Test", "tags": []string{}, "favorite": false, "auth": "password", "note": "", "group": ""}
}
func TestServiceDatabase(t *testing.T) {
	h := newServiceTest(t)
	password := uniqueID()
	if h.call("workspace:load").Error == "" {
		t.Fatal("workspace exposed before setup")
	}
	h.must("security:setup", password, 5)
	base := map[string]any{"version": 1, "theme": "dark", "demo": false, "hosts": []any{}, "groups": []string{}}
	host := fixtureHost(22)
	data := map[string]any{"version": 1, "theme": "dark", "demo": false, "hosts": []any{host}, "groups": []string{}}
	h.must("workspace:save", data, base)
	h.must("snippets:save", map[string]any{"name": "fixture", "command": "echo test"})
	h.must("vault:save", map[string]any{"name": "fixture", "kind": "password", "username": "fixture", "password": uniqueID()})
	token := uniqueID()
	h.must("security:begin", "export", token)
	h.must("database:export", token)
	h.must("security:end", token)
	h.s.stop()
	h.start()
	if h.call("security:unlock", uniqueID()).Error == "" {
		t.Fatal("bad password accepted")
	}
	h.must("security:unlock", password)
	before := h.must("vault:list")
	if len(before) < 5 {
		t.Fatal("vault empty")
	}
	h.s.stop()
	h.profile = t.TempDir()
	h.start()
	token = uniqueID()
	h.must("security:begin", "import", token)
	h.must("database:select", token)
	h.must("database:import", password, token)
	h.must("security:end", token)
	if !bytes.Equal(h.must("vault:list"), before) || !bytes.Contains(h.must("snippets:list"), []byte("fixture")) || !bytes.Contains(h.must("workspace:load"), []byte(host["id"].(string))) {
		t.Fatal("data lost across backup round trip")
	}
	h.must("security:lock")
	if h.call("vault:list").Error == "" {
		t.Fatal("vault exposed after lock")
	}
}

// A real SSH transport, isolated to IPv4 loopback. The fixture permits only
// echo, a canned system probe and OS SFTP. Never run a supplied command.
func TestServiceSSHAndSFTP(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("uses macOS OpenSSH subsystem")
	}
	h := newServiceTest(t)
	password := uniqueID()
	workspaceSecret := uniqueID()
	h.must("security:setup", workspaceSecret, 5)
	_, raw, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	key, err := ssh.NewSignerFromKey(raw)
	if err != nil {
		t.Fatal(err)
	}
	pub, client, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	allowed, err := ssh.NewPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	passphrase := uniqueID()
	encrypted, err := ssh.MarshalPrivateKeyWithPassphrase(client, "fixture", []byte(passphrase))
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(h.backup, pem.EncodeToMemory(encrypted), 0600); err != nil {
		t.Fatal(err)
	}
	ppkKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal("fixture")
	}
	ppkPublic, err := ssh.NewPublicKey(&ppkKey.PublicKey)
	if err != nil {
		t.Fatal("fixture public")
	}
	ppkText := ppkFixture(t, ppkPublic, []*big.Int{ppkKey.D, ppkKey.Primes[0], ppkKey.Primes[1], ppkKey.Precomputed.Qinv}, passphrase)
	savedPPK := decode[object](t, h.must("vault:save", object{"name": "fixture PPK", "username": "fixture", "kind": "key", "privateKey": ppkText, "passphrase": passphrase}))
	if str(savedPPK["fingerprint"]) != ssh.FingerprintSHA256(ppkPublic) {
		t.Fatal("PuTTY fingerprint")
	}
	var passwordUsed, keyUsed, puttyUsed atomic.Bool
	cfg := &ssh.ServerConfig{PasswordCallback: func(c ssh.ConnMetadata, b []byte) (*ssh.Permissions, error) {
		passwordUsed.Store(true)
		if c.User() == "fixture" && string(b) == password {
			return nil, nil
		}
		return nil, errors.New("test authentication failed")
	}, PublicKeyCallback: func(c ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
		if c.User() == "fixture" && bytes.Equal(ppkPublic.Marshal(), k.Marshal()) {
			puttyUsed.Store(true)
			return nil, nil
		}
		if c.User() == "fixture" && bytes.Equal(allowed.Marshal(), k.Marshal()) {
			keyUsed.Store(true)
			return nil, nil
		}
		return nil, errors.New("unexpected key")
	}}
	cfg.AddHostKey(key)
	server, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	remote := t.TempDir()
	var resized atomic.Bool
	go func() {
		for {
			conn, err := server.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				srv, channels, reqs, err := ssh.NewServerConn(conn, cfg)
				if err != nil {
					return
				}
				defer srv.Close()
				go ssh.DiscardRequests(reqs)
				for c := range channels {
					if c.ChannelType() != "session" {
						c.Reject(ssh.UnknownChannelType, "no")
						continue
					}
					ch, reqs, err := c.Accept()
					if err != nil {
						return
					}
					go func() {
						defer ch.Close()
						for req := range reqs {
							switch req.Type {
							case "window-change":
								var size struct{ Cols, Rows, Width, Height uint32 }
								if ssh.Unmarshal(req.Payload, &size) == nil && size.Cols == 99 && size.Rows == 32 {
									resized.Store(true)
								}
								req.Reply(true, nil)
							case "exec":
								req.Reply(true, nil)
								io.WriteString(ch.Stderr(), "fixture diagnostic")
								io.WriteString(ch, "ID=debian\n__TERMDESK_UNAME__\nLinux\n")
								ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Code uint32 }{0}))
								return
							case "pty-req":
								req.Reply(true, nil)
							case "shell":
								req.Reply(true, nil)
								go io.Copy(ch, ch)
							case "subsystem":
								var sub struct{ Name string }
								if ssh.Unmarshal(req.Payload, &sub) != nil || sub.Name != "sftp" {
									req.Reply(false, nil)
									return
								}
								req.Reply(true, nil)
								cmd := exec.CommandContext(h.ctx, "/usr/libexec/sftp-server", "-d", remote)
								cmd.Dir = remote
								cmd.Stdin = ch
								cmd.Stdout = ch
								cmd.Run()
								return
							default:
								req.Reply(false, nil)
							}
						}
					}()
				}
			}()
		}
	}()
	host := fixtureHost(server.Addr().(*net.TCPAddr).Port)
	rejected := decode[string](t, h.must("ssh:create", host, "terminal"))
	h.must("ssh:connect", rejected, map[string]string{"password": password})
	h.until(rejected, func(e serviceEvent) bool { return e.State == "error" && e.Message == errTrustCancelled.Error() })
	if passwordUsed.Load() || keyUsed.Load() {
		t.Fatal("authenticated before host approval")
	}
	h.must("ssh:close", rejected)
	h.waitPeers(0)
	h.expected.Store(ssh.FingerprintSHA256(key.PublicKey()))
	wrong := decode[string](t, h.must("ssh:create", host, "terminal"))
	h.must("ssh:connect", wrong, map[string]string{"password": uniqueID()})
	h.until(wrong, func(e serviceEvent) bool { return e.State == "error" })
	h.must("ssh:close", wrong)
	h.waitPeers(0)
	if !passwordUsed.Load() {
		t.Fatal("fixture never received the rejected login")
	}
	// Future connections must recognize the previously confirmed database key.
	h.expected.Store("")
	passwordUsed.Store(false)
	for _, test := range []struct{ mode, auth string }{{"terminal", "password"}, {"sftp", "password"}, {"terminal", "key"}, {"terminal", "ppk"}} {
		mode := test.mode
		host["auth"] = test.auth
		auth := map[string]string{"password": password}
		if test.auth == "ppk" {
			host["auth"] = "key"
			auth = map[string]string{"credentialId": str(savedPPK["id"])}
		} else if test.auth == "key" {
			token := decode[struct{ Token string }](t, h.must("ssh:key"))
			auth = map[string]string{"keyToken": token.Token, "passphrase": passphrase}
		}
		id := decode[string](t, h.must("ssh:create", host, mode))
		h.must("ssh:connect", id, auth)
		h.until(id, func(e serviceEvent) bool { return e.State == "connected" })
		h.waitPeers(1)
		if mode == "terminal" {
			h.must("security:lock")
			if h.call("ssh:write", id, "locked").Error == "" {
				t.Fatal("accepted input while locked")
			}
			h.must("security:unlock", workspaceSecret)
			h.must("ssh:resize", id, 99, 32)
			h.must("ssh:write", id, "终端回显")
			h.until(id, func(e serviceEvent) bool {
				data, _ := base64.StdEncoding.DecodeString(e.Data)
				return string(data) == "终端回显"
			})
			h.must("ssh:ack", id, len("终端回显"))
			if test.auth == "password" {
				h.exerciseFlow(id, remote)
				if !resized.Load() {
					t.Fatal("window change not received")
				}
				for !bytes.Contains(h.must("host-systems:list"), []byte("debian")) {
					select {
					case <-time.After(10 * time.Millisecond):
					case <-h.ctx.Done():
						t.Fatal("exec channel missing system metadata")
					}
				}
			}
		} else {
			local := decode[struct{ Token string }](t, h.must("files:choose"))
			listing := decode[struct{ Path string }](t, h.must("files:remote", id, remote))
			h.exerciseSftpRecovery(id, listing.Path)
			dropID := decode[string](t, h.must("drop:begin", "ssh", id))
			if h.call("drop:create", dropID, "../outside", false).Error == "" {
				t.Fatal("traversal accepted")
			}
			h.must("drop:create", dropID, "拖入.txt", false)
			h.must("drop:chunk", dropID, base64.StdEncoding.EncodeToString([]byte("从文件管理器拖入")))
			jobs := decode[struct{ Jobs []struct{ ID string } }](t, h.must("drop:finish", dropID, listing.Path))
			if len(jobs.Jobs) != 1 {
				t.Fatal("missing drop job")
			}
			h.until(jobs.Jobs[0].ID, func(e serviceEvent) bool { return e.State == "completed" })
			if decode[string](t, h.must("files:preview-text", id, filepath.Join(listing.Path, "拖入.txt"))) != "从文件管理器拖入" {
				t.Fatal("drop mismatch")
			}
			dir := "目录"
			sub := filepath.Join(h.local, dir, "嵌套")
			if err := os.MkdirAll(sub, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(sub, "中文.txt"), []byte("回环内容"), 0600); err != nil {
				t.Fatal(err)
			}
			for _, direction := range []string{"upload", "download"} {
				job := object{"direction": direction, "session": id, "root": local.Token, "localDir": "", "remoteDir": listing.Path, "name": dir}
				if direction == "download" {
					job["localName"] = "副本"
				}
				transfer := decode[string](t, h.must("files:transfer", job))
				h.until(transfer, func(e serviceEvent) bool {
					if e.State == "failed" {
						t.Fatal("recursive transfer", direction)
					}
					return e.State == "completed"
				})
			}
			file := filepath.Join(listing.Path, dir, "嵌套", "中文.txt")
			if got, err := os.ReadFile(filepath.Join(h.local, "副本", "嵌套", "中文.txt")); err != nil || string(got) != "回环内容" {
				t.Fatal("tree mismatch")
			}
			if decode[string](t, h.must("files:preview-text", id, file)) != "回环内容" {
				t.Fatal("preview mismatch")
			}
			h.must("files:mutate", id, "rename", file, "改名.txt")
			h.must("files:mutate", id, "mkdir", listing.Path, "空目录")
			if err := os.Symlink(filepath.Join(sub, "中文.txt"), file); err != nil {
				t.Fatal(err)
			}
			if h.call("files:preview-text", id, file).Error == "" {
				t.Fatal("preview followed link")
			}
			data := randomBytes(2<<20 + 137)
			name := "回环测试.bin"
			if err := os.WriteFile(filepath.Join(h.local, name), data, 0600); err != nil {
				t.Fatal(err)
			}
			for _, direction := range []string{"upload", "download"} {
				job := map[string]any{"direction": direction, "session": id, "root": local.Token, "localDir": "", "remoteDir": listing.Path, "name": name}
				if direction == "download" {
					job["localName"] = "received.bin"
				}
				transfer := decode[string](t, h.must("files:transfer", job))
				h.until(transfer, func(e serviceEvent) bool { return e.State == "completed" })
			}
			got, err := os.ReadFile(filepath.Join(h.local, "received.bin"))
			if err != nil || !bytes.Equal(got, data) {
				t.Fatal("download mismatch")
			}
			// Two independently authenticated SSH connections, isolated directories.
			other := decode[string](t, h.must("ssh:create", host, "sftp"))
			h.must("ssh:connect", other, auth)
			h.until(other, func(e serviceEvent) bool { return e.State == "connected" })
			target := t.TempDir()
			job := object{"direction": "remote-copy", "session": id, "targetSession": other, "name": name, "sourceDir": listing.Path, "targetDir": target}
			copied := decode[string](t, h.must("files:transfer", job))
			h.until(copied, func(e serviceEvent) bool { return e.State == "completed" })
			if actual, err := os.ReadFile(filepath.Join(target, name)); err != nil || !bytes.Equal(actual, data) {
				t.Fatal("cross-session copy mismatch")
			}
			h.must("ssh:close", other)
			h.waitPeers(1)
		}
		h.must("ssh:close", id)
		h.waitPeers(0)
	}
	if !keyUsed.Load() || !passwordUsed.Load() || !puttyUsed.Load() {
		t.Fatal("missing authentication mode")
	}
}

func TestServiceRDP(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("requires FreeRDP fixture")
	}
	h := newServiceTest(t)
	h.must("security:setup", uniqueID(), 5)
	dir := t.TempDir()
	key, cert := filepath.Join(dir, "key.pem"), filepath.Join(dir, "cert.pem")
	if err := exec.Command("/opt/homebrew/opt/openssl@3/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost").Run(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(cert)
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode(raw)
	certificate, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(certificate.Raw)
	h.expected.Store(hex.EncodeToString(digest[:]))
	password := uniqueID()
	file := filepath.Join(dir, "fixture.json")
	config, _ := json.Marshal(map[string]any{"directory": dir, "key": key, "cert": cert, "password": password, "timeoutSeconds": 35})
	if err = os.WriteFile(file, config, 0600); err != nil {
		t.Fatal(err)
	}
	fixture := exec.CommandContext(h.ctx, "../rdp/native/macos/.cache/fixture-server", file)
	out, err := fixture.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	in, _ := fixture.StdinPipe()
	defer in.Close()
	if err = fixture.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { fixture.Process.Kill(); fixture.Wait() }()
	reader := bufio.NewReader(out)
	line, err := reader.ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	go io.Copy(io.Discard, reader)
	listening := decode[struct{ Port int }](t, line)
	host := fixtureHost(listening.Port)
	host["protocol"] = "rdp"
	host["domain"] = "fixture"
	connected := decode[struct{ ID string }](t, h.must("rdp:connect", map[string]any{"host": host, "password": password, "width": 800, "height": 600}))
	id := connected.ID
	h.must("rdp:activate", id)
	h.must("rdp:bounds", map[string]any{"id": id, "visible": true, "focused": true, "rect": map[string]int{"x": 0, "y": 48, "width": 800, "height": 600}})
	h.until(id, func(e serviceEvent) bool {
		if e.Type != "frame" {
			return false
		}
		if len(e.Frame.Data) == 0 || e.Frame.Width < 320 {
			t.Fatal("invalid RDP frame")
		}
		h.must("rdp:present", map[string]any{"id": id, "seq": e.Frame.Seq})
		t.Log(fmt.Sprintf("FreeRDP TLS session delivered %dx%d pixels", e.Frame.Width, e.Frame.Height))
		return true
	})
	h.must("rdp:close", id)
}

func TestServiceStaleDatabase(t *testing.T) {
	h := newServiceTest(t)
	pw := uniqueID()
	h.must("security:setup", pw, 5)
	other := newServiceTest(t)
	other.s.stop()
	other.profile = h.profile
	other.start()
	other.must("security:unlock", pw)
	other.must("snippets:save", object{"name": "new", "command": "echo new"})
	if h.call("snippets:save", object{"name": "stale", "command": "echo stale"}).Error == "" {
		t.Fatal("overwrote newer database")
	}
	h.s.stop()
	h.start()
	h.must("security:unlock", pw)
	items := h.must("snippets:list")
	if !bytes.Contains(items, []byte("echo new")) || bytes.Contains(items, []byte("echo stale")) {
		t.Fatal("lost changes made by another instance")
	}
}

// Use only the disposable workspace created by interop.test.ts.
func TestServiceElectronBackup(t *testing.T) {
	dir := os.Getenv("TERMDESK_LAB_FIXTURES")
	if dir == "" {
		t.Skip("requires Electron fixture")
	}
	h := newServiceTest(t)
	t.Run("original profile without import", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
		config := filepath.Join(home, "Library", "Application Support")
		if runtime.GOOS == "windows" {
			config = os.Getenv("APPDATA")
		}
		profile, err := workspaceProfile()
		if err != nil || profile != filepath.Join(config, "TermDesk") {
			t.Fatal("wrong workspace directory")
		}
		before, err := os.ReadFile(filepath.Join(dir, "termdesk.db"))
		if err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(profile, "termdesk.db")
		if os.MkdirAll(profile, 0700) != nil || os.WriteFile(file, before, 0600) != nil {
			t.Fatal("cannot prepare original profile")
		}
		local := newServiceTest(t)
		local.s.stop()
		local.profile = profile
		local.start()
		status := decode[object](t, local.must("security:status"))
		if status["configured"] != true || status["locked"] != true || status["error"] != nil {
			t.Fatal("existing database did not start locked")
		}
		local.must("security:unlock", "temporary-interop-only")
		if !bytes.Contains(local.must("workspace:load"), []byte("edge-gateway-01")) ||
			!bytes.Contains(local.must("vault:list"), []byte("electron-fixture")) ||
			!bytes.Contains(local.must("snippets:list"), []byte("electron-snippet")) {
			t.Fatal("original workspace not loaded")
		}
		if after, err := os.ReadFile(file); err != nil || !bytes.Equal(before, after) {
			t.Fatal("opening the original database changed its contents")
		}
	})
	h.backup = filepath.Join(dir, "from-electron.db")
	token := uniqueID()
	h.must("security:begin", "import", token)
	h.must("database:select", token)
	if h.call("database:import", uniqueID(), token).Error == "" {
		t.Fatal("accepted wrong backup password")
	}
	h.must("database:import", "temporary-interop-only", token)
	h.must("security:end", token)
	if !bytes.Contains(h.must("workspace:load"), []byte("edge-gateway-01")) ||
		!bytes.Contains(h.must("vault:list"), []byte("electron-fixture")) ||
		!bytes.Contains(h.must("snippets:list"), []byte("electron-snippet")) {
		t.Fatal("incomplete imported workspace")
	}
	h.must("snippets:save", map[string]any{"name": "wails-snippet", "command": "echo fixture"})
	h.backup = filepath.Join(dir, "from-wails.db")
	token = uniqueID()
	h.must("security:begin", "export", token)
	h.must("database:export", token)
	h.must("security:end", token)
}

// Drop the subsystem without disconnecting SSH. The next explicit operation
// must open a replacement and must not replay a previous mutation.
func (h *serviceTest) exerciseSftpRecovery(id, dir string) {
	t := h.t
	h.s.mu.Lock()
	c := h.s.sessions[id]
	h.s.mu.Unlock()
	f, err := c.sftp()
	if err != nil {
		t.Fatal("missing subsystem")
	}
	f.Close()
	deadline := time.Now().Add(3 * time.Second)
	for {
		c.filesMu.Lock()
		removed := c.files == nil
		c.filesMu.Unlock()
		if removed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("retained closed subsystem")
		}
		time.Sleep(time.Millisecond)
	}
	h.must("files:remote", id, dir)
	if err := h.call("files:remote", id, filepath.Join(dir, "missing")).Error; !strings.HasSuffix(err, "目录不存在") {
		t.Fatal("missing directory reason")
	}
	for _, test := range []struct{ name, text, want string }{
		{"binary", "input\x00", "配置文件不是 UTF-8 文本"},
		{"bad-utf8", "\xFF", "配置文件不是 UTF-8 文本"},
		{"large", strings.Repeat("x", 1<<20+1), "配置文件超过 1 MiB，无法预览"},
		{".bash_history", "first\nsecond\nfirst\n", ""},
		{".zsh_history", ": 1:0;third\n", ""},
	} {
		name := filepath.Join(dir, test.name)
		if err := os.WriteFile(name, []byte(test.text), 0600); err != nil {
			t.Fatal("test file")
		}
		if test.want != "" && h.call("files:preview-text", id, name).Error != test.want {
			t.Fatal("incorrect preview error", test.name)
		}
	}
	if strings.Join(decode[[]string](t, h.must("ssh:history", id)), ",") != "first,second,third" {
		t.Fatal("history order or deduplication")
	}
	if h.call("files:mutate", id, "delete", filepath.Join(dir, "missing")).Error != "文件或目录不存在" {
		t.Fatal("unexpected deletion confirmation")
	}
	h.must("files:mutate", id, "mkdir", dir, "empty")
	empty := filepath.Join(dir, "empty")
	if decode[bool](t, h.must("files:mutate", id, "delete", empty)) {
		t.Fatal("delete was not cancelled")
	}
	h.expected.Store(empty)
	if !decode[bool](t, h.must("files:mutate", id, "delete", empty)) {
		t.Fatal("confirmed empty directory removal")
	}
	h.expected.Store("")
}

func (h *serviceTest) waitPeers(count int) {
	h.t.Helper()
	until := time.Now().Add(3 * time.Second)
	for {
		pool := h.s
		pool.mu.Lock()
		n := len(pool.sessions)
		pool.mu.Unlock()
		if n == count {
			return
		}
		if time.Now().After(until) {
			h.t.Fatalf("Go SSH connection count %d, want %d", n, count)
		}
		time.Sleep(time.Millisecond * 5)
	}
}

// Cross the production pause threshold without acknowledging any output.
// After resuming, all buffered terminal data must still arrive in order.
func (h *serviceTest) exerciseFlow(id, remote string) {
	const block = 16 << 10
	sent := make([]byte, 0, 24*block)
	received := 0
	read := func() {
		h.until(id, func(e serviceEvent) bool {
			if e.Type != "data" {
				return false
			}
			part, err := base64.StdEncoding.DecodeString(e.Data)
			end := received + len(part)
			if err != nil || end > len(sent) || !bytes.Equal(part, sent[received:end]) {
				h.t.Fatal("SSH bytes out of order")
			}
			received = end
			return true
		})
	}
	for i := 0; i < 24; i++ {
		part := strings.Repeat(string(rune('a'+i)), block)
		sent = append(sent, part...)
		h.must("ssh:write", id, part)
		for i < 16 && received < len(sent) {
			read()
		}
	}
	for received <= highWater {
		read()
	}
	// SFTP on this same SSH connection must remain live while the terminal is paused.
	listing := decode[struct{ Path string }](h.t, h.must("files:remote", id, remote))
	if listing.Path == "" {
		h.t.Fatal("SFTP stalled behind terminal backpressure")
	}
	h.waitPeers(1)
	select {
	case p := <-h.events:
		if p.Event == "ssh:event" {
			h.t.Fatal("SSH output continued while paused")
		}
	case <-time.After(80 * time.Millisecond):
	}
	for i := 0; i < 16; i++ {
		h.must("ssh:ack", id, block)
	}
	for received < len(sent) {
		read()
	}
	for i := 0; i < 8; i++ {
		h.must("ssh:ack", id, block)
	}
}

// The remote peer accepts the TCP connection but never sends a banner.
// Closing the tab must interrupt the handshake well before readyTimeout.
func TestServiceSSHCancelHandshake(t *testing.T) {
	h := newServiceTest(t)
	h.must("security:setup", uniqueID(), 5)
	server, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	server.SetDeadline(time.Now().Add(5 * time.Second))
	host := fixtureHost(server.Addr().(*net.TCPAddr).Port)
	id := decode[string](t, h.must("ssh:create", host, "terminal"))
	h.must("ssh:connect", id, map[string]string{"password": uniqueID()})
	conn, err := server.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	h.waitPeers(1)
	h.must("ssh:close", id)
	h.waitPeers(0)
	conn.SetReadDeadline(time.Now().Add(time.Second))
	if _, err = io.Copy(io.Discard, conn); err != nil {
		t.Fatal("SSH socket remained open after close")
	}
}

func TestServiceMergeCredentials(t *testing.T) {
	h := newServiceTest(t)
	if h.call("security:setup", uniqueID(), nil).Error == "" {
		t.Fatal("invalid lock timeout")
	}
	original := uniqueID()
	local := uniqueID()
	h.must("security:setup", original, 5)
	cred := decode[object](t, h.must("vault:generate", "fixture", uniqueID(), "fixture"))
	id := str(cred["id"])
	if id == "" || !bytes.Contains(h.must("vault:public", id), []byte("ssh-ed25519")) {
		t.Fatal("key generation")
	}
	if h.call("vault:export-credential", id, 0, local).Error == "" {
		t.Fatal("bad export auth accepted")
	}
	if !bytes.Contains(h.must("vault:export-credential", id, 0, original), []byte("OPENSSH PRIVATE KEY")) {
		t.Fatal("credential export")
	}
	if bytes.Contains(h.must("vault:list"), []byte("PRIVATE KEY")) {
		t.Fatal("credential disclosure")
	}
	h.must("snippets:save", object{"name": "original", "command": "pwd"})
	token := uniqueID()
	h.must("security:begin", "export", token)
	h.must("database:export", token)
	h.must("security:end", token)
	h.s.stop()
	h.profile = t.TempDir()
	h.start()
	h.must("security:setup", local, 5)
	h.must("snippets:save", object{"name": "local", "command": "ls"})
	token = uniqueID()
	h.must("security:begin", "import", token)
	h.must("database:select", token)
	h.must("database:import", original, token)
	h.must("security:end", token)
	h.must("security:lock")
	if h.call("security:unlock", original).Error == "" {
		t.Fatal("source replaced local authentication")
	}
	h.must("security:unlock", local)
	if len(decode[[]object](t, h.must("snippets:list"))) != 2 || !bytes.Contains(h.must("vault:list"), []byte(id)) {
		t.Fatal("merge lost entries")
	}
	h.must("vmrack:connection")
	if err := os.WriteFile(h.backup, []byte("invalid"), 0600); err != nil {
		t.Fatal(err)
	}
	token = uniqueID()
	h.must("security:begin", "import", token)
	if h.call("database:select", token).Error == "" {
		t.Fatal("corrupt database accepted")
	}
	h.must("security:end", token)
	if !bytes.Contains(h.must("vault:list"), []byte(id)) {
		t.Fatal("corrupt backup damaged vault")
	}
}

// Run the real PIV wire protocol and envelope crypto against the native
// module's test-only reader. The shipped binary has no fixture mode.
func newPIVTest(t *testing.T) *serviceTest {
	h := newServiceTest(t)
	binary := filepath.Join(t.TempDir(), "yubikey")
	if runtime.GOOS == "windows" {
		binary += ".exe"
	}
	build := exec.Command("go", "test", "-mod=vendor", "-c", "-o", binary, ".")
	build.Dir = "../../native/security"
	if err := build.Run(); err != nil {
		t.Fatal("build test reader", err)
	}
	h.s.pivCommand = func(ctx context.Context) *exec.Cmd { return exec.CommandContext(ctx, binary) }
	t.Setenv("TERMDESK_TEST_PIV_DEVICE", "1")
	t.Setenv("TERMDESK_TEST_PIV_WAIT", "")
	return h
}
func TestServicePIV(t *testing.T) {
	h := newPIVTest(t)
	old, next, token := uniqueID(), uniqueID(), uniqueID()
	h.must("security:setup", old, 5)
	h.must("snippets:save", object{"name": "before", "command": "pwd"})
	original := bytes.Clone(h.s.db.Documents)
	h.must("security:begin", "pair", token)
	if h.call("security:pair", "backup", "备用", token).Error == "" {
		t.Fatal("backup before primary")
	}
	h.must("security:pair", "primary", "主钥匙", token)
	h.must("security:hardware", 10, old, token)
	h.must("security:end", token)
	if bytes.Equal(original, h.s.db.Documents) || h.s.db.Minutes != 5 {
		t.Fatal("rotation or lock interval")
	}
	h.must("security:lock")
	h.must("security:unlock", "")
	h.must("security:begin", "manage", token)
	h.must("security:rename-key", 1, "主钥匙改名", token)
	h.must("security:prepare-key", "add", token)
	t.Setenv("TERMDESK_TEST_PIV_DEVICE", "2")
	h.must("security:register-key", token)
	h.must("security:confirm-key", "备用", token)
	t.Setenv("TERMDESK_TEST_PIV_DEVICE", "1")
	h.must("security:remove-key", 1, token)
	if h.call("security:remove-key", 2, token).Error == "" {
		t.Fatal("last key removal")
	}
	h.must("security:end", token)
	t.Setenv("TERMDESK_TEST_PIV_DEVICE", "2")
	h.must("security:lock")
	status := decode[object](t, h.must("security:unlock", ""))
	if !flag(status["primaryVacant"]) || len(list(status["pairedKeys"])) != 1 {
		t.Fatal("missing retained key")
	}
	h.must("security:begin", "password", token)
	if h.call("security:password", "", next, token).Error == "" {
		t.Fatal("missing hardware check")
	}
	h.must("security:verify-switch", token)
	h.must("security:password", "", next, token)
	h.must("security:end", token)
	h.must("security:lock")
	if h.call("security:unlock", old).Error == "" {
		t.Fatal("obsolete password accepted")
	}
	h.must("security:unlock", next)
	if !bytes.Contains(h.must("snippets:list"), []byte("before")) {
		t.Fatal("lost encrypted data")
	}
}

func TestLateTouchAndCooldown(t *testing.T) {
	s := &service{ctx: context.Background(), windows: map[int]*workspaceWindow{1: newWindow()}, event: func(packet, []byte) {}}
	s.mu.Lock()
	_, err := s.withDevice(1, "paired", func(d *prompt) (any, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if _, err := s.deviceReply(1, "security:cancel", params{encode(d.id)}); err != nil {
			t.Fatal(err)
		}
		return true, nil
	})
	defer s.mu.Unlock()
	if err != presented {
		t.Fatal("late touch accepted")
	}
	deadline := s.hardware.cooldown
	s.endTask()
	_, err = s.withDevice(1, "fido", func(*prompt) (any, error) { t.Fatal("cooldown bypassed"); return nil, nil })
	if err != presented || deadline != s.hardware.cooldown || time.Until(deadline) > 15*time.Second || time.Until(deadline) < 14*time.Second {
		t.Fatal("shared cooldown")
	}
}
