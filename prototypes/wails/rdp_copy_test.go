package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Exercise the same base64 JSON messages as TermDeskFiles, including paging,
// cancellation and a share changing during a copy. No real RDP host is used.
func TestRDPDirectory(t *testing.T) {
	for _, mode := range []string{"upload", "download", "cancel", "stale", "resized"} {
		t.Run(mode, func(t *testing.T) {
			ctx, stop := context.WithTimeout(context.Background(), 5*time.Second)
			defer stop()
			dir, resolveErr := filepath.EvalSymlinks(t.TempDir())
			if resolveErr != nil {
				t.Fatal(resolveErr)
			}
			data := randomBytes(19001)
			target := filepath.Join(dir, "目录", "子文件.bin")
			if mode == "upload" {
				if os.Mkdir(filepath.Dir(target), 0700) != nil || os.WriteFile(target, data, 0600) != nil {
					t.Fatal("fixture")
				}
			}
			share := uniqueID()
			var events []string
			s := &service{key: randomBytes(32), ctx: ctx, windows: map[int]*workspaceWindow{1: newWindow()}, event: func(p packet, _ []byte) {
				if p.Event == "files:event" {
					var rows []object
					json.Unmarshal(p.Args, &rows)
					events = append(events, str(rows[0]["state"]))
				}
			}}
			d := &remoteDesktop{ctx: ctx, s: s, id: uniqueID(), w: 1, queue: make(chan []byte, 32)}
			s.desktops = map[string]*remoteDesktop{d.id: d}
			d.share = share
			s.windows[1].roots["root"] = dir
			upload := bytes.Buffer{}
			done := make(chan bool, 1)
			go func() {
				pos := 0
				for {
					select {
					case <-ctx.Done():
						return
					case raw := <-d.queue:
						var packet, req object
						json.Unmarshal(raw, &packet)
						blob, _ := base64.StdEncoding.DecodeString(str(packet["packet"]))
						json.Unmarshal(blob, &req)
						send := func(value any, more bool) {
							id := share
							if mode == "stale" && req["path"] == "/目录" {
								id = uniqueID()
							}
							response := object{"id": req["id"], "share": id, "value": value, "more": more}
							s.mu.Lock()
							d.reply(object{"type": "file-channel", "packet": base64.StdEncoding.EncodeToString(encode(response))})
							s.mu.Unlock()
						}
						switch req["op"] {
						case "list":
							if req["path"] == "/" {
								send([]object{{"name": "目录", "kind": "directory", "size": 0, "modified": 0}}, true)
								send([]object{}, false)
							} else {
								send([]object{{"name": "子文件.bin", "kind": "file", "size": len(data), "modified": 0}}, false)
							}
						case "mkdir":
							send(req["path"] == "/目录", false)
						case "write":
							send(0, false)
						case "append":
							b, _ := base64.StdEncoding.DecodeString(str(req["data"]))
							upload.Write(b)
							send(true, false)
						case "read":
							if mode == "resized" {
								send(2, false)
							} else {
								send(len(data), false)
							}
						case "next":
							if mode == "cancel" {
								s.mu.Lock()
								if j := d.copyJob; j != nil {
									s.files(1, "files:cancel", params{encode(j.state["id"])})
								}
								s.mu.Unlock()
							} else {
								end := min(pos+8192, len(data))
								send(base64.StdEncoding.EncodeToString(data[pos:end]), false)
								pos = end
							}
						case "cancel", "finish":
							send(true, false)
							done <- true
							return
						default:
							return
						}
					}
				}
			}()
			direction := "download"
			if mode == "upload" {
				direction = mode
			}
			s.mu.Lock()
			result, err := d.rdpFiles("rdp:file-copy", object{"root": "root", "path": "", "names": []any{"目录"}, "direction": direction, "remoteDir": "/"})
			s.mu.Unlock()
			success := mode == "upload" || mode == "download"
			if err != nil || result != success || len(events) < 2 || events[0] != "running" || ctx.Err() != nil {
				t.Fatalf("unexpected copy outcome err=%v events=%v", err, events)
			}
			if mode != "stale" {
				select {
				case <-done:
				case <-ctx.Done():
					t.Fatal("missing finish/cancel")
				}
			}
			if mode == "cancel" && events[len(events)-1] != "cancelled" {
				t.Fatal("cancel state")
			}
			if mode == "upload" && !bytes.Equal(data, upload.Bytes()) {
				t.Fatal("upload mismatch")
			}
			if mode == "download" {
				got, err := os.ReadFile(target)
				if err != nil || !bytes.Equal(got, data) {
					t.Fatal("download mismatch")
				}
			}
			if !success {
				if files, _ := os.ReadDir(filepath.Dir(target)); len(files) != 0 {
					t.Fatal("left partial files")
				}
			}
		})
	}
}
