package main

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
	"unicode/utf16"
)

func TestCancelPublicKeys(t *testing.T) {
	nonce := strings.Repeat("a", 32)
	for _, id := range []string{nonce, strings.Repeat("b", 32)} {
		var raw bytes.Buffer
		if err := binary.Write(&raw, binary.LittleEndian, utf16.Encode([]rune(id+":cancel\n"))); err != nil {
			t.Fatal(err)
		}
		_, err := readPublicKeys(nonce, raw.Read)
		if err == nil || (err == errPublicReadCancelled) != (id == nonce) {
			t.Fatal("unexpected cancellation result")
		}
	}
}

func TestReadPublicKeys(t *testing.T) {
	nonce := strings.Repeat("a", 32)
	key := "sk-ssh-ed25519@openssh.com " + strings.Repeat("A", 120)
	packet := nonce + `:["` + key + `"]` + "\n"
	for _, tc := range []struct {
		wire   string
		accept bool
	}{
		{packet, true}, {packet[1:], false}, {strings.TrimSuffix(packet, "\n"), false},
		{nonce + `:[{"handle":"no"}]` + "\n", false}, {nonce + `:["not-a-public-key"]` + "\n", false},
		{nonce + `:["sk-ssh-ed25519@openssh.com a"]` + "\n" + packet, false},
		{nonce + `:["sk-ssh-ed25519@openssh.com 界"]` + "\n", false},
		{strings.Repeat("A", 30002) + "\n", false},
	} {
		var raw bytes.Buffer
		if err := binary.Write(&raw, binary.LittleEndian, utf16.Encode([]rune(tc.wire))); err != nil {
			t.Fatal(err)
		}
		keys, err := readPublicKeys(nonce, func(dst []byte) (int, error) { return raw.Read(dst[:27]) })
		if tc.accept != (err == nil) || tc.accept && (len(keys) != 1 || keys[0] != key) {
			t.Fatal("unexpected public-key frame result")
		}
	}
}

func TestPublicKeyIdentity(t *testing.T) {
	nonce := strings.Repeat("a", 32)
	entry := `{"publicKey":"sk-ssh-ed25519@openssh.com AAAA","name":"\u4e3b","username":"devops","credentialIdHash":"` + nonce + nonce + `"}`
	for _, extra := range []string{"", `,"handle":"no"`, `,"deviceSerial":10`} {
		var raw bytes.Buffer
		payload := nonce + ":[" + strings.TrimSuffix(entry, "}") + extra + "}]\n"
		if err := binary.Write(&raw, binary.LittleEndian, utf16.Encode([]rune(payload))); err != nil {
			t.Fatal(err)
		}
		keys, err := readPublicKeys(nonce, raw.Read)
		if extra != "" {
			if err == nil {
				t.Fatal("unexpected metadata accepted")
			}
			continue
		}
		if err != nil || len(keys) != 1 || keys[0].(map[string]any)["name"] != "主" {
			t.Fatal("invalid display name")
		}
	}
}

func TestMode(t *testing.T) {
	for _, mode := range []string{"client", "card", "busy"} {
		if got, err := parseMode("n", frame("n:"+mode)); err != nil || got != mode {
			t.Fatal("unexpected mode")
		}
	}
	for _, value := range []string{"other:client", "n:off", "n:", "n:card:client"} {
		if _, err := parseMode("n", frame(value)); err == nil {
			t.Fatal("accepted invalid state")
		}
	}
}
