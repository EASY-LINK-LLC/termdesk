package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"maps"
	"math/big"
	"runtime"
	"strings"
	"time"

	"github.com/dop251/goja"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

const recoveryDoc = "host-root-passwords-v1.json"

func (c *connection) accountVM(vm *goja.Runtime, ctx context.Context) {
	s := c.s
	var readFrom *snapshot
	guard := func(ok bool) {
		if !ok || ctx.Err() != nil {
			panic(vm.NewGoError(invalid))
		}
	}
	vm.Set("accountRead", func(name string) any {
		s.mu.Lock()
		defer s.mu.Unlock()
		guard(s.key != nil && (name == document || name == vaultDoc || name == recoveryDoc || name == fidoDoc))
		if readFrom == nil {
			readFrom = s.db
		}
		guard(s.db == readFrom)
		var docs map[string]sealed
		guard(json.Unmarshal(s.db.Documents, &docs) == nil)
		item, ok := docs[name]
		if !ok {
			return nil
		}
		raw, err := s.db.open(s.key, item, name)
		guard(err == nil)
		defer clear(raw)
		return string(raw)
	})
	vm.Set("accountCommit", func(text string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		guard(s.key != nil && readFrom != nil && s.db == readFrom)
		var pairs [][2]string
		guard(json.Unmarshal([]byte(text), &pairs) == nil && len(pairs) > 0)
		changes := map[string]json.RawMessage{}
		for _, p := range pairs {
			guard(p[0] == document || p[0] == vaultDoc || p[0] == recoveryDoc)
			changes[p[0]] = json.RawMessage(p[1])
		}
		guard(s.writeRaw(changes) == nil)
		readFrom = s.db
		if _, ok := changes[document]; ok {
			data, err := s.read(document, nil)
			guard(err == nil)
			s.revision++
			s.broadcast("workspace:changed", object{"data": data, "revision": s.revision})
		}
		s.broadcast("vault:changed")
	})
	vm.Set("accountDraft", func(op, value string) string {
		s.mu.Lock()
		defer s.mu.Unlock()
		guard(s.key != nil)
		label := "draft/" + c.id
		switch op {
		case "save":
			item, err := s.db.seal(s.key, []byte(value), label)
			guard(err == nil)
			c.draft = item
		case "read":
			data, err := s.db.open(s.key, c.draft, label)
			guard(err == nil)
			defer clear(data)
			return string(data)
		case "clear":
			c.draft = sealed{}
		}
		return ""
	})
	vm.Set("randomPort", func(current int) int {
		for {
			n, err := rand.Int(rand.Reader, big.NewInt(40000))
			guard(err == nil)
			p := 20000 + int(n.Int64())
			if p != current {
				return p
			}
		}
	})
	vm.Set("sessionEncrypt", func(key, hash, b64 string) string {
		block, _ := pem.Decode([]byte(key))
		guard(block != nil && hash == "sha256")
		pub, err := x509.ParsePKIXPublicKey(block.Bytes)
		guard(err == nil)
		rsaKey, ok := pub.(*rsa.PublicKey)
		guard(ok && rsaKey.Size() >= 256 && rsaKey.Size() <= 1024)
		raw, err := base64.StdEncoding.DecodeString(b64)
		guard(err == nil)
		defer clear(raw)
		out, err := rsa.EncryptOAEP(sha256.New(), rand.Reader, rsaKey, raw, nil)
		guard(err == nil)
		return base64.StdEncoding.EncodeToString(out)
	})
	vm.Set("accountPreflight", func(id string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		_, err := s.credentials(c.w, c.host, object{"credentialId": id})
		guard(err == nil)
	})
	vm.Set("accountMigrated", func(port int) {
		s.mu.Lock()
		defer s.mu.Unlock()
		guard(port >= 20000 && port < 60000)
		c.migrated = port
	})
	vm.Set("accountProbe", func(port int, user, key string) loginResult {
		return c.checkLogin(ctx, port, user, nil, false, false, key)
	})
	vm.Set("accountLogin", func(port int, user, refs string, existing, admin bool) loginResult {
		var ids []string
		guard(json.Unmarshal([]byte(refs), &ids) == nil && len(ids) > 0)
		return c.checkLogin(ctx, port, user, ids, existing, admin, "")
	})
	vm.Set("accountAdmin", func() { guard(c.adminSession(ctx)) })
}
func (c *connection) adminSession(ctx context.Context) bool {
	s := c.s
	s.mu.Lock()
	var candidates []*connection
	for _, o := range s.sessions {
		if o != c && o.route == c.route && o.w == c.w && o.mode == "terminal" && o.state == "connected" && o.host["address"] == c.host["address"] && o.host["port"] == c.host["port"] && o.host["username"] != "root" && o.hostKey != nil && bytes.Equal(o.hostKey.Marshal(), c.hostKey.Marshal()) {
			candidates = append(candidates, o)
		}
	}
	s.mu.Unlock()
	for _, o := range candidates {
		login, err := o.readAccount(ctx, "ssh:is-root-session")
		if err != nil || string(login) != "false" {
			continue
		}
		fg, err := o.readAccount(ctx, "foreground")
		if err == nil && string(fg) == `"0"` && o.ctx.Err() == nil {
			return true
		}
	}
	return false
}

