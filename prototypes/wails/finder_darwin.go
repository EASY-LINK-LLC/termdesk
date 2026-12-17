package main

/*
#include <stdlib.h>
void tdStartDrag(void*,char*);
*/
import "C"

import (
	"encoding/json"
	"github.com/wailsapp/wails/v3/pkg/application"
	"os"
	"path/filepath"
	"sync"
	"time"
	"unsafe"
)

type finderBatch struct {
	rdp             *remoteDesktop
	ready           chan struct{}
	paths           []string
	used            map[int]bool
	s               *service
	w, epoch, count int
	token, id, dir  string
	items           []any
	jobs            map[int]*transfer
	ended           bool
}

var drags sync.Map

func (b *finderBatch) emit(kind string, event object) {
	if b.rdp != nil {
		return
	}
	event["type"] = kind
	event["token"] = b.token
	b.s.emit(b.w, "files:native-drag-event", event)
}
func (b *finderBatch) finish(cancel bool) {
	if !b.ended {
		b.ended = true
		b.emit("end", object{"cancelled": cancel})
	}
	if cancel || b.count == len(b.items) {
		if drags.CompareAndDelete(b.token, b) {
			if cancel {
				for _, t := range b.jobs {
					t.cancel()
				}
			}
			b.emit("finished", object{})
		}
	}
}
func (d *Desktop) fileDrag(w int, ch, payload string) result {
	var p params
	if json.Unmarshal([]byte(payload), &p) != nil {
		return result{Error: fileError.Error()}
	}
	win := d.window(w)
	if win == nil {
		return result{Error: unavailable}
	}
	handle := application.InvokeSyncWithResult(func() unsafe.Pointer { return win.NativeWindow() })
	s := d.worker
	s.mu.Lock()
	defer s.mu.Unlock()
	token := param(p, 0)
	if ch == "files:cancel-native-drag" {
		if v, ok := drags.Load(token); ok {
			if b := v.(*finderBatch); b.s == s && b.w == w {
				b.finish(true)
			}
		}
		return result{}
	}
	b := &finderBatch{s: s, w: w, epoch: s.epoch, token: token, id: param(p, 1), dir: param(p, 2), items: arg[[]any](p, 3), jobs: map[int]*transfer{}}
	c := s.sessions[b.id]
	ok := c != nil && c.w == w && c.state == "connected" && s.key != nil && logToken.MatchString(token) && len(b.items) > 0 && len(b.items) <= 200 && len(b.dir) > 0 && b.dir[0] == '/'
	if ch == "rdp:file-drag" {
		r := s.desktops[token]
		if r == nil || r.w != w || !r.canClipboard() || len(r.clipboardItems) == 0 {
			return result{Error: fileError.Error()}
		}
		token = uniqueID()
		b.token = token
		b.rdp = r
		b.ready = make(chan struct{})
		b.used = map[int]bool{}
		for _, item := range r.clipboardItems {
			kind := "file"
			if flag(obj(item)["directory"]) {
				kind = "directory"
			}
			b.items = append(b.items, object{"name": obj(item)["name"], "kind": kind})
		}
		ok = true
		go func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			defer close(b.ready)
			if s.key == nil || s.epoch != b.epoch || s.windows[w] == nil {
				return
			}
			folder, paths, err := r.materialize()
			if err == nil && s.windows[w] != nil {
				s.windows[w].temp = append(s.windows[w].temp, folder)
				b.paths = paths
			} else if folder != "" {
				os.RemoveAll(folder)
			}
		}()
	}
	for _, item := range b.items {
		v := obj(item)
		if !validName(str(v["name"])) || v["kind"] != "file" && v["kind"] != "directory" {
			ok = false
		}
	}
	if !ok {
		b.emit("error", object{"message": "无法开始拖出下载"})
		b.emit("end", object{"cancelled": true})
		b.emit("finished", object{})
		return result{}
	}
	if _, loaded := drags.LoadOrStore(token, b); loaded {
		return result{Error: fileError.Error()}
	}
	data := C.CString(string(encode(object{"token": token, "items": b.items})))
	defer C.free(unsafe.Pointer(data))
	C.tdStartDrag(handle, data)
	return result{}
}

//export tdPromise
func tdPromise(key *C.char, index C.int, dst *C.char) C.int {
	v, ok := drags.Load(C.GoString(key))
	if !ok {
		return 0
	}
	b := v.(*finderBatch)
	s := b.s
	s.mu.Lock()
	defer s.mu.Unlock()
	i := int(index)
	path := C.GoString(dst)
	win := s.windows[b.w]
	if win == nil || s.epoch != b.epoch || s.key == nil || i < 0 || i >= len(b.items) || b.jobs[i] != nil || !filepath.IsAbs(path) || !validName(filepath.Base(path)) {
		return 0
	}
	if current, _ := drags.Load(b.token); current != b {
		return 0
	}
	name := str(obj(b.items[i])["name"])
	if b.rdp != nil {
		if b.used[i] {
			return 0
		}
		b.used[i] = true
		s.mu.Unlock()
		<-b.ready
		s.mu.Lock()
		if s.key == nil || s.epoch != b.epoch || s.desktops[b.rdp.id] != b.rdp {
			return 0
		}
		for _, src := range b.paths {
			if filepath.Base(src) == name {
				b.count++
				if b.ended {
					b.finish(false)
				}
				if copyIsolated(src, path) == nil {
					return 1
				}
			}
		}
		return 0
	}
	root := uniqueID()
	win.roots[root] = filepath.Dir(path)
	request := object{"direction": "download", "session": b.id, "root": root, "localDir": "", "remoteDir": b.dir, "name": name, "localName": filepath.Base(path)}
	id, err := s.transfer(b.w, request)
	delete(win.roots, root)
	if err != nil {
		return 0
	}
	t := s.transfers[str(id)]
	b.jobs[i] = t
	b.emit("transfer", object{"id": id, "request": request})
	s.mu.Unlock()
	<-t.finished
	s.mu.Lock()
	b.count++
	if b.ended {
		b.finish(false)
	}
	if t.state["state"] == "completed" {
		return 1
	}
	return 0
}

//export tdDragEnd
func tdDragEnd(key *C.char, cancel C.int) {
	token := C.GoString(key)
	v, ok := drags.Load(token)
	if !ok {
		return
	}
	b := v.(*finderBatch)
	go func() {
		b.s.mu.Lock()
		defer b.s.mu.Unlock()
		b.finish(cancel != 0)
		time.AfterFunc(time.Minute, func() {
			b.s.mu.Lock()
			defer b.s.mu.Unlock()
			if b.rdp != nil || len(b.jobs) == 0 {
				b.finish(true)
			} else {
				b.items = b.items[:len(b.jobs)]
				b.finish(false)
			}
		})
	}()
}
