package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestClipboardFocus(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	revision, writes, reads := 1, 0, 0
	s := &service{ctx: ctx, key: randomBytes(32), event: func(packet, []byte) {}, windows: map[int]*workspaceWindow{1: {geometry: object{"focused": true}}}}
	s.native = func(p packet) (any, error) {
		switch p.Native {
		case "readClipboard":
			reads++
			return object{"revision": revision, "text": "fixture"}, nil
		case "writeClipboard":
			var req object
			if json.Unmarshal(p.Options, &req) != nil {
				return nil, invalid
			}
			if n, ok := req["revision"]; ok && number(n) != revision {
				return nil, clipboardError
			}
			revision++
			writes++
		case "clipboardRevision":
		default:
			return nil, invalid
		}
		return object{"revision": revision}, nil
	}
	d := &remoteDesktop{w: 1, s: s, ctx: ctx, active: true, clipboard: true, connected: true, visible: true, focused: true, queue: make(chan []byte, 8)}
	go func() {
		select {
		case <-ctx.Done():
			return
		case data := <-d.queue:
			var p object
			if json.Unmarshal(data, &p) != nil || p["type"] != "clipboard-set" || p["text"] != "fixture" {
				return
			}
			s.mu.Lock()
			defer s.mu.Unlock()
			d.reply(object{"type": "clipboard-published", "generation": p["generation"], "success": true})
		}
	}()
	s.mu.Lock()
	defer s.mu.Unlock()
	if d.syncFromLocal(true) != nil || d.syncFromLocal(true) != nil || reads != 1 || len(d.queue) != 0 {
		t.Fatal("poll, acknowledgement or duplicate publish")
	}
	offer := func(n int) { d.remoteOffer(object{"type": "clipboard-text", "generation": n, "text": "fixture"}) }
	offer(1)
	offer(1)
	if writes != 1 || d.syncFromLocal(true) != nil || reads != 1 {
		t.Fatal("clipboard echo or stale reply")
	}
	d.intentRevision = revision
	d.intent = time.Now().Add(time.Second)
	revision++
	offer(2)
	d.focused = false
	offer(3)
	s.key = nil
	d.focused = true
	offer(4)
	if writes != 1 || d.syncFromLocal(true) == nil || reads != 1 {
		t.Fatal("clipboard changed after focus loss, local edit or lock")
	}
	d.clearBoard()
	if d.hasText || d.remoteText != "" || d.localKnown {
		t.Fatal("stale clipboard cache")
	}
	if validClipboardText(strings.Repeat("😀", 2049)) || validClipboardText("abc\x00") {
		t.Fatal("UTF-16 validation")
	}
}
func TestClipboardPaths(t *testing.T) {
	root := t.TempDir()
	name := filepath.Join(root, "entry")
	if os.Mkdir(name, 0700) != nil || os.WriteFile(filepath.Join(name, "a"), []byte("x"), 0600) != nil {
		t.Fatal("fixture")
	}
	paths := []string{name}
	if _, err := clipboardFiles(paths, []any{object{"name": "entry", "directory": true}}); err != nil {
		t.Fatal(err)
	}
	if _, err := clipboardFiles(paths, []any{object{"name": "entry", "directory": false}}); err == nil {
		t.Fatal("metadata mismatch")
	}
	if os.Symlink(root, filepath.Join(name, "loop")) != nil {
		t.Fatal("fixture")
	}
	if _, err := clipboardFiles(paths, nil); err == nil {
		t.Fatal("nested symlink")
	}
}