// Check acceptance of a selected public key without possessing or forwarding
// its private key. This can never produce a signature or complete login.
type publicCheck struct {
	pub      ssh.PublicKey
	accepted bool
}

func (p *publicCheck) PublicKey() ssh.PublicKey { return p.pub }
func (p *publicCheck) Sign(io.Reader, []byte) (*ssh.Signature, error) {
	p.accepted = true
	return nil, invalid
}
func (p *publicCheck) SignWithAlgorithm(io.Reader, []byte, string) (*ssh.Signature, error) {
	p.accepted = true
	return nil, invalid
}

func (c *connection) checkLogin(parent context.Context, port int, user string, ids []string, existing, admin bool, public string) loginResult {
	if parent.Err() != nil || c.hostKey == nil || user == "" || port < 1 || port > 65535 {
		return loginUnavailable
	}
	timeout := 120 * time.Second
	if public != "" {
		timeout = 9 * time.Second
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	addr := sshAddress(str(c.host["address"]), port)
	var progress loginProgress
	var login deviceLogin
	cfg := progress.config(user, c.hostKey)
	s := c.s
	var probe *publicCheck
	var elevated *elevationAgent
	if public != "" {
		k, _, _, rest, err := ssh.ParseAuthorizedKey([]byte(public))
		if err != nil || len(rest) != 0 {
			return loginPublicKey
		}
		probe = &publicCheck{pub: k}
		cfg.Auth = []ssh.AuthMethod{ssh.PublicKeys(probe)}
	} else {
		s.mu.Lock()
		if c.approval != nil || c.verifying != nil {
			s.mu.Unlock()
			return loginBusy
		}
		if s.key == nil || len(ids) == 0 {
			s.mu.Unlock()
			return loginUnavailable
		}
		host := maps.Clone(c.host)
		if !existing {
			host["auth"] = "key"
			host["username"] = user
			host["port"] = port
		}
		var entries []any
		for _, id := range ids {
			e, err := s.credentials(c.w, host, object{"credentialId": id})
			if err != nil {
				s.mu.Unlock()
				return loginCredential
			}
			entries = append(entries, e)
		}
		prev := c.forward
		c.forward = nil
		c.verifying = cancel
		s.mu.Unlock()
		defer func() {
			s.mu.Lock()
			c.forward = prev
			c.verifying = nil
			s.mu.Unlock()
			c.event(object{"type": "elevation", "stage": "closed"})
		}()
		entry := obj(entries[0])
		switch {
		case entry["device"] != nil:
			var candidates []any
			for _, e := range entries {
				candidates = append(candidates, obj(e)["device"])
			}
			defer login.clearPIN()
			cfg.Auth = []ssh.AuthMethod{login.auth(c, ctx, candidates, &elevated)}
		case entry["kind"] == "key":
			k, err := signer(str(entry["privateKey"]), str(entry["passphrase"]))
			if err != nil {
				return loginPrivateKey
			}
			cfg.Auth = []ssh.AuthMethod{ssh.PublicKeys(k)}
			s.mu.Lock()
			elevated = c.softwareAgent(ctx, k.PublicKey(), entry)
			s.mu.Unlock()
		case existing && entry["kind"] == "password":
			cfg.Auth = []ssh.AuthMethod{ssh.Password(str(entry["password"]))}
		default:
			return loginCredential
		}
	}
	raw, err := c.dial(ctx, addr)
	if err != nil {
		return networkResult(err, runtime.GOOS)
	}
	defer raw.Close()
	stop := context.AfterFunc(ctx, func() { raw.Close() })
	defer stop()
	conn, channels, requests, err := ssh.NewClientConn(raw, addr, cfg)
	if conn != nil {
		defer conn.Close()
	}
	status := progress.result(ctx, err, probe, &login, public != "" || !existing || c.host["auth"] == "key")
	if status == loginDevice {
		return deviceResult(login.failure)
	}
	if status != loginOK || probe != nil || !admin {
		return status
	}
	if elevated == nil {
		return loginForward
	}
	client := ssh.NewClient(conn, channels, requests)
	defer client.Close()
	elevated.ns = fmt.Sprintf("termdesk-sudo-%x", sha256.Sum256(append(bytes.Clone(c.hostKey.Marshal()), []byte("\x00"+user)...)))
	elevated.target = object{"username": user, "port": port}
	s.mu.Lock()
	c.forward = elevated
	s.mu.Unlock()
	if agent.ForwardToAgent(client, elevated) != nil {
		return loginForward
	}
	shell, err := client.NewSession()
	if err != nil {
		return loginForward
	}
	defer shell.Close()
	if agent.RequestAgentForwarding(shell) != nil {
		return loginForward
	}
	out := &boundedOutput{limit: 64}
	shell.Stdout = out
	err = shell.Run("sudo -k -S -p '' -- /usr/bin/id -u")
	if ctx.Err() == context.Canceled {
		return loginCancelled
	}
	if ctx.Err() != nil {
		return loginTimeout
	}
	if err != nil || strings.TrimSpace(out.String()) != "0" {
		return loginAdmin
	}
	return loginOK
}
