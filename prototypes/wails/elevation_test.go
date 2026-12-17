package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestServiceApproval(t *testing.T) {
	h := newServiceTest(t)
	secret := uniqueID()
	h.must("security:setup", secret, 5)
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	k, err := ssh.NewSignerFromKey(private)
	if err != nil {
		t.Fatal(err)
	}
	block, err := ssh.MarshalPrivateKey(private, "")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(h.ctx)
	defer cancel()
	c := &connection{s: h.s, ctx: ctx, cancel: cancel, id: uniqueID(), w: 1, state: "connected", mode: "terminal"}
	a := c.softwareAgent(ctx, k.PublicKey(), object{"privateKey": string(pem.EncodeToMemory(block))})
	a.ns = "termdesk-sudo-" + uniqueID()
	c.forward = a
	h.s.mu.Lock()
	h.s.sessions[c.id] = c
	h.s.mu.Unlock()
	defer func() { h.s.mu.Lock(); delete(h.s.sessions, c.id); h.s.mu.Unlock() }()
	message := append([]byte("SSHSIG"), ssh.Marshal(struct {
		Namespace, Reserved, Hash string
		Digest                    []byte
	}{a.ns, "", "sha512", randomBytes(64)})...)
	bad := bytes.Clone(message)
	bad[12] ^= 1
	if validChallenge(a.ns, bad) || validChallenge(a.ns, append(message, 0)) || !validChallenge(a.ns, message) {
		t.Fatal("namespace")
	}
	if _, err = a.Sign(a.pub, bad); err == nil {
		t.Fatal("wrong namespace")
	}
	for _, kind := range []string{"success", "cancel", "lock"} {
		done := make(chan bool, 1)
		go func() { sig, err := a.Sign(a.pub, message); done <- err == nil && a.pub.Verify(message, sig) == nil }()
		var id string
		for id == "" {
			select {
			case e := <-h.events:
				var data []object
				json.Unmarshal(e.Args, &data)
				if len(data) > 0 {
					id = str(data[0]["requestId"])
				}
			case <-time.After(4 * time.Second):
				t.Fatal("approval not requested")
			}
		}
		if h.call("ssh:confirm-elevation", c.id, uniqueID(), secret).Error == "" {
			t.Fatal("stale id")
		}
		switch kind {
		case "success":
			if !bytes.Contains(h.must("ssh:confirm-elevation", c.id, id, uniqueID()), []byte("passwordError")) {
				t.Fatal("wrong password")
			}
			h.must("ssh:confirm-elevation", c.id, id, secret)
		case "cancel":
			h.must("ssh:cancel-elevation", c.id, id)
		case "lock":
			h.must("security:lock")
		}
		select {
		case ok := <-done:
			if ok != (kind == "success") {
				t.Fatal(kind)
			}
		case <-time.After(time.Second):
			t.Fatal("request remained active")
		}
		if h.call("ssh:confirm-elevation", c.id, id, secret).Error == "" {
			t.Fatal("approval replay")
		}
	}
}
