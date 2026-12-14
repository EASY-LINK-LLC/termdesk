package main

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"termdesk.local/security/securitykey"
)

type fakeReader struct {
	key     *ecdh.PrivateKey
	serial  uint32
	touches int
	wait    bool
}

// Simulate a device waiting for physical touch in the Electron switch test.
type waitingKey struct{ *ecdh.PrivateKey }

func (k waitingKey) ECDH(peer *ecdh.PublicKey) ([]byte, error) {
	time.Sleep(15 * time.Second)
	return k.PrivateKey.ECDH(peer)
}

func (r *fakeReader) Identify() (securitykey.Identity, error) {
	return securitykey.Identity{Serial: r.serial, Public: r.key.PublicKey()}, nil
}
func (r *fakeReader) WithKey(use func(ecdh.KeyExchanger) error) error {
	r.touches++
	if r.wait {
		return use(waitingKey{r.key})
	}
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
	for i, key := range []*ecdh.PrivateKey{first, second} {
		reader.serial = keys[i].Serial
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
	devices := []securitykey.Device{}
	list := os.Getenv("TERMDESK_TEST_PIV_DEVICE")
	if list == "" {
		list = "1"
	}
	for _, value := range strings.Split(list, ",") {
		id, err := strconv.ParseUint(value, 10, 8)
		if err != nil || id == 0 {
			os.Exit(1)
		}
		scalar := make([]byte, 32)
		scalar[31] = byte(id)
		key, err := ecdh.P256().NewPrivateKey(scalar)
		if err != nil {
			os.Exit(1)
		}
		devices = append(devices, &fakeReader{key: key, serial: uint32(id), wait: os.Getenv("TERMDESK_TEST_PIV_WAIT") == value})
	}
	if serve(func() ([]securitykey.Device, error) { return devices, nil }, os.Stdin, os.Stdout) != nil {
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

func TestSingleRecipient(t *testing.T) {
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	other, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	reader := &fakeReader{key: key, serial: 1}
	one := []identity{{1, key.PublicKey().Bytes()}}
	both := append(one, identity{2, other.PublicKey().Bytes()})
	aad, secret := []byte("workspace"), bytes.Repeat([]byte{42}, 32)
	for _, keys := range [][]identity{one, both} {
		data, err := execute(request{Action: "seal", Keys: keys, AAD: aad, Data: secret}, reader, nil)
		if err != nil {
			t.Fatal(err)
		}
		ciphertext := data.([]byte)
		if !bytes.HasPrefix(ciphertext, []byte(map[int]string{1: "v4:", 2: "v3:"}[len(keys)])) {
			t.Fatal("unexpected format")
		}
		check := request{Action: "open", Keys: keys, AAD: aad, Data: ciphertext}
		opened, err := execute(check, reader, nil)
		if err != nil || !bytes.Equal(opened.([]byte), secret) {
			t.Fatal("roundtrip", err)
		}
		if len(keys) == 1 {
			reader.key = other
			if _, err := execute(check, reader, func() { t.Fatal("unexpected touch") }); err == nil {
				t.Fatal("wrong key accepted")
			}
			reader.key = key
			check.Keys = both
		} else {
			check.Keys = one
		}
		if _, err := execute(check, reader, nil); err == nil {
			t.Fatal("recipient mismatch accepted")
		}
		check.Keys = keys
		check.Data = ciphertext[:len(ciphertext)-1]
		if _, err := execute(check, reader, nil); err == nil {
			t.Fatal("truncated envelope accepted")
		}
	}
}

func TestMultiDeviceSelection(t *testing.T) {
	makeDevice := func(serial uint32) *fakeReader {
		key, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		return &fakeReader{key: key, serial: serial}
	}
	a, b, c := makeDevice(1), makeDevice(2), makeDevice(3)
	devices := []securitykey.Device{b, c, a}
	scan := func() ([]securitykey.Device, error) { return devices, nil }
	noTouch := func() { t.Fatal("unexpected touch") }
	list, err := dispatch(request{Action: "list"}, scan, noTouch)
	if err != nil {
		t.Fatal(err)
	}
	entries := list.([]identity)
	if len(entries) != 3 || a.touches+b.touches+c.touches != 0 {
		t.Fatal("enumeration requested a touch")
	}
	keys := []identity{entries[2], entries[0]}
	plain := []byte("test")
	value, err := dispatch(request{Action: "seal", Keys: keys, Data: plain}, nil, noTouch)
	if err != nil {
		t.Fatal(err)
	}
	req := request{Action: "open", Keys: keys, Data: value.([]byte), Target: &keys[1]}
	devices = []securitykey.Device{a, b, c}
	got, err := dispatch(req, scan, func() {})
	if err != nil || !bytes.Equal(got.([]byte), plain) || a.touches != 0 || b.touches != 1 || c.touches != 0 {
		t.Fatal("wrong device", err)
	}
	for _, target := range []*identity{nil, &entries[1], {Serial: a.serial, Public: keys[1].Public}} {
		req.Target = target
		if _, err := dispatch(req, scan, noTouch); err == nil {
			t.Fatal("unexpected device accepted")
		}
	}
	req.Target = &keys[1]
	devices = []securitykey.Device{a, c}
	if _, err := dispatch(req, scan, noTouch); err == nil {
		t.Fatal("fallback after unplug")
	}
	c.serial = b.serial
	if _, err := dispatch(req, scan, noTouch); err == nil {
		t.Fatal("serial alone accepted")
	}
	c.serial = 9
	c.key = b.key
	if _, err := dispatch(req, scan, noTouch); err == nil {
		t.Fatal("key alone accepted")
	}
	req.Target = &identity{Serial: c.serial, Public: keys[1].Public}
	if _, err := dispatch(req, scan, noTouch); err == nil {
		t.Fatal("mismatched enrollment accepted")
	}
	if a.touches+c.touches != 0 || b.touches != 1 {
		t.Fatal("unselected private key accessed")
	}
}

func TestEnrollmentLimitAndLegacyRecipients(t *testing.T) {
	var keys []identity
	var devices []*fakeReader
	for i := range 101 {
		key, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		keys = append(keys, identity{uint32(i + 1), key.PublicKey().Bytes()})
		devices = append(devices, &fakeReader{key: key, serial: uint32(i + 1)})
	}
	secret := bytes.Repeat([]byte{17}, 32)
	noTouch := func() { t.Fatal("unexpected touch") }
	if _, err := execute(request{Action: "seal", Keys: keys[:11], Data: secret}, nil, nil); err == nil {
		t.Fatal("accepted more than nine backups")
	}
	if _, err := execute(request{Action: "seal", Keys: keys[:12], PreviousCount: 11, Data: secret}, nil, nil); err == nil {
		t.Fatal("expanded a legacy workspace")
	}
	for _, count := range []int{3, 9, 10, 99, 100} {
		req := request{Action: "seal", Keys: keys[:count], Data: secret, AAD: []byte("workspace")}
		if count > 9 {
			req.PreviousCount = 100
		}
		value, err := execute(req, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Data = value.([]byte)
		if !bytes.HasPrefix(req.Data, append([]byte("v5:"), byte(count))) {
			t.Fatal("wrong recipient count")
		}
		req.Action = "open"
		for i, device := range devices[:count] {
			got, err := execute(req, device, nil)
			if err != nil || !bytes.Equal(got.([]byte), secret) {
				t.Fatal("recipient", i, err)
			}
		}
		if _, err := execute(req, devices[count], noTouch); err == nil {
			t.Fatal("unregistered device accepted")
		}
		req.Data[3]--
		if _, err := execute(req, devices[0], noTouch); err == nil {
			t.Fatal("wrong recipient count accepted")
		}
	}
	if _, err := execute(request{Action: "pair-new", Keys: keys[:100]}, devices[99], noTouch); err == nil {
		t.Fatal("last key enrolled twice")
	}
	if _, err := execute(request{Action: "pair-new", Keys: keys[:100]}, devices[100], func() {}); err != nil {
		t.Fatal("replacement at capacity", err)
	}
	for _, bad := range [][]identity{keys, append(keys[:99:99], identity{98, keys[99].Public}), append(keys[:99:99], identity{100, keys[97].Public})} {
		if _, err := execute(request{Action: "seal", Keys: bad, Data: secret, PreviousCount: 100}, nil, nil); err == nil {
			t.Fatal("invalid roster accepted")
		}
	}
}

type mismatchedKey struct {
	*ecdh.PrivateKey
	advertised *ecdh.PublicKey
}

func (k mismatchedKey) PublicKey() *ecdh.PublicKey { return k.advertised }

func TestRegistrationAgreement(t *testing.T) {
	a, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	b, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	if err := securitykey.ConfirmTouch(mismatchedKey{a, b.PublicKey()}); err == nil {
		t.Fatal("accepted an inconsistent agreement")
	}
	if err := securitykey.ConfirmTouch(a); err != nil {
		t.Fatal(err)
	}
}
