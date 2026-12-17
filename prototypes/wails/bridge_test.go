package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestWorkspace(t *testing.T) {
	b := newBridge()
	defer b.stop()
	check := func(ch, p string, ok bool) result {
		t.Helper()
		r := b.dispatch(ch, p)
		if (r.Error == "") != ok {
			t.Fatalf("unexpected result on %s", ch)
		}
		return r
	}
	check("workspace:load", "[]", false)
	check("security:setup", `["short",5]`, false)
	check("security:setup", `["lab-test-only",5]`, true)
	check("workspace:load", "[]", true)
	check("ssh:create", `[{"address":"outside.invalid","port":22,"username":"lab","auth":"password"},"terminal"]`, false)
	check("files:local", "[]", false)
	check("security:lock", "[]", true)
	check("workspace:load", "[]", false)
	check("security:unlock", `["not-the-password"]`, false)
	check("security:unlock", `["lab-test-only"]`, true)
	check("security:lock", "[]", true)
	b.db.Minutes = 0
	check("security:unlock", `["lab-test-only"]`, false)
}

// The TypeScript integration test supplies two ephemeral paths. Only sealed
// snapshots cross this boundary. The app binary has no database file access.
func TestElectronInterop(t *testing.T) {
	dir := os.Getenv("TERMDESK_LAB_FIXTURES")
	if dir == "" {
		t.Skip("run the interop test from the repository root")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "electron.json"))
	if err != nil {
		t.Fatal(err)
	}
	var s snapshot
	if err = json.Unmarshal(raw, &s); err != nil {
		t.Fatal(err)
	}
	const password = "临时工作区-lab-test"
	key, err := s.unlock(password)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(key)
	data, err := s.read(key)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(data)
	var doc struct{ Hosts []json.RawMessage }
	if json.Unmarshal(data, &doc) != nil || len(doc.Hosts) != 8 {
		t.Fatal("demo hosts missing")
	}
	next, fresh, err := setup(password, 10)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(fresh)
	if err = next.save(fresh, data); err != nil {
		t.Fatal(err)
	}
	out, err := json.Marshal(next)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "go.json"), out, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestFlowControl(t *testing.T) {
	reached := make(chan struct{})
	count := 0
	term := newTerminal("test", func(_ string, v any) {
		n := v.(map[string]any)["bytes"].(int)
		if n > chunkSize {
			t.Error("oversized event")
		}
		count += n
		if count == highWater {
			close(reached)
		}
	})
	defer term.close()
	done := make(chan error, 1)
	go func() { _, err := term.Write(make([]byte, highWater+1)); done <- err }()
	select {
	case <-reached:
	case <-time.After(time.Second):
		t.Fatal("no output")
	}
	if term.ack(highWater+1) == nil {
		t.Fatal("over-ack accepted")
	}
	term.ack(highWater - lowWater)
	select {
	case <-done:
		t.Fatal("resumed before low water")
	case <-time.After(20 * time.Millisecond):
	}
	term.ack(1)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("did not resume")
	}
	if count != highWater+1 {
		t.Fatal("lost output")
	}
}

func TestParallelSSH(t *testing.T) {
	b := newBridge()
	defer b.stop()
	b.key = randomBytes(32)
	const create = `[{"address":"lab.invalid","port":22,"username":"lab","auth":"password"},"terminal"]`
	queue := make(map[string]chan []byte)
	for range maxSessions {
		id := b.dispatch("ssh:create", create).Value.(string)
		queue[id] = make(chan []byte, 128)
	}
	if b.dispatch("ssh:create", create).Error == "" {
		t.Fatal("session limit exceeded")
	}
	var wg sync.WaitGroup
	for id, s := range b.sessions {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.emit = func(_ string, v any) {
				msg := v.(map[string]any)
				queue[msg["id"].(string)] <- msg["data"].([]byte)
			}
			if err := s.connect("lab"); err != nil {
				t.Error(err)
				return
			}
			if err := s.resize(121, 42); err != nil {
				t.Error(err)
				return
			}
			input := bytes.Repeat([]byte(id+"中文回显\r\n"), 8192)
			go func() { _, _ = s.stdin.Write(input) }()
			expected := append([]byte("TermDesk Lab · SSH 中文回显测试（不执行命令）\r\n"), input...)
			got := make([]byte, 0, len(expected))
			deadline := time.After(12 * time.Second)
			for len(got) < len(expected) {
				select {
				case chunk := <-queue[id]:
					got = append(got, chunk...)
					if err := s.ack(len(chunk)); err != nil {
						t.Error(err)
						return
					}
				case <-deadline:
					t.Error("SSH timed out")
					return
				}
			}
			if !bytes.Equal(expected, got) {
				t.Error("unexpected SSH stream")
			}
		}()
	}
	wg.Wait()
	b.lock()
	if len(b.sessions) != 0 {
		t.Fatal("sessions retained after lock")
	}
}
func TestRejectWrongPassword(t *testing.T) {
	s := newTerminal("bad", func(string, any) {})
	defer s.close()
	if s.connect("invalid") == nil {
		t.Fatal("accepted incorrect password")
	}
}
