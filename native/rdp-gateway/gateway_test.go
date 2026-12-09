package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"io"
	"net"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func signer(t *testing.T) ssh.Signer {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	s, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return s
}
func TestKeyAccess(t *testing.T) {
	echo, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		c, err := echo.Accept()
		if err == nil {
			defer c.Close()
			io.Copy(c, c)
		}
	}()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	serverKey, primary, backup := signer(t), signer(t), signer(t)
	closed := false
	g, err := newGateway(configuration{listener.Addr().(*net.TCPAddr).Port, echo.Addr().(*net.TCPAddr).Port, []string{string(ssh.MarshalAuthorizedKey(primary.PublicKey())), string(ssh.MarshalAuthorizedKey(backup.PublicKey()))}, 0}, serverKey, func(restrict bool) (bool, error) {
		if restrict {
			closed = true
		}
		return closed, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := listener.Accept()
			if err != nil {
				return
			}
			go g.serve(c)
		}
	}()
	dial := func(method ssh.AuthMethod) (*ssh.Client, error) {
		return ssh.Dial("tcp", listener.Addr().String(), &ssh.ClientConfig{User: "termdesk", Auth: []ssh.AuthMethod{method}, HostKeyCallback: ssh.FixedHostKey(serverKey.PublicKey()), Timeout: 3 * time.Second})
	}
	for _, auth := range []ssh.AuthMethod{ssh.Password("example"), ssh.PublicKeys(signer(t))} {
		if c, err := dial(auth); err == nil {
			c.Close()
			t.Fatal("accepted unauthorised credentials")
		}
	}
	for _, key := range []ssh.Signer{primary, backup} {
		c, err := dial(ssh.PublicKeys(key))
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		premature, err := c.NewSession()
		if err != nil {
			t.Fatal(err)
		}
		if err := premature.RequestSubsystem("termdesk-close-password"); err == nil {
			t.Fatal("restriction without desktop channel")
		}
		premature.Close()
		if key == primary {
			continue
		}
		s, err := c.NewSession()
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		in, _ := s.StdinPipe()
		out, _ := s.StdoutPipe()
		if err = s.RequestSubsystem("termdesk-rdp"); err != nil {
			t.Fatal(err)
		}
		in.Write([]byte("ping"))
		buf := make([]byte, 4)
		if _, err = io.ReadFull(out, buf); err != nil || string(buf) != "ping" {
			t.Fatal("RDP stream failed", err)
		}
		action, err := c.NewSession()
		if err != nil {
			t.Fatal(err)
		}
		defer action.Close()
		reply, _ := action.StdoutPipe()
		if err = action.RequestSubsystem("termdesk-close-password"); err != nil {
			t.Fatal(err)
		}
		result, err := io.ReadAll(reply)
		if err != nil || string(result) != "{\"closed\":true}\n" {
			t.Fatalf("unexpected policy confirmation %s %v", result, err)
		}
	}
}

func TestConfigureKeepsAccessUntilNewPortConfirmed(t *testing.T) {
	primary, backup := signer(t), signer(t)
	primaryLine := string(ssh.MarshalAuthorizedKey(primary.PublicKey()))
	backupLine := string(ssh.MarshalAuthorizedKey(backup.PublicKey()))
	g, err := newGateway(configuration{Port: 22289, RDP: 3389, Keys: []string{primaryLine}}, signer(t), nil)
	if err != nil {
		t.Fatal(err)
	}
	g.apply = func(configuration) error { return io.ErrClosedPipe }
	change := settings{Port: 23289, Keys: []string{backupLine}}
	if err = g.configure(22289, change, false); err == nil || g.config.Port != 22289 || len(g.allowed) != 1 {
		t.Fatal("failed save mutated live config")
	}
	g.apply = func(configuration) error { return nil }
	if err = g.configure(22289, change, false); err != nil {
		t.Fatal(err)
	}
	if g.config.PreviousPort != 22289 || g.config.Port != 23289 || !g.allowed[string(primary.PublicKey().Marshal())] || !g.allowed[string(backup.PublicKey().Marshal())] {
		t.Fatal("old access was lost")
	}
	if err = g.configure(22289, settings{}, true); err == nil || g.config.PreviousPort != 22289 {
		t.Fatal("fallback port retired prematurely")
	}
	if err = g.configure(23289, settings{}, true); err != nil || g.config.PreviousPort != 0 {
		t.Fatal("could not finalize new port", err)
	}
	if err = g.configure(23289, change, false); err != nil || len(g.config.Keys) != 2 {
		t.Fatal("duplicate keys after retry", err)
	}
}
