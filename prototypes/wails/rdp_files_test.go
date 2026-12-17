package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestClipboardMaterialization(t *testing.T) {
	for _, tc := range []string{"ready", "stale", "outside", "refused"} {
		t.Run(tc, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			s := &service{key: randomBytes(32), ctx: ctx}
			d := &remoteDesktop{ctx: ctx, s: s, queue: make(chan []byte, 1)}
			d.clipboardGeneration = 3
			go func() {
				var req object
				select {
				case raw := <-d.queue:
					json.Unmarshal(raw, &req)
				case <-ctx.Done():
					return
				}
				path := filepath.Join(str(req["directory"]), "测试.txt")
				if os.WriteFile(path, []byte("ok"), 0600) != nil {
					return
				}
				if tc == "outside" {
					path = filepath.Join(filepath.Dir(str(req["directory"])), "outside")
				}
				msg := object{"type": "clipboard-files-ready", "requestId": req["requestId"], "generation": 3, "paths": []any{path}}
				if req["request"] != nil {
					msg["type"] = "clipboard-files-list"
					msg["request"] = req["request"]
					msg["success"] = true
				}
				if tc == "stale" {
					msg["generation"] = 2
				}
				if tc == "refused" {
					msg["success"] = false
				}
				s.mu.Lock()
				defer s.mu.Unlock()
				d.reply(msg)
			}()
			s.mu.Lock()
			dir, paths, err := d.materialize()
			s.mu.Unlock()
			if dir != "" {
				defer os.RemoveAll(dir)
			}
			if tc == "ready" {
				if err != nil || len(paths) != 1 {
					t.Fatal("valid reply rejected")
				}
				dst := filepath.Join(t.TempDir(), "copy")
				if copyIsolated(paths[0], dst) != nil || copyIsolated(paths[0], dst) == nil {
					t.Fatal("copy must not overwrite")
				}
			} else if err == nil {
				t.Fatal("invalid reply accepted")
			}
		})
	}
}

func TestWindowsSurface(t *testing.T) {
	rect := object{"x": 40, "y": 20, "width": 800, "height": 600}
	v, regions, covered := fitSurface(rect, []any{object{"x": 0, "y": 0, "width": 800, "height": 40}, object{"x": 600, "y": 40, "width": 200, "height": 560}}, 1.5)
	if covered || len(regions) != 2 || number(regions[0]["height"]) != 60 || number(regions[1]["x"]) != 900 || number(v["height"]) != 900 || number(v["width"]) != 1200 || number(v["y"]) != 30 || number(rect["height"]) != 600 {
		t.Fatal("incorrect layout")
	}
	if _, _, covered = fitSurface(rect, []any{object{"x": 0, "y": 0, "width": 800, "height": 600}}, 1.5); !covered {
		t.Fatal("startup cover")
	}
}
