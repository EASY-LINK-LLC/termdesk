package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestLoginNetworkDiagnostics(t *testing.T) {
	for _, tc := range []struct {
		platform string
		err      error
		want     loginResult
	}{
		{"darwin", syscall.ECONNREFUSED, loginRefused},
		{"darwin", syscall.EHOSTUNREACH, loginUnreachable},
		{"darwin", syscall.ECONNRESET, loginDisconnected},
		{"windows", syscall.Errno(10061), loginRefused},
		{"windows", syscall.Errno(1225), loginRefused},
		{"windows", syscall.Errno(10060), loginDialTimeout},
		{"windows", syscall.Errno(10054), loginDisconnected},
		{"windows", syscall.Errno(10065), loginUnreachable},
		{"windows", syscall.Errno(1231), loginUnreachable},
		{"windows", &net.DNSError{IsNotFound: true}, loginDNS},
		{"darwin", context.DeadlineExceeded, loginDialTimeout},
		{"windows", context.Canceled, loginCancelled},
	} {
		err := &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", tc.err)}
		if got := networkResult(err, tc.platform); got != tc.want {
			t.Errorf("%s expected %s, got %s", tc.platform, tc.want, got)
		}
	}
	for host, want := range map[string]string{"::1": "[::1]:56433", "[::1]": "[::1]:56433", "127.0.0.1": "127.0.0.1:56433", "fixture.invalid": "fixture.invalid:56433"} {
		if got := sshAddress(host, 56433); got != want {
			t.Errorf("address %q", got)
		}
	}
}

func TestLoginStages(t *testing.T) {
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	expired, stop := context.WithTimeout(context.Background(), 0)
	defer stop()
	p := &loginProgress{}
	if p.result(context.Background(), nil, nil, &deviceLogin{}, true) != loginNotVerified {
		t.Fatal("unexpected success without auth")
	}
	if deviceResult(fidoFailure("FIDO2 PIN 已锁定")) != loginPINLocked || deviceResult(fidoFailure("untrusted")) != loginDevice {
		t.Fatal("device failure classification")
	}
	if p.result(expired, io.EOF, nil, &deviceLogin{}, true) != loginHandshakeTimeout {
		t.Fatal("handshake timeout")
	}
	if p.result(cancelled, nil, &publicCheck{accepted: true}, &deviceLogin{}, true) != loginCancelled {
		t.Fatal("late success")
	}
	if p.result(context.Background(), &ssh.AlgorithmNegotiationError{}, nil, &deviceLogin{}, true) != loginNegotiation {
		t.Fatal("negotiation")
	}
	method, err := p.observe(&ssh.ClientAuthContext{AllowedMethods: []string{"publickey"}})
	if method != nil || err != nil {
		t.Fatal("unexpected auth override")
	}
	if p.result(expired, io.EOF, nil, &deviceLogin{}, true) != loginTimeout {
		t.Fatal("auth timeout")
	}
	for _, tc := range []struct {
		device deviceLogin
		reason error
		want   string
	}{
		{deviceLogin{failure: fidoFailure("FIDO2 PIN 错误")}, invalid, "FIDO2 PIN 错误"},
		{deviceLogin{signer: &securitySigner{}}, invalid, "SSH 服务未确认 YubiKey 公钥"},
		{deviceLogin{signed: true}, invalid, "YubiKey 已签名"},
		{deviceLogin{signed: true}, io.EOF, "SSH 连接已中断"},
		{deviceLogin{}, errors.New("untrusted message"), "认证失败"},
	} {
		if got := p.connectionMessage(context.Background(), tc.reason, &tc.device, true); !strings.HasPrefix(got, tc.want) || strings.Contains(got, "untrusted") {
			t.Fatalf("unexpected stage, expected %q", tc.want)
		}
	}
	p.observe(&ssh.ClientAuthContext{PartialSuccessMethods: []string{"publickey"}})
	if p.result(context.Background(), invalid, nil, &deviceLogin{signed: true}, true) != loginAdditionalAuth {
		t.Fatal("additional auth")
	}
}

// In-memory peers only. No user credentials, TCP listener or remote commands.
func TestLoginInMemory(t *testing.T) {
	newSigner := func() ssh.Signer {
		_, key, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		signer, err := ssh.NewSignerFromKey(key)
		if err != nil {
			t.Fatal(err)
		}
		return signer
	}
	host, user := newSigner(), newSigner()
	for _, tc := range []struct {
		name string
		want loginResult
	}{
		{"bound", loginOK}, {"differentHost", loginHostChanged}, {"keyNotConfirmed", loginKeyUnconfirmed},
		{"passwordOnly", loginKeyUnavailable}, {"signed", loginOK}, {"deniedAfterSigning", loginAuthFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, b := net.Pipe()
			left, right := buffered(a), buffered(b)
			defer left.Close()
			defer right.Close()
			deadline := time.Now().Add(4 * time.Second)
			left.SetDeadline(deadline)
			right.SetDeadline(deadline)
			server := &ssh.ServerConfig{}
			if tc.name == "passwordOnly" {
				server.PasswordCallback = func(ssh.ConnMetadata, []byte) (*ssh.Permissions, error) { return nil, invalid }
			} else {
				server.PublicKeyCallback = func(_ ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
					if tc.name == "keyNotConfirmed" || !bytes.Equal(k.Marshal(), user.PublicKey().Marshal()) {
						return nil, invalid
					}
					return nil, nil
				}
				server.VerifiedPublicKeyCallback = func(_ ssh.ConnMetadata, _ ssh.PublicKey, _ *ssh.Permissions, _ string) (*ssh.Permissions, error) {
					if tc.name == "deniedAfterSigning" {
						return nil, invalid
					}
					if tc.name != "signed" {
						t.Error("unexpected signature")
					}
					return nil, nil
				}
			}
			server.AddHostKey(host)
			done := make(chan struct{})
			go func() {
				defer close(done)
				defer right.Close()
				conn, _, _, err := ssh.NewServerConn(right, server)
				if err == nil {
					// Keep the buffered transport alive until the client has
					// received the authentication result and closed its end.
					conn.Wait()
					conn.Close()
				}
			}()
			expected := host.PublicKey()
			if tc.name == "differentHost" {
				expected = user.PublicKey()
			}
			p := loginProgress{}
			cfg := p.config("fixture", expected)
			var check *publicCheck
			if tc.name == "signed" || tc.name == "deniedAfterSigning" {
				cfg.Auth = []ssh.AuthMethod{ssh.PublicKeys(user)}
			} else {
				check = &publicCheck{pub: user.PublicKey()}
				cfg.Auth = []ssh.AuthMethod{ssh.PublicKeys(check)}
			}
			c, _, _, err := ssh.NewClientConn(left, "fixture.invalid:56433", cfg)
			if c != nil {
				c.Close()
			}
			left.Close()
			<-done
			if got := p.result(context.Background(), err, check, &deviceLogin{}, true); got != tc.want {
				t.Errorf("expected %s got %s", tc.want, got)
			}
			if check != nil && c != nil {
				t.Error("unsigned verification returned a login")
			}
		})
	}
}
