package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func testDevice(t *testing.T, dir string, usage x509.ExtKeyUsage) connectRequest {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leaf := &x509.Certificate{SerialNumber: big.NewInt(75), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{usage}}
	if usage == x509.ExtKeyUsageServerAuth {
		leaf.IPAddresses = []net.IP{net.ParseIP("127.0.0.1")}
	}
	der, err := x509.CreateCertificate(rand.Reader, leaf, leaf, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	secret, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	req := connectRequest{DeviceCert: filepath.Join(dir, "cert.pem"), DeviceKey: filepath.Join(dir, "key.pem"), DeviceFingerprint: deviceFingerprint(cert)}
	for path, block := range map[string]*pem.Block{req.DeviceCert: {Type: "CERTIFICATE", Bytes: der}, req.DeviceKey: {Type: "PRIVATE KEY", Bytes: secret}} {
		if err = os.WriteFile(path, pem.EncodeToMemory(block), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return req
}

func TestManagementDevice(t *testing.T) {
	q := testDevice(t, t.TempDir(), x509.ExtKeyUsageClientAuth)
	cert, err := os.ReadFile(q.DeviceCert)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(cert) {
		t.Fatal("test fixture invalid")
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS.Version != tls.VersionTLS13 || len(r.TLS.VerifiedChains) != 1 || deviceFingerprint(r.TLS.PeerCertificates[0]) != q.DeviceFingerprint {
			http.Error(w, "device required", 403)
			return
		}
		_, _ = io.WriteString(w, "ok")
	}))
	serverFiles := testDevice(t, t.TempDir(), x509.ExtKeyUsageServerAuth)
	peer, err := tls.LoadX509KeyPair(serverFiles.DeviceCert, serverFiles.DeviceKey)
	if err != nil {
		t.Fatal(err)
	}
	server.TLS = &tls.Config{Certificates: []tls.Certificate{peer}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: roots, MinVersion: tls.VersionTLS13}
	server.StartTLS()
	defer server.Close()
	q.PrivateIssuer = true
	q.TLSCertificate = server.Certificate().Raw
	cfg, err := channelTLS(q)
	if err != nil {
		t.Fatal(err)
	}
	client := http.Client{Transport: &http.Transport{TLSClientConfig: cfg}, Timeout: 5 * time.Second}
	defer client.CloseIdleConnections()
	res, err := client.Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatal("independent device identity did not reach server")
	}
	for _, edit := range []func(*connectRequest){
		func(r *connectRequest) { r.DeviceFingerprint = strings.Repeat("0", 64) },
		func(r *connectRequest) { r.DeviceKey = "" },
		func(r *connectRequest) { r.DeviceCert = r.DeviceKey },
		func(r *connectRequest) {
			r.DeviceKey = testDevice(t, t.TempDir(), x509.ExtKeyUsageClientAuth).DeviceKey
		},
		func(r *connectRequest) {
			other := testDevice(t, t.TempDir(), x509.ExtKeyUsageServerAuth)
			r.DeviceCert = other.DeviceCert
			r.DeviceKey = other.DeviceKey
			r.DeviceFingerprint = other.DeviceFingerprint
		},
	} {
		changed := q
		edit(&changed)
		if _, err := channelTLS(changed); err == nil {
			t.Fatal("invalid management device accepted")
		}
	}
	if runtime.GOOS != "windows" {
		link := filepath.Join(t.TempDir(), "link")
		if err = os.Symlink(q.DeviceKey, link); err != nil {
			t.Fatal(err)
		}
		other := q
		other.DeviceKey = link
		if _, err := channelTLS(other); err == nil {
			t.Fatal("accepted symlink")
		}
		if err = os.Chmod(q.DeviceKey, 0644); err != nil {
			t.Fatal(err)
		}
		if _, err := channelTLS(q); err == nil {
			t.Fatal("accepted readable device key")
		}
	}
}
