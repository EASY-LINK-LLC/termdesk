package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

var reservedWindowsName = regexp.MustCompile(`(?i)^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])([.]|$)|[<>:"/\\|?*\x00-\x1f\x7f]|[. ]$`)

func windowsName(n string) bool {
	return validName(n) && len(n) <= 255 && !reservedWindowsName.MatchString(n)
}
func validDirectory(dir string) bool {
	if dir == "/" {
		return true
	}
	if !strings.HasPrefix(dir, "/") || len(dir) > 4096 {
		return false
	}
	for _, name := range strings.Split(dir[1:], "/") {
		if !windowsName(name) {
			return false
		}
	}
	return true
}

type remoteFiles struct {
	jobs                map[string]chan object
	share               string
	edits, busy         bool
	clipboardGeneration int
	clipboardItems      []any
}

func (d *remoteDesktop) cancelFiles() {
	for id, ch := range d.jobs {
		close(ch)
		delete(d.jobs, id)
	}
}
func (d *remoteDesktop) reply(e object) {
	id := str(e["request"])
	switch e["type"] {
	case "file-channel":
		data, err := base64.StdEncoding.DecodeString(str(e["packet"]))
		if err != nil || len(data) > 32000 {
			return
		}
		var msg object
		if json.Unmarshal(data, &msg) != nil {
			return
		}
		e = msg
		id = str(msg["id"])
	case "clipboard-published":
		id = strconv.Itoa(number(e["generation"]))
	case "clipboard-files-ready":
		id = str(e["requestId"])
	case "clipboard-error":
		if id == "" {
			id = str(e["requestId"])
		}
		if id == "" {
			id = strconv.Itoa(number(e["generation"]))
		}
	case "clipboard-files":
		if d.s.key == nil || !d.active || !d.visible || d.blocked || number(e["generation"]) <= 0 {
			return
		}
		items := list(e["files"])
		if len(items) > 64 {
			return
		}
		seen := map[string]bool{}
		for _, v := range items {
			name := str(obj(v)["name"])
			if !windowsName(name) || seen[strings.ToLower(name)] {
				return
			}
			seen[strings.ToLower(name)] = true
		}
		d.clipboardItems = items
		d.clipboardGeneration = number(e["generation"])
		d.s.emit(d.w, "rdp:event", object{"type": "clipboard-files", "id": d.id, "generation": e["generation"], "files": e["files"]})
		return
	}
	if ch := d.jobs[id]; ch != nil {
		select {
		case ch <- e:
		default:
			close(ch)
			delete(d.jobs, id)
		}
	}
}

