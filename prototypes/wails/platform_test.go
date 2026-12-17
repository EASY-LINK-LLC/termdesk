package main

import (
	"bytes"
	"context"
	"github.com/dop251/goja"
	"io"
	"net/http"
	"strings"
	"testing"
)

type mockHTTP func(*http.Request) (*http.Response, error)

func (f mockHTTP) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestPlatformSignedRead(t *testing.T) {
	called := false
	client := &http.Client{Transport: mockHTTP(func(r *http.Request) (*http.Response, error) {
		called = true
		if r.URL.Host != "openapi-la.vmrack.net" || r.URL.Path != "/v1/cloud/user/info" || r.Method != "GET" || !strings.HasPrefix(r.Header.Get("Authorization"), "VM4-HMAC-SHA256 ") {
			t.Error("unexpected signed request")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"code":"12156200","data":{"email":"fixture@example.invalid","balance":"200"}}`))}, nil
	})}
	data, err := evaluate("platform", object{"command": "user-info", "args": []any{"", object{"accessKey": "fixture", "secretKey": "fixture-only", "region": "la"}}, "record": "null"}, func(vm *goja.Runtime) error {
		return platformVM(vm, context.Background(), func(string, string) bool { return false }, client)
	})
	if err != nil || !called || !bytes.Contains(data, []byte("fixture@example.invalid")) {
		t.Fatalf("platform read failed, request made %v, err %v", called, err)
	}
}

func TestPortalIsolation(t *testing.T) {
	for _, address := range []string{"http://api.vmrack.net/v1/test", "https://api.vmrack.net.invalid/v1/test", "https://user@api.vmrack.net/v1/test", "https://api.vmrack.net/v1/../test"} {
		if _, err := portalRequest(address, "GET", ""); err == nil {
			t.Fatal("invalid origin")
		}
	}
	if _, err := portalRequest("https://api.vmrack.net/v1/compute/instance/info", "POST", "{}"); err == nil {
		t.Fatal("unexpected write")
	}
	if _, err := portalRequest("https://api.vmrack.net/v1/compute/instance/info?instance_id=1", "GET", ""); err != nil {
		t.Fatal(err)
	}
}
