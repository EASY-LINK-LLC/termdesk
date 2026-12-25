package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
)

var errPublicReadCancelled = errors.New("public key read cancelled")

// Static channel messages are newline-terminated ASCII encoded as UTF-16LE.
// Never pipe arbitrary RDP data to stdout or the local service protocol.
func readPublicKeys(nonce string, read func([]byte) (int, error)) ([]any, error) {
	var line []byte
	chunk := make([]byte, 4096)
	for len(line) <= 60000 {
		n, err := read(chunk)
		if err != nil || n <= 0 || n > len(chunk) {
			return nil, invalid
		}
		line = append(line, chunk[:n]...)
		if len(line)%2 != 0 || !bytes.HasSuffix(line, []byte{10, 0}) {
			continue
		}
		if len(line) > 60002 {
			return nil, invalid
		}
		text := make([]byte, len(line)/2-1)
		for i := range text {
			if line[2*i+1] != 0 || line[2*i] < 32 || line[2*i] > 126 {
				return nil, invalid
			}
			text[i] = line[2*i]
		}
		prefix := nonce + ":"
		if !bytes.HasPrefix(text, []byte(prefix)) {
			return nil, invalid
		}
		if bytes.Equal(text[len(prefix):], []byte("cancel")) {
			return nil, errPublicReadCancelled
		}
		var keys []any
		if json.Unmarshal(text[len(prefix):], &keys) != nil || len(keys) == 0 || len(keys) > 128 {
			return nil, invalid
		}
		for _, value := range keys {
			key, _ := value.(string)
			if fields, ok := value.(map[string]any); ok {
				digest, _ := fields["credentialIdHash"].(string)
				if !onlyFields(fields, "publicKey", "name", "username", "credentialIdHash") || len(digest) != 64 {
					return nil, invalid
				}
				if _, err := hex.DecodeString(digest); err != nil {
					return nil, invalid
				}
				for _, field := range []string{"name", "username"} {
					if s, ok := fields[field].(string); !ok || len(s) > 256 {
						return nil, invalid
					}
				}
				key, _ = fields["publicKey"].(string)
			}
			if len(key) > 1024 || !(strings.HasPrefix(key, "sk-ecdsa-sha2-nistp256@openssh.com ") || strings.HasPrefix(key, "sk-ssh-ed25519@openssh.com ")) {
				return nil, invalid
			}
		}
		return keys, nil
	}
	return nil, invalid
}

func parseMode(nonce string, packet []byte) (string, error) {
	for _, mode := range []string{"card", "client", "busy"} {
		expected := nonce + ":" + mode + "\n"
		if len(packet) != len(expected)*2 {
			continue
		}
		match := true
		for i := range expected {
			if packet[2*i] != expected[i] || packet[2*i+1] != 0 {
				match = false
				break
			}
		}
		if match {
			return mode, nil
		}
	}
	return "", invalid
}
