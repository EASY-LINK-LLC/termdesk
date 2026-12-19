package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/pkg/sftp"
)

type transfer struct {
	run             func() error
	reservation     *fileReservation
	finished        chan struct{}
	w               int
	session, target string
	state           object
	cancel          context.CancelFunc
}

var fileError = errors.New("文件操作失败，请检查路径、权限和目标是否已存在")

func sftpStatus(err error) int {
	var status *sftp.StatusError
	switch {
	case errors.As(err, &status):
		return int(status.Code)
	case errors.Is(err, os.ErrNotExist):
		return 2
	case errors.Is(err, os.ErrPermission):
		return 3
	case errors.Is(err, io.EOF) || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE) || errors.Is(err, sftp.ErrSSHFxConnectionLost):
		return 7
	}
	return -1
}
func directoryError(dir string, err error) error {
	reason := "服务器未能读取目录"
	switch code := sftpStatus(err); code {
	case 2:
		reason = "目录不存在"
	case 3:
		reason = "没有列出此目录的权限"
	case 6, 7:
		reason = "SFTP 连接已断开，请重新连接"
	default:
		if code >= 0 {
			reason = fmt.Sprintf("服务器返回 SFTP 状态码 %d", code)
		} else if errors.Is(err, syscall.ENOTDIR) {
			reason = "目标不是目录"
		}
	}
	return fmt.Errorf("无法打开 %s：%s", dir, reason)
}
func fileFailure(err error) error {
	switch sftpStatus(err) {
	case 2:
		return errors.New("文件或目录不存在")
	case 3:
		return errors.New("没有权限")
	case 6, 7:
		return errors.New("SFTP 连接已断开，请重新连接")
	case 8:
		return errors.New("服务器不支持此操作，原文件未被覆盖")
	}
	if errors.Is(err, syscall.ENOSPC) {
		return errors.New("本地磁盘空间不足")
	}
	return fileError
}
func validName(name string) bool { return filepath.IsLocal(name) && validRemoteName(name) }
func validRemoteName(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\x00") && len(utf16.Encode([]rune(name))) <= 255 && strings.IndexFunc(name, func(r rune) bool { return r < 32 }) < 0
}
func localFolder(win *workspaceWindow, root string) (object, error) {
	real, err := filepath.EvalSymlinks(root)
	if err != nil || !filepath.IsAbs(real) {
		return nil, fileError
	}
	info, err := os.Stat(real)
	if err != nil || !info.IsDir() {
		return nil, fileError
	}
	for token, existing := range win.roots {
		if existing == real {
			return object{"token": token, "label": real}, nil
		}
	}
	if len(win.roots) >= 32 {
		return nil, errors.New("本机目录授权已达上限，请重新选择目录")
	}
	id := uniqueID()
	win.roots[id] = real
	return object{"token": id, "label": real}, nil
}
func permissions(mode os.FileMode) string {
	result := []byte(mode.Perm().String())
	switch {
	case mode.IsDir():
		result[0] = 'd'
	case mode&os.ModeSymlink != 0:
		result[0] = 'l'
	case mode&os.ModeNamedPipe != 0:
		result[0] = 'p'
	case mode&os.ModeCharDevice != 0:
		result[0] = 'c'
	case mode&os.ModeDevice != 0:
		result[0] = 'b'
	case mode&os.ModeSocket != 0:
		result[0] = 's'
	case !mode.IsRegular():
		result[0] = '?'
	}
	for i, bit := range []os.FileMode{os.ModeSetuid, os.ModeSetgid, os.ModeSticky} {
		if mode&bit == 0 {
			continue
		}
		j := 3 * (i + 1)
		if result[j] == 'x' {
			result[j] = "sst"[i]
		} else {
			result[j] = "SST"[i]
		}
	}
	return string(result)
}
func listing(dir string, items []os.FileInfo) (object, error) {
	if len(items) > 20000 {
		return nil, errors.New("目录超过 20000 项，请输入更具体的路径")
	}
	out := []object{}
	for _, info := range items {
		if !validRemoteName(info.Name()) || !utf8.ValidString(info.Name()) {
			continue
		}
		kind := "other"
		switch {
		case info.IsDir():
			kind = "directory"
		case info.Mode().IsRegular():
			kind = "file"
		case info.Mode()&os.ModeSymlink != 0:
			kind = "symlink"
		}
		out = append(out, object{"name": info.Name(), "kind": kind, "permissions": permissions(info.Mode()), "modified": info.ModTime().UnixMilli(), "size": info.Size()})
	}
	return object{"path": dir, "items": out}, nil
}
func localList(root, dir string) (object, error) {
	if dir == "" {
		dir = "."
	}
	if !localRelative(dir) {
		return nil, fileError
	}
	r, err := os.OpenRoot(root)
	if err != nil {
		return nil, fileFailure(err)
	}
	defer r.Close()
	f, err := r.Open(dir)
	if err != nil {
		return nil, fileFailure(err)
	}
	defer f.Close()
	items, err := f.Readdir(20001)
	if err != nil && err != io.EOF {
		return nil, fileFailure(err)
	}
	if dir == "." {
		dir = ""
	}
	return listing(dir, items)
}
func (s *service) files(w int, ch string, p params) (any, error) {
	win := s.windows[w]
	a, b := param(p, 0), param(p, 1)
	switch ch {
	case "files:choose", "files:default-local":
		var root string
		var err error
		if ch == "files:choose" {
			root, err = s.choose(w, "选择本地目录", true)
		} else {
			root = s.home
			if root == "" {
				root, err = os.UserHomeDir()
			}
		}
		if root == "" || err != nil {
			return nil, err
		}
		return localFolder(win, root)
	case "files:local":
		return localList(win.roots[a], b)
	case "files:local-ancestor":
		base := win.roots[a]
		n := arg[int](p, 1)
		if base == "" || n < 1 || n > 2048 {
			return nil, fileError
		}
		for range n {
			if filepath.Dir(base) == base {
				return nil, errors.New("本机路径没有更多上级目录")
			}
			base = filepath.Dir(base)
		}
		root, err := localFolder(win, base)
		if err != nil {
			return nil, err
		}
		items, err := localList(base, "")
		return object{"root": root, "listing": items}, err
	case "files:transfers":
		out := []object{}
		for _, id := range win.transferIDs {
			out = append(out, s.transfers[id].state)
		}
		for _, d := range s.desktops {
			if d.w == w && d.copyJob != nil {
				out = append(out, d.copyJob.state)
			}
		}
		return out, nil
	case "files:cancel":
		for _, d := range s.desktops {
			if j := d.copyJob; d.w == w && j != nil && j.state["id"] == a {
				j.cancel()
				j.state["message"] = "正在取消"
				j.publish()
				return nil, nil
			}
		}
		if t := s.transfers[a]; t != nil && t.w == w {
			s.cancelTransfer(t)
		}
		return nil, nil
	case "files:transfer":
		return s.transfer(w, arg[object](p, 0))
	}
	c := s.sessions[a]
	if c == nil || c.w != w || c.state != "connected" {
		return nil, invalid
	}
	if ch == "files:mutate" {
		base, name := param(p, 2), param(p, 3)
		if !remotePath(base) || b != "delete" && !validRemoteName(name) {
			return nil, invalid
		}
		base = path.Clean(base)
		p[2] = encode(base)
		var pending []access
		switch b {
		case "mkdir":
			pending = []access{remoteAccess(c, path.Join(base, name), true)}
		case "rename":
			pending = []access{remoteAccess(c, base, true), remoteAccess(c, path.Join(path.Dir(base), name), true)}
		case "delete":
			pending = []access{remoteAccess(c, base, true)}
		default:
			return nil, invalid
		}
		reservation, err := s.reserve(pending...)
		if err != nil {
			return nil, err
		}
		defer delete(s.paths, reservation)
	} else {
		if !remotePath(b) {
			return nil, invalid
		}
		b = path.Clean(b)
	}
	if ch == "files:open-remote" || ch == "files:preview-text" {
		if win.openReads >= 4 {
			return nil, errors.New("正在读取多个文件，请稍后重试")
		}
		win.openReads++
		defer func() { win.openReads-- }()
	}
	if ch == "files:open-remote" {
		return s.openCopy(c, b, arg[bool](p, 2))
	}
	if ch == "files:mutate" && b != "mkdir" && (path.Clean(param(p, 2)) == "/" || !validRemoteName(path.Base(param(p, 2)))) {
		return nil, fileError
	}
	if ch == "files:chmod" {
		if path.Clean(b) == "/" || !validRemoteName(path.Base(b)) {
			return nil, errors.New("不能修改根目录权限")
		}
		if len(p) != 3 || !bytes.Equal(encode(arg[int](p, 2)), p[2]) || arg[int](p, 2) < 0 || arg[int](p, 2) > 07777 {
			return nil, errors.New("权限必须是 0000–7777 范围内的八进制模式")
		}
	}
	s.mu.Unlock()
	defer s.mu.Lock()
	if c.ctx.Err() != nil {
		return nil, invalid
	}
	fs, err := c.sftp()
	if err != nil {
		return nil, err
	}
	switch ch {
	case "files:remote":
		real, err := fs.RealPath(b)
		if err != nil {
			code := sftpStatus(err)
			if !path.IsAbs(b) || code != 4 && code != 8 {
				return nil, directoryError(b, err)
			}
			real = b
		}
		files, err := fs.ReadDirContext(c.ctx, real)
		if err != nil {
			return nil, directoryError(real, err)
		}
		return listing(path.Clean(real), files)
	case "files:preview-text":
		info, err := fs.Lstat(b)
		if err != nil {
			return nil, fileFailure(err)
		}
		if !info.Mode().IsRegular() {
			return nil, errors.New("仅可预览普通配置文件")
		}
		limit := errors.New("配置文件超过 1 MiB，无法预览")
		if info.Size() < 0 || info.Size() > 1<<20 {
			return nil, limit
		}
		file, err := fs.Open(b)
		if err != nil {
			return nil, fileFailure(err)
		}
		defer file.Close()
		data, err := io.ReadAll(io.LimitReader(file, (1<<20)+1))
		defer clear(data)
		if c.ctx.Err() != nil {
			return nil, errors.New("配置预览已取消")
		}
		if err != nil {
			return nil, fileFailure(err)
		}
		if len(data) > 1<<20 {
			return nil, limit
		}
		if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
			return nil, errors.New("配置文件不是 UTF-8 文本")
		}
		return strings.TrimPrefix(string(data), "\ufeff"), nil
	case "files:mutate":
		base, name := param(p, 2), param(p, 3)
		var info os.FileInfo
		if b != "mkdir" {
			info, err = fs.Lstat(base)
			if err != nil {
				return nil, fileFailure(err)
			}
		}
		switch b {
		case "mkdir":
			err = fs.Mkdir(path.Join(base, name))
		case "rename":
			target := path.Join(path.Dir(base), name)
			if target == base {
				return true, nil
			}
			if _, e := fs.Lstat(target); e == nil {
				return nil, errors.New("目标名称已存在")
			} else if !os.IsNotExist(e) {
				return nil, fileFailure(e)
			}
			err = fs.Rename(base, target)
		case "delete":
			s.mu.Lock()
			approved := s.key != nil && c.ctx.Err() == nil && s.confirm(w, "删除远程项目？", base+"\n此操作不可撤销；目录仅允许删除空目录。")
			s.mu.Unlock()
			if !approved {
				return false, nil
			}
			if info.IsDir() {
				err = fs.RemoveDirectory(base)
			} else {
				err = fs.Remove(base)
			}
		default:
			return nil, invalid
		}
	case "files:chmod":
		m := arg[int](p, 2)
		st, e := fs.Lstat(b)
		if e != nil {
			return nil, fileFailure(e)
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return nil, errors.New("不能修改符号链接权限")
		}
		if !st.Mode().IsRegular() && !st.IsDir() {
			return nil, errors.New("仅支持修改普通文件或目录权限")
		}
		s.mu.Lock()
		approved := s.key != nil && c.ctx.Err() == nil && s.confirm(w, "更改远程权限？", fmt.Sprintf("%s · %s\n%s\n权限：%04o", str(c.host["name"]), str(c.host["address"]), b, m))
		s.mu.Unlock()
		if !approved {
			return false, nil
		}
		current, e := fs.Lstat(b)
		if e != nil {
			return nil, fileFailure(e)
		}
		if st.Mode().Type() != current.Mode().Type() {
			return nil, errors.New("目标类型已变化，请刷新后重试")
		}
		mode := os.FileMode(m & 0777)
		if m&04000 != 0 {
			mode |= os.ModeSetuid
		}
		if m&02000 != 0 {
			mode |= os.ModeSetgid
		}
		if m&01000 != 0 {
			mode |= os.ModeSticky
		}
		err = fs.Chmod(b, mode)
	default:
		return nil, unsupported
	}
	if err != nil {
		return nil, fileFailure(err)
	}
	return true, nil
}
func (s *service) transfer(w int, r object) (any, error) {
	id := uniqueID()
	name, dir := str(r["name"]), str(r["direction"])
	session, target := str(r["session"]), str(r["targetSession"])
	c, d := s.sessions[session], s.sessions[target]
	if !validName(name) || c == nil || c.w != w || c.state != "connected" {
		return nil, invalid
	}
	base := s.windows[w].roots[str(r["root"])]
	if dir == "remote-copy" {
		if d == nil || d.w != w || d.state != "connected" {
			return nil, invalid
		}
	} else if base == "" || dir != "upload" && dir != "download" {
		return nil, invalid
	}
	win := s.windows[w]
	if len(win.transferIDs) >= 200 {
		for i, k := range win.transferIDs {
			old := s.transfers[k]
			if state := old.state["state"]; state != "running" && state != "queued" {
				win.transferIDs = append(win.transferIDs[:i], win.transferIDs[i+1:]...)
				delete(s.transfers, k)
				break
			}
		}
		if len(win.transferIDs) >= 200 {
			return nil, errors.New("传输队列已满")
		}
	}
	reservation, err := s.reserveTransfer(c, d, r, base)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(c.ctx)
	t := &transfer{finished: make(chan struct{}), w: w, session: session, reservation: reservation, cancel: cancel, state: object{"id": id, "session": session, "direction": dir, "name": name, "state": "queued", "done": 0, "total": 0, "message": "等待传输"}}
	if dir == "remote-copy" {
		t.target = target
		t.state["targetSession"] = target
	}
	t.run = func() error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		err := t.copy(ctx, c, d, base, r)
		if err != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}
	s.transfers[id] = t
	win.transferIDs = append(win.transferIDs, id)
	s.emit(w, "files:event", t.state)
	s.pump(w)
	return id, nil
}

