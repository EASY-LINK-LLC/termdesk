package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"
)

func TestChannelTransport(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	key, err := noise.DH25519.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	const instance = "0123456789abcdef0123456789abcdef"
	public := make([]byte, 32)
	rand.Read(public)
	const request = `{"path":"/me","method":"GET"}`
	payload := bytes.Repeat([]byte("data"), 20000)
	login := make(chan []byte, 1)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer c.CloseNow()
		hs, err := noise.NewHandshakeState(noise.Config{Pattern: noise.HandshakeNK, CipherSuite: noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashSHA256), StaticKeypair: key, Prologue: []byte("OpsDesk/desktop/v1/" + instance)})
		if err != nil {
			t.Error(err)
			return
		}
		_, msg, err := c.Read(ctx)
		if err != nil {
			t.Error(err)
			return
		}
		got, _, _, err := hs.ReadMessage(nil, msg)
		if err != nil || !bytes.Equal(got, public) {
			t.Error("public key binding")
			return
		}
		reply, rx, tx, err := hs.WriteMessage(nil, make([]byte, 32))
		if err != nil || c.Write(ctx, websocket.MessageBinary, reply) != nil {
			t.Error("handshake")
			return
		}
		login <- hs.ChannelBinding()
		_, msg, err = c.Read(ctx)
		if err != nil {
			t.Error(err)
			return
		}
		plain, err := rx.Decrypt(nil, nil, msg)
		if err != nil || string(plain) != request {
			t.Error("rpc")
			return
		}
		for i, chunk := range [][]byte{payload[:60000], payload[60000:]} {
			b := binary.BigEndian.AppendUint16(nil, 200)
			b = append(b, byte(1-i))
			data, err := tx.Encrypt(nil, nil, append(b, chunk...))
			if err != nil || c.Write(ctx, websocket.MessageBinary, data) != nil {
				t.Error("reply")
				return
			}
		}
	}))
	signer, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &signer.PublicKey, signer)
	if err != nil {
		t.Fatal(err)
	}
	server.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: signer}}}
	server.StartTLS()
	defer server.Close()
	req := connectRequest{Endpoint: "wss" + server.URL[5:], Instance: instance, SSHKey: public, Public: key.Public, TLSCertificate: der, PrivateIssuer: true}
	cfg, err := channelTLS(req)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.VerifyConnection(tls.ConnectionState{PeerCertificates: []*x509.Certificate{{Raw: []byte("different")}}}) == nil {
		t.Fatal("accepted a different certificate")
	}
	wrongHost := cfg.Clone()
	wrongHost.ServerName = "wrong.invalid"
	if conn, err := tls.Dial("tcp", server.Listener.Addr().String(), wrongHost); err == nil {
		conn.Close()
		t.Fatal("accepted wrong host")
	}
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: cfg}}
	ch, binding, err := dial(ctx, req, client)
	if err != nil {
		t.Fatal(err)
	}
	defer ch.socket.CloseNow()
	if !bytes.Equal(binding, <-login) {
		t.Fatal("binding mismatch")
	}
	result, err := ch.exchange(ctx, []byte(request))
	if err != nil || result.Status != 200 || !bytes.Equal(result.Body, payload) {
		t.Fatal("chunked rpc", err)
	}
}
