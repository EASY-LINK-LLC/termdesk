package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"io"
	"net"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// Match the synthetic security-key fixture in tests/ssh-protocol.test.ts.
// No USB device, actual credential, PIN, or external SSH server is involved.
type labSigner struct {
	public ssh.PublicKey
	key    ed25519.PrivateKey
	flags  byte
}

const labRP = "ssh:integration-test"

func (s labSigner) PublicKey() ssh.PublicKey { return s.public }
func (s labSigner) Sign(_ io.Reader, data []byte) (*ssh.Signature, error) {
	rp := sha256.Sum256([]byte(labRP))
	challenge := sha256.Sum256(data)
	extra := []byte{s.flags, 0, 0, 0, 1}
	payload := bytes.Join([][]byte{rp[:], extra, challenge[:]}, nil)
	return &ssh.Signature{Format: ssh.KeyAlgoSKED25519, Blob: ed25519.Sign(s.key, payload), Rest: extra}, nil
}
func TestSecurityKeySSH(t *testing.T) {
	public, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	user, err := ssh.ParsePublicKey(ssh.Marshal(struct {
		Algorithm string
		Public    []byte
		RP        string
	}{ssh.KeyAlgoSKED25519, public, labRP}))
	if err != nil {
		t.Fatal(err)
	}
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	host, err := ssh.NewSignerFromKey(private)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name  string
		flags byte
		ok    bool
	}{{"touch", 1, true}, {"touch-and-uv", 5, true}, {"missing-touch", 0, false}} {
		t.Run(tc.name, func(t *testing.T) {
			a, b := net.Pipe()
			left, right := buffered(a), buffered(b)
			defer left.Close()
			defer right.Close()
			deadline := time.Now().Add(4 * time.Second)
			left.SetDeadline(deadline)
			right.SetDeadline(deadline)
			server := &ssh.ServerConfig{PublicKeyCallback: func(_ ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
				if !bytes.Equal(k.Marshal(), user.Marshal()) {
					return nil, errors.New("unexpected identity")
				}
				return nil, nil
			}}
			server.AddHostKey(host)
			go func() {
				defer right.Close()
				c, ch, req, err := ssh.NewServerConn(right, server)
				if err != nil {
					return
				}
				defer c.Close()
				go ssh.DiscardRequests(req)
				for channel := range ch {
					channel.Reject(ssh.UnknownChannelType, "auth only")
				}
			}()
			conn, _, _, err := ssh.NewClientConn(left, "lab.invalid:22", &ssh.ClientConfig{User: "lab", HostKeyCallback: ssh.FixedHostKey(host.PublicKey()), Auth: []ssh.AuthMethod{ssh.PublicKeys(labSigner{user, key, tc.flags})}})
			if conn != nil {
				conn.Close()
			}
			if (err == nil) != tc.ok {
				t.Fatalf("unexpected authentication outcome: %v", err)
			}
		})
	}
}