// All file-channel requests start and return with the service lock held.
// The reader owns it only long enough to deliver each page or cancellation.
func (d *remoteDesktop) exchange(ctx context.Context, id string, req object, probe bool) (any, error) {
	if len(d.jobs) >= 8 || d.jobs[id] != nil || d.s.key == nil {
		return nil, fileError
	}
	if d.jobs == nil {
		d.jobs = map[string]chan object{}
	}
	ch := make(chan object, 64)
	d.jobs[id] = ch
	defer delete(d.jobs, id)
	sequence := req["previewSequence"]
	delete(req, "previewSequence")
	dir := req["path"]
	op := str(req["op"])
	if op != "" {
		req["id"] = id
		req = object{"type": "file-channel", "packet": base64.StdEncoding.EncodeToString(encode(req))}
	}
	if err := d.send(req); err != nil {
		return nil, err
	}
	var share string
	rows := []any{}
	for {
		delay := 20 * time.Second
		if probe {
			delay = 8 * time.Second
		}
		d.s.mu.Unlock()
		var msg object
		timeout := false
		select {
		case msg = <-ch:
		case <-ctx.Done():
		case <-d.ctx.Done():
		case <-time.After(delay):
			timeout = true
		}
		d.s.mu.Lock()
		if d.jobs[id] != ch || d.s.key == nil || ctx.Err() != nil || d.ctx.Err() != nil {
			return nil, fileError
		}
		if timeout && probe && len(rows) == 0 {
			return nil, nil
		}
		if msg == nil {
			return nil, errors.New("RDP 文件通道没有响应，请检查 Windows 文件插件")
		}
		if op == "" {
			if msg["type"] == "clipboard-files-ready" || msg["type"] == "clipboard-files-list" {
				if msg["success"] == false || msg["generation"] != nil && number(msg["generation"]) != number(req["generation"]) || number(req["generation"]) != d.clipboardGeneration {
					return nil, fileError
				}
				return msg["paths"], nil
			}
			if !flag(msg["success"]) {
				return nil, fileError
			}
			return true, nil
		}
		val := msg["value"]
		if obj(val)["error"] != nil {
			return nil, fileError
		}
		if op != "list" {
			return val, nil
		}
		if share == "" {
			share = str(msg["share"])
		}
		items := list(val)
		if items == nil || len(items) > 16 || len(items)+len(rows) > 50000 || len(share) != 36 || msg["share"] != share {
			return nil, fileError
		}
		for _, it := range items {
			row := obj(it)
			if !windowsName(str(row["name"])) || number(row["size"]) < 0 {
				return nil, fileError
			}
			switch row["kind"] {
			case "file", "directory", "symlink":
			default:
				return nil, fileError
			}
			rows = append(rows, row)
		}
		if sequence != nil && flag(msg["more"]) && d.s.key != nil {
			d.s.emit(d.w, "rdp:file-list-preview", sequence, object{"shareId": share, "items": rows, "rootLabel": str(msg["rootLabel"]), "path": dir})
		}
		if !flag(msg["more"]) {
			return object{"shareId": share, "items": rows, "rootLabel": str(msg["rootLabel"]), "fileEdits": flag(msg["fileEdits"])}, nil
		}
	}
}
func (d *remoteDesktop) rdpFiles(ch string, v object) (any, error) {
	ctx := d.ctx
	if ch == "rdp:file-list" {
		dir := str(v["path"])
		if !validDirectory(dir) {
			return nil, fileError
		}
		result, err := d.exchange(ctx, uniqueID(), object{"op": "list", "path": dir, "previewSequence": v["sequence"]}, flag(v["probe"]))
		if err != nil || result == nil {
			return nil, err
		}
		data := obj(result)
		data["path"] = dir
		d.share = str(data["shareId"])
		d.edits = flag(data["fileEdits"])
		return data, nil
	}
	if d.busy {
		return nil, errors.New("此会话正在处理文件")
	}
	d.busy = true
	defer func() { d.busy = false }()
	if ch == "rdp:file-mutate" {
		action, parent, name := str(v["action"]), str(v["parent"]), str(v["name"])
		share := str(v["share"])
		if share == "" || share != d.share || !validDirectory(parent) || !windowsName(name) || !d.edits && action != "mkdir" {
			return nil, fileError
		}
		dest := path.Join(parent, name)
		req := object{"op": action, "share": share, "path": dest}
		switch action {
		case "delete":
			if !d.s.confirm(d.w, "删除远程项目？", dest+"\n此操作不可撤销，目录仅允许删除空目录。") {
				return false, nil
			}
		case "rename":
			if !windowsName(str(v["newName"])) {
				return nil, fileError
			}
			req["name"] = v["newName"]
		case "mkdir":
		default:
			return nil, invalid
		}
		if share != d.share {
			return nil, fileError
		}
		return d.exchange(ctx, uniqueID(), req, false)
	}
	if ch == "rdp:send-file-plugin" {
		return d.sendPaths([]string{filepath.Join(d.s.root, "rdp", "TermDeskFiles.exe")}, true)
	}
	root := d.s.windows[d.w].roots[str(v["root"])]
	dir := str(v["path"])
	if dir == "" {
		dir = "."
	}
	if root == "" || !filepath.IsLocal(dir) {
		return nil, fileError
	}
	base := filepath.Join(root, dir)
	real, err := filepath.EvalSymlinks(base)
	if err != nil || real != base {
		return nil, fileError
	}
	if ch == "rdp:receive-files" {
		folder, paths, err := d.materialize()
		if err != nil {
			return nil, err
		}
		defer os.RemoveAll(folder)
		for _, src := range paths {
			if err = copyIsolated(src, filepath.Join(base, filepath.Base(src))); err != nil {
				return nil, err
			}
		}
		return true, nil
	}
	names := list(v["names"])
	if len(names) < 1 || len(names) > 64 {
		return nil, fileError
	}
	paths := []string{}
	for _, x := range names {
		if !windowsName(str(x)) {
			return nil, fileError
		}
		paths = append(paths, filepath.Join(base, str(x)))
	}
	if ch == "rdp:send-local-files" {
		return d.sendPaths(paths, false)
	}
	remote := str(v["remoteDir"])
	direction := str(v["direction"])
	if d.share == "" || !validDirectory(remote) || direction != "upload" && direction != "download" {
		return nil, fileError
	}
	local, err := os.OpenRoot(base)
	if err != nil {
		return nil, fileError
	}
	defer local.Close()
	for _, x := range names {
		if err = d.copyFile(local, str(x), path.Join(remote, str(x)), direction == "upload"); err != nil {
			return nil, err
		}
	}
	return true, nil
}
func (d *remoteDesktop) copyFile(root *os.Root, name, remote string, up bool) error {
	share := d.share
	token := uniqueID()
	ask := func(op, id string, fields object) (any, error) {
		if share != d.share {
			return nil, fileError
		}
		fields["share"] = share
		fields["op"] = op
		return d.exchange(d.ctx, id, fields, false)
	}
	op := "read"
	var file *os.File
	var err error
	tmp := ".td-" + uniqueID() + ".part"
	if up {
		op = "write"
		st, err := root.Lstat(name)
		if err != nil || !st.Mode().IsRegular() {
			return fileError
		}
		file, err = root.Open(name)
		if err != nil {
			return fileError
		}
	} else {
		if _, err = root.Lstat(name); !os.IsNotExist(err) {
			return fileError
		}
		file, err = root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return fileError
		}
		defer root.Remove(tmp)
	}
	defer file.Close()
	size, err := ask(op, token, object{"path": remote})
	if err != nil {
		return err
	}
	complete := false
	defer func() {
		if !complete && d.share == share {
			d.send(object{"type": "file-channel", "packet": base64.StdEncoding.EncodeToString(encode(object{"op": "cancel", "id": uniqueID(), "share": share, "token": token}))})
		}
	}()
	if up {
		buf := make([]byte, 8192)
		for {
			n, err := file.Read(buf)
			if n > 0 {
				ok, e := ask("append", uniqueID(), object{"token": token, "data": buf[:n]})
				if e != nil || ok != true {
					return fileError
				}
			}
			if err == io.EOF {
				break
			}
			if err != nil {
				return fileError
			}
		}
	} else {
		if _, ok := size.(float64); !ok || number(size) < 0 {
			return fileError
		}
		for left := number(size); left > 0; {
			v, err := ask("next", uniqueID(), object{"token": token})
			if err != nil {
				return err
			}
			b, err := base64.StdEncoding.DecodeString(str(v))
			if err != nil || len(b) == 0 || len(b) > min(left, 8192) {
				return fileError
			}
			if _, err = file.Write(b); err != nil {
				return fileError
			}
			left -= len(b)
		}
	}
	if _, err = ask("finish", uniqueID(), object{"token": token}); err != nil {
		return err
	}
	complete = true
	if err = file.Close(); err != nil {
		return fileError
	}
	if !up && root.Link(tmp, name) != nil {
		return fileError
	}
	return nil
}
func (d *remoteDesktop) sendPaths(paths []string, plugin bool) (any, error) {
	files := []object{}
	for _, p := range paths {
		st, err := os.Lstat(p)
		if err != nil || st.Mode()&os.ModeSymlink != 0 {
			return nil, fileError
		}
		files = append(files, object{"path": p, "name": filepath.Base(p)})
	}
	if runtime.GOOS == "windows" {
		id := uniqueID()
		if _, err := d.exchange(d.ctx, id, object{"type": "clipboard-set-files", "paths": paths, "request": id, "plugin": plugin}, false); err != nil {
			return nil, err
		}
	} else {
		d.generation++
		if _, err := d.exchange(d.ctx, strconv.Itoa(d.generation), object{"type": "clipboard-set", "generation": d.generation, "plugin": plugin, "files": files}, false); err != nil {
			return nil, err
		}
	}
	action := "paste"
	if plugin {
		action = "paste-plugin"
	}
	if runtime.GOOS == "windows" {
		id := uniqueID()
		return d.exchange(d.ctx, id, object{"type": "key", "action": action, "request": id}, false)
	}
	return nil, d.send(object{"type": "key", "action": action})
}

