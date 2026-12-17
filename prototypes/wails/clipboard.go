package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

var clipboardError = errors.New("剪贴板操作未完成，请检查连接状态和本机剪贴板")

type clipboardState struct {
	activation            int
	localRevision         int
	localKnown            bool
	intentRevision        int
	remoteText            string
	hasText               bool
	publishing, receiving bool
}

func validClipboardText(text string) bool {
	return len(text) <= 16384 && len(utf16.Encode([]rune(text))) <= 4096 && !strings.ContainsRune(text, 0)
}
func clipboardFiles(paths []string, expected []any) ([]object, error) {
	if len(paths) == 0 || len(paths) > 64 || expected != nil && len(paths) != len(expected) {
		return nil, fileError
	}
	count := 0
	var size int64
	files := []object{}
	for _, name := range paths {
		if !filepath.IsAbs(name) || !windowsName(filepath.Base(name)) {
			return nil, fileError
		}
		link, err := os.Lstat(name)
		if err != nil || link.Mode()&os.ModeSymlink != 0 {
			return nil, fileError
		}
		canonical, err := filepath.EvalSymlinks(name)
		if err != nil {
			return nil, fileError
		}
		for _, item := range files {
			if strings.EqualFold(filepath.Base(name), str(item["name"])) || overlap(localAccess(canonical, true), localAccess(str(item["path"]), true)) {
				return nil, fileError
			}
		}
		if expected != nil {
			meta := entry(expected, "name", filepath.Base(name))
			if meta == nil || meta["directory"] != link.IsDir() || (!link.IsDir() && int64(number(meta["size"])) != link.Size()) {
				return nil, fileError
			}
		}
		err = filepath.WalkDir(canonical, func(p string, d os.DirEntry, err error) error {
			count++
			if err != nil || count > 512 || strings.Count(p, string(os.PathSeparator))-strings.Count(canonical, string(os.PathSeparator)) > 16 || !windowsName(d.Name()) {
				return fileError
			}
			st, err := d.Info()
			if err != nil || !st.IsDir() && !st.Mode().IsRegular() {
				return fileError
			}
			if !st.IsDir() {
				size += st.Size()
				if size > 8<<30 {
					return fileError
				}
			}
			return nil
		})
		if err != nil {
			return nil, fileError
		}
		files = append(files, object{"name": filepath.Base(canonical), "path": canonical})
	}
	return files, nil
}
func (d *remoteDesktop) board(action string, options object) (object, error) {
	if d.ctx.Err() != nil || !d.clipboard || !d.canClipboard() || !d.connected {
		return nil, clipboardError
	}
	value, err := d.s.native(packet{Window: d.w, Native: action, Options: encode(options)})
	out := obj(value)
	if err != nil || out["revision"] == nil {
		return nil, clipboardError
	}
	return out, nil
}
func (d *remoteDesktop) boardRevision() (int, error) {
	data, err := d.board("clipboardRevision", object{})
	return number(data["revision"]), err
}
func (d *remoteDesktop) syncFromLocal(automatic bool) error {
	if d.publishing || d.receiving || automatic && (time.Now().Before(d.intent) || d.busy) {
		return clipboardError
	}
	revision, err := d.boardRevision()
	if err != nil {
		return err
	}
	if automatic && d.localKnown && d.localRevision == revision {
		return nil
	}
	data, err := d.board("readClipboard", object{})
	if err != nil {
		return err
	}
	owner := d.activation
	revision = number(data["revision"])
	req := object{"type": "clipboard-set"}
	if values := list(data["paths"]); len(values) > 0 {
		paths := make([]string, 0, len(values))
		for _, v := range values {
			paths = append(paths, str(v))
		}
		files, err := clipboardFiles(paths, nil)
		if err != nil {
			return err
		}
		req["files"] = files
	} else {
		text, ok := data["text"].(string)
		if !ok || !validClipboardText(text) {
			return errors.New("请复制不超过 4096 字符的文本后重试")
		}
		req["text"] = text
	}
	d.publishing = true
	defer func() { d.publishing = false }()
	d.generation++
	req["generation"] = d.generation
	ctx, cancel := context.WithTimeout(d.ctx, 5*time.Second)
	defer cancel()
	if _, err = d.exchange(ctx, strconv.Itoa(d.generation), req, false); err != nil || !d.canClipboard() || owner != d.activation {
		return clipboardError
	}
	d.localKnown, d.localRevision = true, revision
	if automatic {
		return nil
	}
	return d.send(object{"type": "key", "action": "paste"})
}
func (d *remoteDesktop) pollBoard(owner int) {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-d.ctx.Done():
			return
		case <-ticker.C:
			d.s.mu.Lock()
			if d.activation != owner || !d.clipboard {
				d.s.mu.Unlock()
				return
			}
			if d.connected && d.canClipboard() {
				_ = d.syncFromLocal(true)
			}
			d.s.mu.Unlock()
		}
	}
}
func (d *remoteDesktop) writeBoard(fields object) error {
	result, err := d.board("writeClipboard", fields)
	if err != nil {
		return err
	}
	d.localRevision, d.localKnown = number(result["revision"]), true
	return nil
}
func (d *remoteDesktop) receiveBoard(expected int) error {
	if d.receiving || len(d.clipboardItems) == 0 {
		return clipboardError
	}
	d.receiving = true
	defer func() { d.receiving = false }()
	owner, generation := d.activation, d.clipboardGeneration
	dir, paths, err := d.materialize()
	if err != nil {
		return err
	}
	if owner != d.activation || generation != d.clipboardGeneration || d.writeBoard(object{"paths": paths, "revision": expected}) != nil {
		os.RemoveAll(dir)
		return clipboardError
	}
	win := d.s.windows[d.w]
	win.temp = append(win.temp, dir)
	d.s.emit(d.w, "rdp:event", object{"id": d.id, "type": "clipboard-status", "state": "ready", "kind": "files", "generation": generation, "count": len(paths)})
	return nil
}
func (d *remoteDesktop) remoteOffer(e object) {
	generation := number(e["generation"])
	if generation <= d.clipboardGeneration || !d.clipboard || !d.canClipboard() {
		return
	}
	text, ok := e["text"].(string)
	if !ok || !validClipboardText(text) {
		return
	}
	d.remoteText, d.hasText = text, true
	d.clipboardItems = nil
	d.clipboardGeneration = generation
	d.s.emit(d.w, "rdp:event", object{"type": "clipboard-files", "id": d.id, "generation": generation, "files": []any{}})
	if runtime.GOOS == "windows" {
		return
	}
	fields := object{"text": text}
	if time.Now().Before(d.intent) {
		fields["revision"] = d.intentRevision
	}
	d.intent = time.Time{}
	if d.writeBoard(fields) != nil {
		d.s.emit(d.w, "rdp:event", object{"id": d.id, "type": "clipboard-error", "code": "clipboard-local-changed"})
	}
}
func (d *remoteDesktop) clearBoard() {
	d.activation++
	d.intent = time.Time{}
	d.hasText = false
	d.remoteText = ""
	d.clipboardItems = nil
	d.localKnown = false
}
