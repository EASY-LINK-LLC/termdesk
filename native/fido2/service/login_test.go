package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"testing"
	"unicode/utf16"
)

func TestLoginResponse(t *testing.T) {
	frame := func(s string) []byte {
		var b bytes.Buffer
		_ = binary.Write(&b, binary.LittleEndian, utf16.Encode([]rune(s+"\n")))
		return b.Bytes()
	}
	sig := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{5}, 69))
	for _, v := range []struct {
		wire  string
		valid bool
	}{
		{"nonce:" + sig, true}, {"nonce:card:QQ==", true}, {"old:" + sig, false}, {"nonce:cancel", false},
		{"nonce:card:", false}, {"nonce:" + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 69)), false},
		{"nonce:" + sig + "\nnonce:" + sig, false},
	} {
		_, err := decodeLoginResponse("nonce", frame(v.wire))
		if (err == nil) != v.valid {
			t.Fatal("unexpected response classification")
		}
	}
}