type transferFS interface {
	Open(string) (io.ReadCloser, error)
	Create(string) (io.WriteCloser, error)
	Remove(string) error
	Lstat(string) (os.FileInfo, error)
	ReadDir(string) ([]os.FileInfo, error)
	Mkdir(string) error
	Join(string, string) string
	Replace(string, string) error
}
type remoteFS struct{ *sftp.Client }

func (f remoteFS) Open(p string) (io.ReadCloser, error) { return f.Client.Open(p) }
func (f remoteFS) Create(p string) (io.WriteCloser, error) {
	return f.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
}

func (f remoteFS) Join(a, b string) string   { return path.Join(a, b) }
func (f remoteFS) Replace(a, b string) error { return f.PosixRename(a, b) }

type localFS struct{ *os.Root }

func (f localFS) Open(p string) (io.ReadCloser, error) { return f.Root.Open(p) }
func (f localFS) Create(p string) (io.WriteCloser, error) {
	return f.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
}
func (f localFS) ReadDir(dir string) ([]os.FileInfo, error) {
	folder, err := f.Root.Open(dir)
	if err != nil {
		return nil, err
	}
	defer folder.Close()
	return folder.Readdir(-1)
}
func (f localFS) Mkdir(dir string) error    { return f.Root.Mkdir(dir, 0700) }
func (f localFS) Join(a, b string) string   { return filepath.Join(a, b) }
func (f localFS) Replace(a, b string) error { return f.Root.Rename(a, b) }
func (t *transfer) copy(ctx context.Context, c, d *connection, base string, r object) error {
	f, err := c.sftp()
	if err != nil {
		return err
	}
	var from, to transferFS
	var src, dst string
	name := str(r["name"])
	if r["direction"] == "remote-copy" {
		other, err := d.sftp()
		if err != nil {
			return err
		}
		from, to = remoteFS{f}, remoteFS{other}
		src = path.Join(str(r["sourceDir"]), name)
		dst = path.Join(str(r["targetDir"]), name)
	} else {
		root, err := os.OpenRoot(base)
		if err != nil {
			return err
		}
		defer root.Close()
		lname := str(r["localName"])
		if lname == "" {
			lname = name
		}
		if !validName(lname) {
			return invalid
		}
		local := filepath.Join(str(r["localDir"]), lname)
		if !filepath.IsLocal(local) {
			return invalid
		}
		from, to = localFS{root}, remoteFS{f}
		src, dst = local, path.Join(str(r["remoteDir"]), name)
		if r["direction"] == "download" {
			from, to = to, from
			src, dst = dst, src
		}
	}
	if r["direction"] == "remote-copy" && c.route == d.route && strings.EqualFold(str(c.host["address"]), str(d.host["address"])) && c.host["port"] == d.host["port"] && (src == dst || strings.HasPrefix(dst, src+"/")) {
		return fileError
	}
	type item struct {
		src, dst string
		info     os.FileInfo
	}
	var plan []item
	var total int64
	var scan func(string, string, int) error
	scan = func(a, b string, depth int) error {
		if ctx.Err() != nil || depth > 64 || len(plan) >= 50000 {
			return fileError
		}
		info, err := from.Lstat(a)
		if err != nil || !info.Mode().IsRegular() && !info.IsDir() {
			return fileError
		}
		plan = append(plan, item{a, b, info})
		if !info.IsDir() {
			total += info.Size()
			return nil
		}
		children, err := from.ReadDir(a)
		if err != nil {
			return fileError
		}
		for _, child := range children {
			if !validName(child.Name()) {
				return fileError
			}
			if err = scan(from.Join(a, child.Name()), to.Join(b, child.Name()), depth+1); err != nil {
				return err
			}
		}
		return nil
	}
	if err = scan(src, dst, 0); err != nil {
		return err
	}
	var overwrite os.FileInfo
	if st, err := to.Lstat(dst); err == nil {
		if !st.Mode().IsRegular() || plan[0].info.IsDir() {
			return fileError
		}
		title := "覆盖远程文件？"
		if r["direction"] == "download" {
			title = "覆盖本地文件？"
		}
		c.s.mu.Lock()
		for c.s.key == nil && ctx.Err() == nil && c.s.unlockWait != nil {
			wake := c.s.unlockWait
			c.s.mu.Unlock()
			select {
			case <-wake:
			case <-ctx.Done():
			}
			c.s.mu.Lock()
		}
		accepted := ctx.Err() == nil && c.s.key != nil && c.s.confirm(c.w, title, dst)
		c.s.mu.Unlock()
		if !accepted {
			return context.Canceled
		}
		overwrite = st
	}
	var offset int64
	for _, item := range plan {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if item.info.IsDir() {
			if err = to.Mkdir(item.dst); err != nil {
				return err
			}
			continue
		}
		if err = t.copyOne(ctx, c, from, to, item.src, item.dst, item.info, overwrite, offset, total); err != nil {
			return err
		}
		offset += item.info.Size()
	}
	return nil
}
func unchanged(fs transferFS, p string, was os.FileInfo) bool {
	now, err := fs.Lstat(p)
	if err != nil || !now.Mode().IsRegular() || now.Size() != was.Size() || !now.ModTime().Equal(was.ModTime()) {
		return false
	}
	if _, local := fs.(localFS); local {
		return os.SameFile(now, was)
	}
	return true
}
func (t *transfer) copyOne(ctx context.Context, c *connection, from, to transferFS, src, dst string, info, overwrite os.FileInfo, offset, total int64) error {
	if !unchanged(from, src, info) {
		return fileError
	}
	in, err := from.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	target := dst
	if overwrite != nil {
		target = dst + ".td-" + uniqueID() + ".part"
	}
	out, err := to.Create(target)
	if err != nil {
		return err
	}
	done := false
	defer func() {
		if !done {
			out.Close()
			to.Remove(target)
		}
	}()
	buffer := make([]byte, 32768)
	var n int64
	var last time.Time
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		count, err := in.Read(buffer)
		if count > 0 {
			written, e := out.Write(buffer[:count])
			if e != nil || written != count {
				return fileError
			}
			n += int64(count)
		}
		if time.Since(last) > 150*time.Millisecond || n == info.Size() {
			c.s.mu.Lock()
			t.state["state"] = "running"
			t.state["message"] = "传输中"
			t.state["total"] = total
			t.state["done"] = offset + n
			c.s.emit(t.w, "files:event", t.state)
			c.s.mu.Unlock()
			last = time.Now()
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	if n != info.Size() || out.Close() != nil {
		return fileError
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !unchanged(from, src, info) {
		return fileError
	}
	if overwrite != nil {
		if !unchanged(to, dst, overwrite) {
			return fileError
		}
		if err = to.Replace(target, dst); err != nil {
			return fileError
		}
	}
	done = true
	return nil
}

var safeCopyExtension = regexp.MustCompile("^[.][a-zA-Z0-9]{1,16}$")

func (s *service) openCopy(c *connection, remote string, chooseApp bool) (any, error) {
	name := path.Base(remote)
	if !validName(name) {
		return nil, invalid
	}
	var app string
	if chooseApp {
		if runtime.GOOS != "darwin" {
			return nil, errors.New("此平台暂不支持选择打开应用，请使用默认应用打开本地副本")
		}
		r, err := s.ask(c.w, "open", object{"title": "选择打开本地副本的应用", "defaultPath": "/Applications", "properties": []string{"openFile"}, "filters": []object{{"name": "应用程序", "extensions": []string{"app"}}}})
		files := list(r["filePaths"])
		if err != nil || len(files) != 1 {
			return false, err
		}
		app = str(files[0])
		app, err = filepath.EvalSymlinks(app)
		st, statErr := os.Stat(app)
		if err != nil || statErr != nil || !st.IsDir() || !filepath.IsAbs(app) || !strings.HasSuffix(strings.ToLower(app), ".app") {
			return nil, errors.New("请选择本机应用程序")
		}
	}
	win, epoch := s.windows[c.w], s.epoch
	if win.openedCopies >= 32 {
		return nil, errors.New("本次打开的文件副本较多，请关闭应用后重试")
	}
	suffix := filepath.Ext(name)
	if !safeCopyExtension.MatchString(suffix) || suffix == name {
		suffix = ""
	}
	path, err := s.scratch(c.w, "remote-"+uniqueID()+suffix)
	if err != nil {
		return nil, err
	}
	win.openedCopies++
	opened := false
	defer func() {
		if !opened {
			win.openedCopies--
			os.RemoveAll(filepath.Dir(path))
		}
	}()
	s.mu.Unlock()
	err = func() error {
		fs, err := c.sftp()
		if err != nil {
			return err
		}
		st, err := fs.Lstat(remote)
		if err != nil {
			return fileFailure(err)
		}
		if !st.Mode().IsRegular() {
			return errors.New("仅支持打开远程普通文件，不跟随符号链接")
		}
		if st.Size() < 0 || st.Size() > 20<<20 {
			return errors.New("打开文件最大支持 20 MiB，请使用下载")
		}
		file, err := fs.Open(remote)
		if err != nil {
			return fileError
		}
		defer file.Close()
		out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return fileError
		}
		n, err := io.Copy(out, io.LimitReader(file, (20<<20)+1))
		if out.Close() != nil || err != nil || n != st.Size() {
			return fileError
		}
		return nil
	}()
	s.mu.Lock()
	if err != nil {
		return nil, err
	}
	if s.epoch != epoch || s.key == nil || c.ctx.Err() != nil || s.windows[c.w] != win {
		return nil, errors.New("已取消打开远程文件")
	}
	if app != "" {
		ctx, cancel := context.WithTimeout(c.ctx, 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "/usr/bin/open", "-a", app, path)
		if err = cmd.Start(); err == nil {
			s.mu.Unlock()
			err = cmd.Wait()
			s.mu.Lock()
		}
		if err != nil {
			return nil, errors.New("所选应用无法打开本地副本")
		}
	} else {
		_, err = s.ask(c.w, "openPath", object{"path": path})
	}
	opened = err == nil
	return opened, err
}
func (s *service) scratch(w int, name string) (string, error) {
	dir, err := os.MkdirTemp("", "termdesk-copy-")
	if err != nil {
		return "", fileError
	}
	win := s.windows[w]
	win.temp = append(win.temp, dir)
	return filepath.Join(dir, name), nil
}
