package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// Only A has a TCP listener. B and C both use the same logical loopback
// destination and can only be reached through their respective parent.
type jumpChannel struct{ ssh.Channel }

func (jumpChannel) LocalAddr() net.Addr              { return &net.TCPAddr{} }
func (jumpChannel) RemoteAddr() net.Addr             { return &net.TCPAddr{} }
func (jumpChannel) SetDeadline(time.Time) error      { return nil }
func (jumpChannel) SetReadDeadline(time.Time) error  { return nil }
func (jumpChannel) SetWriteDeadline(time.Time) error { return nil }

type jumpPeer struct {
	ctx       context.Context
	config    *ssh.ServerConfig
	next      *jumpPeer
	name, dir string
}

func (p *jumpPeer) serve(raw net.Conn) {
	defer raw.Close()
	conn, channels, reqs, err := ssh.NewServerConn(raw, p.config)
	if err != nil {
		return
	}
	defer conn.Close()
	go ssh.DiscardRequests(reqs)
	for item := range channels {
		switch item.ChannelType() {
		case "direct-tcpip":
			var dst struct {
				Host   string
				Port   uint32
				Origin string
				Source uint32
			}
			if ssh.Unmarshal(item.ExtraData(), &dst) != nil || p.next == nil || dst.Host != "127.0.0.1" || dst.Port != 32221 {
				item.Reject(ssh.Prohibited, "fixture only")
				continue
			}
			ch, r, e := item.Accept()
			if e != nil {
				return
			}
			go ssh.DiscardRequests(r)
			go p.next.serve(jumpChannel{ch})
		case "session":
			ch, r, e := item.Accept()
			if e != nil {
				return
			}
			go p.session(ch, r)
		default:
			item.Reject(ssh.UnknownChannelType, "fixture only")
		}
	}
}
func (p *jumpPeer) session(ch ssh.Channel, requests <-chan *ssh.Request) {
	defer ch.Close()
	for req := range requests {
		switch req.Type {
		case "pty-req", "auth-agent-req@openssh.com", "window-change":
			req.Reply(true, nil)
		case "shell":
			req.Reply(true, nil)
			buf := make([]byte, 128)
			for {
				n, err := ch.Read(buf)
				if err != nil || bytes.Contains(buf[:n], []byte("exit")) {
					return
				}
				if bytes.Contains(buf[:n], []byte("ping")) {
					io.WriteString(ch, p.name)
				}
			}
		case "exec":
			req.Reply(true, nil)
			// Only canned output. No execution of a client-supplied command.
			io.Copy(io.Discard, ch)
			io.WriteString(ch, "1000")
			ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Code uint32 }{0}))
			return
		case "subsystem":
			req.Reply(true, nil)
			cmd := exec.CommandContext(p.ctx, "/usr/libexec/sftp-server", "-R", "-d", p.dir)
			cmd.Dir = p.dir
			cmd.Stdin = ch
			cmd.Stdout = ch
			cmd.Run()
			return
		default:
			req.Reply(false, nil)
		}
	}
}
func TestServiceSSHJump(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("uses macOS OpenSSH SFTP subsystem")
	}
	h := newServiceTest(t)
	h.must("security:setup", uniqueID(), 0)
	h.jumpPath(nil, "", "")
}

func (h *serviceTest) jumpPath(device ssh.PublicKey, ref, pin string) {
	t := h.t
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	password := uniqueID()
	peers := make([]*jumpPeer, 3)
	fingerprints := make([]string, 3)
	for i, name := range []string{"A", "B", "C"} {
		_, priv, _ := ed25519.GenerateKey(rand.Reader)
		key, _ := ssh.NewSignerFromKey(priv)
		cfg := &ssh.ServerConfig{}
		if device != nil && i > 0 {
			cfg.PublicKeyCallback = func(_ ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
				if !bytes.Equal(k.Marshal(), device.Marshal()) {
					return nil, invalid
				}
				return nil, nil
			}
		} else {
			cfg.PasswordCallback = func(_ ssh.ConnMetadata, b []byte) (*ssh.Permissions, error) {
				if string(b) != password {
					return nil, invalid
				}
				return nil, nil
			}
		}
		cfg.AddHostKey(key)
		fingerprints[i] = ssh.FingerprintSHA256(key.PublicKey())
		peers[i] = &jumpPeer{ctx: h.ctx, config: cfg, name: name, dir: t.TempDir()}
		if err := os.WriteFile(filepath.Join(peers[i].dir, ".bash_history"), []byte("fixture-"+name+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
		if i > 0 {
			peers[i-1].next = peers[i]
		}
	}
	go func() {
		raw, e := listener.Accept()
		if e == nil {
			peers[0].serve(raw)
		}
	}()
	var ids []string
	for i := range peers {
		host := fixtureHost(listener.Addr().(*net.TCPAddr).Port)
		args := []any{host, "terminal"}
		auth := object{"password": password}
		if i > 0 {
			parent := ids[i-1]
			h.must("ssh:write", parent, "ssh -p 32221 fixture@127.0.0.1")
			route := decode[string](t, h.must("ssh:prepare-jump", parent))
			if len(route) != 64 {
				t.Fatal("missing route")
			}
			host["port"] = 32221
			host["id"] = "quick-jump-" + route + "-" + uniqueID()
			if h.call("ssh:create", host, "terminal").Error == "" {
				t.Fatal("jump connected directly")
			}
			if i == 2 && h.call("ssh:create", host, "terminal", ids[0]).Error == "" {
				t.Fatal("route confusion")
			}
			if i == 1 {
				blocked := fixtureHost(32222)
				blocked["id"] = host["id"]
				refused := decode[string](t, h.must("ssh:create", blocked, "terminal", parent))
				h.must("ssh:connect", refused, auth)
				h.until(refused, func(e serviceEvent) bool { return e.State == "error" })
				h.must("ssh:close", refused)
			}
			args = append(args, parent)
			if device != nil {
				host["auth"] = "key"
				auth = object{"credentialId": ref}
			}
		}
		h.expected.Store(fingerprints[i])
		id := decode[string](t, h.must("ssh:create", args...))
		ids = append(ids, id)
		h.must("ssh:connect", id, auth)
		touched := false
		h.until(id, func(e serviceEvent) bool {
			if e.Type == "fido-pin" {
				h.must("ssh:fido-pin", id, pin)
			}
			if e.Message == "等待触摸 YubiKey" {
				touched = true
			}
			return e.State == "connected"
		})
		if i > 0 && device != nil && !touched {
			t.Fatal("jump missed device signing")
		}
		if i > 0 {
			c := h.s.sessions[id]
			if !c.verifyConnection(h.ctx) {
				t.Fatal("firewall check used wrong path")
			}
			if device != nil && c.checkLogin(h.ctx, 32221, "fixture", nil, false, false, string(ssh.MarshalAuthorizedKey(device))) != loginOK {
				t.Fatal("key verification did not use parent")
			}
		}
	}
	for i := len(ids) - 1; i >= 0; i-- {
		id := ids[i]
		history := decode[[]string](t, h.must("ssh:history", id))
		if len(history) != 1 || history[0] != "fixture-"+peers[i].name {
			t.Fatal("wrong SFTP host")
		}
		h.must("ssh:write", id, "ping")
		h.until(id, func(e serviceEvent) bool {
			d, _ := base64.StdEncoding.DecodeString(e.Data)
			return string(d) == peers[i].name
		})
		h.must("ssh:write", id, "exit\r")
		h.until(id, func(e serviceEvent) bool { return e.State == "closed" })
		h.must("ssh:close", id)
	}
}
