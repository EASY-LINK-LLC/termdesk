package main

import (
	"context"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf16"

	"golang.org/x/text/unicode/norm"
)

// Coordinate SFTP reads and writes across every window, including queued
// jobs and both ends of rename. A directory owns its descendants.
type access struct {
	store, name string
	write       bool
}
type fileReservation struct{ paths []access }

func remoteAccess(c *connection, name string, write bool) access {
	host := strings.TrimSuffix(strings.Trim(strings.ToLower(strings.TrimSpace(str(c.host["address"]))), "[]"), ".")
	return access{fmt.Sprintf("sftp:%s:%d", host, number(c.host["port"])), path.Clean(name), write}
}
func localAccess(name string, write bool) access {
	name = filepath.ToSlash(filepath.Clean(name))
	if runtime.GOOS == "darwin" {
		name = norm.NFC.String(name)
	}
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		name = strings.ToLower(name)
	}
	return access{"local", name, write}
}
func overlap(a, b access) bool {
	return a.store == b.store && (a.write || b.write) && (a.name == b.name || strings.HasPrefix(a.name, b.name+"/") || strings.HasPrefix(b.name, a.name+"/"))
}
func (s *service) reserve(paths ...access) (*fileReservation, error) {
	for other := range s.paths {
		for _, a := range paths {
			for _, b := range other.paths {
				if overlap(a, b) {
					return nil, errors.New("目标路径正在被其他文件操作使用，请等待完成后重试")
				}
			}
		}
	}
	if s.paths == nil {
		s.paths = make(map[*fileReservation]bool)
	}
	r := &fileReservation{paths}
	s.paths[r] = true
	return r, nil
}
func localRelative(dir string) bool {
	if strings.ContainsRune(dir, 0) || len(utf16.Encode([]rune(dir))) > 4096 || filepath.IsAbs(dir) {
		return false
	}
	for _, part := range strings.Split(strings.ReplaceAll(dir, "\\", "/"), "/") {
		if part == ".." {
			return false
		}
	}
	return dir == "" || filepath.IsLocal(dir)
}
func remotePath(dir string) bool {
	return dir != "" && !strings.ContainsRune(dir, 0) && len(utf16.Encode([]rune(dir))) <= 4096
}
func (s *service) reserveTransfer(c, d *connection, r object, base string) (*fileReservation, error) {
	name := str(r["name"])
	if r["direction"] == "remote-copy" {
		src, dst := str(r["sourceDir"]), str(r["targetDir"])
		if !remotePath(src) || !remotePath(dst) || !path.IsAbs(src) || !path.IsAbs(dst) {
			return nil, invalid
		}
		a, b := remoteAccess(c, path.Join(src, name), false), remoteAccess(d, path.Join(dst, name), true)
		if overlap(a, b) {
			return nil, fileError
		}
		return s.reserve(a, b)
	}
	download := r["direction"] == "download"
	local, ok := r["localDir"].(string)
	dir := str(r["remoteDir"])
	if !ok || !localRelative(local) || !remotePath(dir) {
		return nil, invalid
	}
	filename := name
	if value, exists := r["localName"]; exists {
		filename = str(value)
		if !download || !validName(filename) {
			return nil, invalid
		}
	}
	if runtime.GOOS == "windows" && !windowsName(filename) {
		return nil, invalid
	}
	return s.reserve(localAccess(filepath.Join(base, local, filename), download), remoteAccess(c, path.Join(dir, name), !download))
}

// All queue transitions take place with service.mu held. The worker never
// waits for the clipboard, a native dialog or the network under that lock.
func (s *service) cancelTransfer(t *transfer) {
	switch t.state["state"] {
	case "queued":
		t.cancel()
		t.run = nil
		delete(s.paths, t.reservation)
		t.state["state"], t.state["message"] = "cancelled", "已取消"
		close(t.finished)
	case "running":
		t.cancel()
		t.state["message"] = "正在取消"
	default:
		return
	}
	s.emit(t.w, "files:event", t.state)
}
func (s *service) pump(w int) {
	win := s.windows[w]
	if win == nil {
		return
	}
	slots := 2
	for _, id := range win.transferIDs {
		if s.transfers[id].state["state"] == "running" {
			slots--
		}
	}
	for _, id := range win.transferIDs {
		if slots <= 0 {
			return
		}
		t := s.transfers[id]
		if t.state["state"] != "queued" {
			continue
		}
		slots--
		t.state["state"], t.state["message"] = "running", "正在传输"
		s.emit(w, "files:event", t.state)
		go s.runTransfer(t)
	}
}
func (s *service) runTransfer(t *transfer) {
	err := t.run()
	s.mu.Lock()
	defer s.mu.Unlock()
	defer close(t.finished)
	delete(s.paths, t.reservation)
	t.cancel()
	t.run = nil
	state, msg := "completed", "传输完成"
	if err != nil {
		state, msg = "failed", "传输失败，请检查源文件和目标权限"
		if errors.Is(err, context.Canceled) {
			state, msg = "cancelled", "已取消"
		}
	}
	t.state["state"], t.state["message"] = state, msg
	if s.windows[t.w] != nil {
		s.emit(t.w, "files:event", t.state)
		s.pump(t.w)
	}
}
