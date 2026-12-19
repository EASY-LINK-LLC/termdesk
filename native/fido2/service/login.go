package main

import (
	"encoding/base64"
	"encoding/json"
	"strings"
)

func decodeLoginResponse(nonce string, line []byte) ([]byte, error) {
	if len(line) < 2 || len(line) > 3000 || len(line)%2 != 0 || line[len(line)-2] != 10 || line[len(line)-1] != 0 {
		return nil, invalid
	}
	b := make([]byte, len(line)/2-1)
	for i := range b {
		if line[2*i+1] != 0 || line[2*i] < 32 || line[2*i] > 126 {
			return nil, invalid
		}
		b[i] = line[2*i]
	}
	value, ok := strings.CutPrefix(string(b), nonce+":")
	if !ok || value == "cancel" {
		return nil, invalid
	}
	kind := "signature"
	if card, ok := strings.CutPrefix(value, "card:"); ok {
		kind = "cardId"
		value = card
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || len(raw) == 0 || len(raw) > 1024 {
		return nil, invalid
	}
	if kind == "signature" && (len(raw) < 6 || len(raw) > 90 || raw[len(raw)-5]&5 != 5) {
		return nil, invalid
	}
	return json.Marshal(map[string]any{"result": map[string]string{kind: value}})
}
