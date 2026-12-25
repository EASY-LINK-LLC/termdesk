package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

// The desktop passes only paths selected in native dialogs over a private pipe.
// No certificate key bytes are copied to the renderer, Electron or command line.
func deviceFile(path string, secret bool) ([]byte, error) {
	const limit = 64 << 10
	if !filepath.IsAbs(path) || !localDevicePath(path) {
		return nil, invalid
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > limit {
		return nil, invalid
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, invalid
	}
	defer f.Close()
	now, err := f.Stat()
	if err != nil || !os.SameFile(info, now) || now.Mode() != info.Mode() || secret && !privateDeviceFile(f, now) {
		return nil, invalid
	}
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || len(b) > limit {
		clear(b)
		return nil, invalid
	}
	return b, nil
}

func deviceFingerprint(leaf *x509.Certificate) string {
	hash := sha256.Sum256(leaf.Raw)
	return hex.EncodeToString(hash[:])
}

func devicePair(q connectRequest) (tls.Certificate, string, error) {
	var empty tls.Certificate
	cert, err := deviceFile(q.DeviceCert, false)
	if err != nil || q.DeviceCert == q.DeviceKey {
		return empty, "", invalid
	}
	key, err := deviceFile(q.DeviceKey, true)
	if err != nil {
		return empty, "", invalid
	}
	defer clear(key)
	pair, err := tls.X509KeyPair(cert, key)
	if err != nil || len(pair.Certificate) == 0 {
		return empty, "", invalid
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil || leaf.IsCA || len(leaf.ExtKeyUsage) != 1 || leaf.ExtKeyUsage[0] != x509.ExtKeyUsageClientAuth ||
		len(leaf.UnknownExtKeyUsage) != 0 || leaf.KeyUsage&x509.KeyUsageDigitalSignature == 0 ||
		time.Now().Before(leaf.NotBefore) || !time.Now().Before(leaf.NotAfter) {
		return empty, "", invalid
	}
	return pair, deviceFingerprint(leaf), nil
}

var discoveryPath = regexp.MustCompile(`^/[0-9a-f]{32}/api/v1/desktop/info$`)

func discover() error {
	var q connectRequest
	in := json.NewDecoder(io.LimitReader(os.Stdin, 65536))
	in.DisallowUnknownFields()
	if in.Decode(&q) != nil {
		return invalid
	}
	u, err := url.Parse(q.Endpoint)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
		!discoveryPath.MatchString(u.EscapedPath()) {
		return invalid
	}
	_, fingerprint, err := devicePair(q)
	if err != nil {
		return invalid
	}
	q.DeviceFingerprint = fingerprint
	cfg, err := channelTLS(q)
	if err != nil {
		return invalid
	}
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: cfg, DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return invalid }}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
	if err != nil {
		return invalid
	}
	res, err := client.Do(req)
	if err != nil {
		return invalid
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 16385))
	if err != nil || res.StatusCode != 200 || len(body) > 16384 || !json.Valid(body) {
		return invalid
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{"info": json.RawMessage(body), "fingerprint": fingerprint})
}