// The helper can only populate a new private directory. Reject stale
// generations and paths outside that directory before creating any user file.
func (d *remoteDesktop) materialize() (string, []string, error) {
	dir, err := os.MkdirTemp("", "termdesk-clipboard-")
	if err != nil {
		return "", nil, fileError
	}
	dir, err = filepath.EvalSymlinks(dir)
	if err != nil {
		return "", nil, fileError
	}
	ok := false
	defer func() {
		if !ok {
			os.RemoveAll(dir)
		}
	}()
	id := uniqueID()
	req := object{"type": "clipboard-files-request", "requestId": id, "generation": d.clipboardGeneration, "directory": dir}
	if runtime.GOOS == "windows" {
		req = object{"type": "clipboard-files-list", "request": id, "generation": d.clipboardGeneration, "directory": dir}
	}
	result, err := d.exchange(d.ctx, id, req, false)
	paths := []string{}
	if err != nil || len(list(result)) == 0 || len(list(result)) > 64 {
		return "", nil, fileError
	}
	for _, v := range list(result) {
		p := str(v)
		if !filepath.IsAbs(p) || filepath.Dir(p) != dir || !windowsName(filepath.Base(p)) || p != filepath.Clean(p) {
			return "", nil, fileError
		}
		paths = append(paths, p)
	}
	ok = true
	return dir, paths, nil
}
func copyIsolated(src, dst string) error {
	stat, err := os.Lstat(src)
	if err != nil || stat.Mode()&os.ModeSymlink != 0 {
		return fileError
	}
	if stat.IsDir() {
		items, err := os.ReadDir(src)
		if err != nil || os.Mkdir(dst, 0700) != nil {
			return fileError
		}
		for _, item := range items {
			if !windowsName(item.Name()) || copyIsolated(filepath.Join(src, item.Name()), filepath.Join(dst, item.Name())) != nil {
				return fileError
			}
		}
		return nil
	}
	if !stat.Mode().IsRegular() {
		return fileError
	}
	in, err := os.Open(src)
	if err != nil {
		return fileError
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return fileError
	}
	n, err := io.Copy(out, in)
	if out.Close() != nil || err != nil || n != stat.Size() {
		return fileError
	}
	return nil
}
