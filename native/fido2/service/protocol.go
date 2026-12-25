// The pipe has one operation per connection. Only the client shim sees the
// desktop's standard handles. The service has no command/path arguments on IPC.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"
)

const maxLine = 512 * 1024

var invalid = errors.New("invalid FIDO request")

func onlyFields(obj map[string]any, allowed ...string) bool {
	for name := range obj {
		if !slices.Contains(allowed, name) {
			return false
		}
	}
	return true
}

func text(obj map[string]any, k string, limit int) bool {
	s, ok := obj[k].(string)
	return ok && len(s) > 0 && len(s) <= limit
}

func credential(m map[string]any) bool {
	return text(m, "id", 64) && text(m, "handle", 1368) && text(m, "application", 256) &&
		strings.HasPrefix(m["application"].(string), "ssh:")
}

type requestState struct {
	action   string
	complete bool
	pending  uint32
}

func validInitialRequest(action string, m map[string]any) bool {
	switch action {
	case "detect", "read", "create":
		return len(m) == 1
	case "sign":
		return onlyFields(m, "action", "id", "handle", "application", "publicKey", "pin", "challenge") &&
			credential(m) && text(m, "publicKey", 8192) && text(m, "challenge", 44)
	case "match":
		list, ok := m["candidates"].([]any)
		if !ok || len(list) == 0 || len(list) > 1024 || !onlyFields(m, "action", "candidates", "pin") {
			return false
		}
		for _, candidate := range list {
			c, ok := candidate.(map[string]any)
			if !ok || !onlyFields(c, "id", "handle", "application", "requiresPin", "deviceSerial") || !credential(c) {
				return false
			}
		}
		return true
	default:
		return false
	}
}

// The action is fixed before the user selects a key. The PIN submission
// repeats that action and must never turn a read into a create.
func (s *requestState) submit(m map[string]any) bool {
	serial, ok := m["serial"].(float64)
	if !ok || serial <= 0 || serial != float64(uint32(serial)) || m["action"] != s.action {
		return false
	}
	if s.action == "read" {
		return onlyFields(m, "action", "serial", "pin") && text(m, "pin", 63)
	}
	if s.action != "create" {
		return false
	}
	step, hasStep := m["step"]
	if step == "setup" {
		if !onlyFields(m, "action", "serial", "step", "newPin") ||
			!text(m, "newPin", 63) || utf8.RuneCountInString(m["newPin"].(string)) < 4 {
			return false
		}
		s.pending = uint32(serial)
		return true
	}
	if step == "discard" {
		if s.pending != uint32(serial) || !onlyFields(m, "action", "serial", "step") {
			return false
		}
		s.pending = 0
		return true
	}
	name, ok := m["name"].(string)
	if !ok || len(name) > 64 || !text(m, "username", 64) {
		return false
	}
	if hasStep {
		return step == "continue" && s.pending == uint32(serial) && onlyFields(m, "action", "serial", "step", "name", "username")
	}
	return onlyFields(m, "action", "serial", "pin", "name", "username") && text(m, "pin", 63)
}

func (s *requestState) accept(line []byte) ([]byte, error) {
	var m map[string]any
	if s.complete || len(line) > maxLine || !utf8.Valid(line) || json.Unmarshal(line, &m) != nil || m == nil {
		return nil, invalid
	}
	if s.action == "" {
		action, _ := m["action"].(string)
		if _, hasPin := m["pin"]; hasPin && !text(m, "pin", 63) {
			return nil, invalid
		}
		if !validInitialRequest(action, m) {
			return nil, invalid
		}
		s.action = action
		s.complete = action != "read" && action != "create"
	} else if len(m) != 1 || m["check"] != true {
		if !s.submit(m) {
			return nil, invalid
		}
		delete(m, "action")
		s.complete = s.action != "create" || m["step"] == nil || m["step"] == "continue"
	}
	// Only forward the validated object, never the original JSON.
	b, err := json.Marshal(m)
	return append(b, '\n'), err
}

func lines(r io.Reader) *bufio.Scanner {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 4096), maxLine+1)
	return sc
}

// A '+' line is a device selection update, '!' is a fixed progress marker,
// '=' is the one final JSON reply. Never send worker stderr to the desktop.
type replies struct {
	mu  sync.Mutex
	out io.Writer
}

func (r *replies) send(tag byte, b []byte) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	msg := append([]byte{tag}, b...)
	msg = append(msg, '\n')
	_, err := r.out.Write(msg)
	clear(msg)
	return err
}

func (r *replies) progress(src io.Reader) {
	sc := lines(src)
	for sc.Scan() {
		switch string(sc.Bytes()) {
		case "waiting", "connecting", "pcsc", "hid", "reading", "touch":
			if r.send('!', sc.Bytes()) != nil {
				return
			}
		}
	}
}

func (r *replies) results(src io.Reader) []byte {
	sc := lines(src)
	var final []byte
	for sc.Scan() {
		var m map[string]json.RawMessage
		if final != nil || json.Unmarshal(sc.Bytes(), &m) != nil || len(m) != 1 {
			return nil
		}
		switch {
		case m["serials"] != nil || m["devices"] != nil:
			if r.send('+', sc.Bytes()) != nil {
				return nil
			}
		case m["result"] != nil || m["error"] != nil:
			final = bytes.Clone(sc.Bytes())
		default:
			return nil
		}
	}
	if sc.Err() != nil {
		return nil
	}
	return final
}

func relay(pipe io.ReadWriteCloser, in io.Reader, out, progress io.Writer) error {
	go func() { _, _ = io.Copy(pipe, in); pipe.Close() }()
	sc := lines(pipe)
	for sc.Scan() {
		msg := sc.Bytes()
		if len(msg) < 2 {
			return invalid
		}
		var err error
		switch msg[0] {
		case '!':
			_, err = progress.Write(append(msg[1:], '\n'))
		case '+':
			_, err = out.Write(append(msg[1:], '\n'))
		case '=':
			_, err = out.Write(msg[1:])
			return err
		default:
			return invalid
		}
		if err != nil {
			return err
		}
	}
	return io.ErrUnexpectedEOF
}
