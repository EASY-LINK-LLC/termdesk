package main

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"os"
	"path/filepath"
	"testing"

	"termdesk.local/security/securitykey"
)

type fakeReader struct {
	key     *ecdh.PrivateKey
	serial  uint32
	touches int
}

func (r *fakeReader) Identify() (securitykey.Identity, error) {
	return securitykey.Identity{Serial: r.serial, Public: r.key.PublicKey()}, nil
}
func (r *fakeReader) WithKey(use func(ecdh.KeyExchanger) error) error {
	r.touches++
	return use(r.key)
}
func TestPairTouchAndDualEnvelope(t *testing.T) {
	first, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	second, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	reader := &fakeReader{key: first, serial: 1}
	ready := false
	result, err := execute(request{Action: "pair"}, reader, func() {
		if reader.touches != 1 {
			t.Fatal("touch prompt must follow opening the verified device")
		}
		ready = true
	})
	if err != nil || !ready || result.(identity).Serial != 1 || reader.touches != 1 {
		t.Fatal("pair did not exercise the hardware path", err)
	}
	keys := []identity{{1, first.PublicKey().Bytes()}, {2, second.PublicKey().Bytes()}}
	aad, plaintext := []byte("public workspace identity"), []byte("public recovery fixture")
	result, err = execute(request{Action: "seal", Keys: keys, AAD: aad, Data: plaintext}, reader, nil)
	if err != nil || reader.touches != 1 {
		t.Fatal("cannot seal using public keys", err)
	}
	ciphertext := result.([]byte)
	if bytes.Contains(ciphertext, plaintext) {
		t.Fatal("plaintext in recovery envelope")
	}
	for _, key := range []*ecdh.PrivateKey{first, second} {
		reader.key = key
		ready = false
		if _, err := execute(request{Action: "touch", Keys: keys}, reader, func() { ready = true }); err != nil || !ready {
			t.Fatal(err)
		}
		ready = false
		opened, err := execute(request{Action: "open", Keys: keys, AAD: aad, Data: ciphertext}, reader, func() { ready = true })
		if err != nil || !ready || !bytes.Equal(opened.([]byte), plaintext) {
			t.Fatal("paired key failed", err)
		}
	}
	if _, err := execute(request{Action: "open", Keys: keys, AAD: []byte("other workspace"), Data: ciphertext}, reader, nil); err == nil {
		t.Fatal("wrong AAD accepted")
	}
	unpaired, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	reader.key = unpaired
	if _, err := execute(request{Action: "touch", Keys: keys}, reader, func() { t.Fatal("prompt for unpaired key") }); err == nil {
		t.Fatal("unpaired authorization passed")
	}
	if _, err := execute(request{Action: "open", Keys: keys, AAD: aad, Data: ciphertext}, reader, nil); err == nil {
		t.Fatal("unpaired access passed")
	}
}

// Only the explicitly renamed test executable uses the public software PIV fixture.
func TestMain(m *testing.M) {
	name := filepath.Base(os.Args[0])
	if name != "yubikey" && name != "yubikey.exe" {
		os.Exit(m.Run())
	}
	scalar := make([]byte, 32)
	scalar[31] = 1
	key, err := ecdh.P256().NewPrivateKey(scalar)
	if err != nil || serve(&fakeReader{key: key, serial: 1}, os.Stdin, os.Stdout) != nil {
		os.Exit(1)
	}
	os.Exit(0)
}

func TestReplaceHardware(t *testing.T) {
	var pair []identity
	var cards []*ecdh.PrivateKey
	for i := range 3 {
		key, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		pair = append(pair, identity{uint32(i + 1), key.PublicKey().Bytes()})
		cards = append(cards, key)
	}
	reader := &fakeReader{}
	connect := func(i int) { reader.key, reader.serial = cards[i], uint32(i+1) }
	ready := func() {}
	for i := range 3 {
		connect(i)
		_, err := execute(request{Action: "pair-new", Keys: pair[:2]}, reader, ready)
		if (err != nil) != (i < 2) {
			t.Fatal("replacement candidate", i, err)
		}
	}
	aad := []byte("public test workspace")
	material := bytes.Repeat([]byte("fixture"), 800)
	sealed, err := execute(request{Action: "seal", Keys: pair[:2], AAD: aad, Data: material}, reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	for slot, action := range []string{"replace-primary", "replace-backup"} {
		next := append([]identity(nil), pair[:2]...)
		next[slot] = pair[2]
		req := request{Action: action, Keys: next}
		for _, wrong := range []int{slot, 2} {
			connect(wrong)
			if _, err := execute(req, reader, func() { t.Fatal("prompt for wrong device") }); err == nil {
				t.Fatal("wrong key authorized")
			}
		}
		connect(1 - slot)
		if _, err := execute(req, reader, ready); err != nil {
			t.Fatal("empty library", err)
		}
		req.Data, req.AAD = sealed.([]byte), []byte("incorrect workspace")
		if _, err := execute(req, reader, ready); err == nil {
			t.Fatal("ignored workspace identity")
		}
		req.AAD = aad
		rotated, err := execute(req, reader, ready)
		if err != nil {
			t.Fatal(err)
		}
		for i := range 3 {
			connect(i)
			check := request{Action: "open", Keys: next, AAD: aad, Data: rotated.([]byte)}
			if i == slot {
				check.Keys = pair[:2]
			} // Even with the old pair metadata.
			got, err := execute(check, reader, nil)
			if i == slot {
				if err == nil {
					t.Fatal("retired key recovered material")
				}
			} else if err != nil || !bytes.Equal(got.([]byte), material) {
				t.Fatal("workspace recovery", i, err)
			}
		}
	}
}
