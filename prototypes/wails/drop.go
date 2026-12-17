package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
)

type droppedFiles struct {
	id, kind, session, dir string
	names                  []string
	count                  int
	current                *os.File
}

func (d *droppedFiles) closeFile() error {
	if d.current == nil {
		return nil
	}
	err := d.current.Close()
	d.current = nil
	return err
}
func (win *workspaceWindow) abortDrop() {
	if d := win.drop; d != nil {
		d.closeFile()
		os.RemoveAll(d.dir)
		win.drop = nil
	}
}
func (s *service) dropFiles(w int, ch string, p params) (any, error) {
	win := s.windows[w]
	id := param(p, 0)
	if ch == "drop:begin" {
		sid := param(p, 1)
		switch id {
		case "ssh":
			if c := s.sessions[sid]; c == nil || c.w != w || c.state != "connected" {
				return nil, invalid
			}
		case "rdp":
			if d := s.desktops[sid]; d == nil || d.w != w || !d.active || !d.visible || d.blocked {
				return nil, invalid
			}
		default:
			return nil, invalid
		}
		if win.drop != nil {
			return nil, fileError
		}
		dir, err := os.MkdirTemp("", "termdesk-drop-")
		if err != nil {
			return nil, fileError
		}
		win.drop = &droppedFiles{id: uniqueID(), kind: id, session: sid, dir: dir}
		return win.drop.id, nil
	}
	d := win.drop
	if d == nil || d.id != id {
		return nil, invalid
	}
	switch ch {
	case "drop:abort":
		win.abortDrop()
		return nil, nil
	case "drop:create":
		name := param(p, 1)
		parts := strings.Split(name, "/")
		if d.closeFile() != nil || d.count >= 50000 || len(parts) > 64 {
			return nil, fileError
		}
		for _, part := range parts {
			if !validName(part) {
				return nil, fileError
			}
		}
		if len(parts) == 1 {
			if len(d.names) >= 200 || d.kind == "rdp" && (len(d.names) >= 64 || !windowsName(name)) {
				return nil, fileError
			}
			d.names = append(d.names, name)
		}
		d.count++
		root, err := os.OpenRoot(d.dir)
		if err != nil {
			return nil, fileError
		}
		defer root.Close()
		if arg[bool](p, 2) {
			err = root.Mkdir(filepath.FromSlash(name), 0700)
		} else {
			d.current, err = root.OpenFile(filepath.FromSlash(name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		}
		if err != nil {
			return nil, fileError
		}
		return nil, nil
	case "drop:chunk":
		data := param(p, 1)
		if d.current == nil || len(data) > 262144 {
			return nil, fileError
		}
		b, err := base64.StdEncoding.DecodeString(data)
		if err != nil {
			return nil, fileError
		}
		if _, err = d.current.Write(b); err != nil {
			return nil, fileError
		}
		return nil, nil
	case "drop:finish":
		if d.closeFile() != nil || len(d.names) == 0 {
			return nil, fileError
		}
		if d.kind == "rdp" {
			r := s.desktops[d.session]
			if r == nil || r.w != w || !r.active || !r.visible || r.blocked || r.busy {
				return nil, invalid
			}
			var paths []string
			for _, name := range d.names {
				paths = append(paths, filepath.Join(d.dir, name))
			}
			win.temp = append(win.temp, d.dir)
			win.drop = nil
			r.busy = true
			defer func() { r.busy = false }()
			return r.sendPaths(paths, false)
		}
		root := uniqueID()
		win.roots[root] = d.dir
		defer delete(win.roots, root)
		jobs := []object{}
		result := object{}
		for _, name := range d.names {
			req := object{"direction": "upload", "session": d.session, "root": root, "localDir": "", "remoteDir": param(p, 1), "name": name}
			job, err := s.transfer(w, req)
			if err != nil {
				result["error"] = err.Error()
				break
			}
			jobs = append(jobs, object{"id": job, "request": req, "name": name})
		}
		if len(jobs) > 0 {
			win.temp = append(win.temp, d.dir)
			win.drop = nil
		}
		result["jobs"] = jobs
		return result, nil
	}
	return nil, invalid
}
