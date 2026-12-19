package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"strings"
)

var (
	errLoginCancelled = errors.New("login cancelled")
	errLoginExpired   = errors.New("login expired")
)

// The only intermediate response is a key match. Do not ask the client
// to sign until SSH has confirmed that same key on this connection.
func exchangeLogin(ctx context.Context, nonce, payload string, ready <-chan struct{},
	read func([]byte) (int, error), write func(string) bool, progress io.Writer) ([]byte, string) {
	if ctx.Err() != nil {
		return nil, "rdp-login-ended"
	}
	if !write(payload) {
		write("cancel")
		return nil, "rdp-login-write"
	}
	failure := func(code string) ([]byte, string) {
		// Withdraw even on a local read failure. The Mac may already be
		// displaying the prompt and must not consume a late touch.
		write("cancel")
		switch ctx.Err() {
		case context.DeadlineExceeded:
			code = "rdp-login-timeout"
		case context.Canceled:
			code = "rdp-login-ended"
		}
		return nil, code
	}
	block := make([]byte, 4096)
	var line []byte
	matched := false
	for ctx.Err() == nil {
		n, err := read(block)
		if ctx.Err() != nil || err != nil || n <= 0 || n > len(block) {
			return failure("rdp-login-read")
		}
		line = append(line, block[:n]...)
		if len(line) > 3000 {
			return failure("rdp-login-invalid")
		}
		if len(line)%2 != 0 || !bytes.HasSuffix(line, []byte{10, 0}) {
			continue
		}
		result, err := decodeLoginResponse(nonce, line)
		switch err {
		case errLoginCancelled:
			return nil, "rdp-login-cancelled"
		case errLoginExpired:
			return nil, "rdp-login-timeout"
		case nil:
		default:
			return failure("rdp-login-invalid")
		}
		if !bytes.HasPrefix(result, []byte(`{"matchedIndex":`)) {
			return result, ""
		}
		if matched {
			return failure("rdp-login-invalid")
		}
		matched = true
		if _, err := progress.Write(append(result, '\n')); err != nil {
			return failure("rdp-login-ended")
		}
		select {
		case <-ctx.Done():
			return failure("rdp-login-ended")
		case <-ready:
			if ctx.Err() != nil || !write("ready") {
				return failure("rdp-login-write")
			}
		}
		line = nil
	}
	return failure("rdp-login-ended")
}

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
	if !ok {
		return nil, invalid
	}
	switch value {
	case "cancel":
		return nil, errLoginCancelled
	case "timeout":
		return nil, errLoginExpired
	}
	if match, ok := strings.CutPrefix(value, "match:"); ok {
		n, err := strconv.Atoi(match)
		if err != nil || n < 0 || n >= 128 || strconv.Itoa(n) != match {
			return nil, invalid
		}
		return json.Marshal(map[string]int{"matchedIndex": n})
	}
	kind := "signature"
	if card, ok := strings.CutPrefix(value, "card:"); ok {
		kind = "cardId"
		value = card
	} else if touch, ok := strings.CutPrefix(value, "touch:"); ok {
		kind = "touchSignature"
		value = touch
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || len(raw) == 0 || len(raw) > 1024 {
		return nil, invalid
	}
	if kind == "signature" && (len(raw) < 6 || len(raw) > 90 || raw[len(raw)-5]&5 != 5) {
		return nil, invalid
	}
	if kind == "touchSignature" && (len(raw) < 6 || len(raw) > 90 || raw[len(raw)-5]&5 != 1) {
		return nil, invalid
	}
	return json.Marshal(map[string]any{"result": map[string]string{kind: value}})
}
