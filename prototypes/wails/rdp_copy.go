package main

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// This operation lives in the same transfer panel as SFTP, but the plugin
// owns one stream per desktop. Do not consume the window's SFTP slots.
type rdpCopy struct {
	d          *remoteDesktop
	ctx        context.Context
	cancel     context.CancelFunc
	root       *os.Root
	upload     bool
	dir, share string
	state      object
	last       time.Time
	count      int
}

func (d *remoteDesktop) copySelection(root *os.Root, dir string, names []any, up bool) (bool, error) {
	ctx, cancel := context.WithCancel(d.ctx)
	defer cancel()
	direction, label := "download", str(names[0])
	if up {
		direction = "upload"
	}
	if len(names) > 1 {
		label += " 等 " + strconv.Itoa(len(names)) + " 项"
	}
	job := &rdpCopy{d: d, ctx: ctx, cancel: cancel, root: root, dir: dir, share: d.share, upload: up,
		state: object{"id": uniqueID(), "session": d.id, "direction": direction, "name": label, "total": 0, "done": 0, "state": "running", "message": "正在准备传输"}}
	d.copyJob = job
	defer func() { d.copyJob = nil }()
	job.publish()
	err := job.walk(".", dir, names, 0)
	switch {
	case ctx.Err() != nil:
		job.state["state"], job.state["message"] = "cancelled", "已取消"
	case err != nil:
		job.state["state"], job.state["message"] = "failed", err.Error()
	default:
		job.state["state"], job.state["message"] = "completed", "传输完成"
	}
	job.publish()
	return job.state["state"] == "completed", nil
}
func (j *rdpCopy) publish() { j.d.s.emit(j.d.w, "files:event", j.state) }
func (j *rdpCopy) progress(remote string, done, total int64) {
	if j.ctx.Err() != nil {
		return
	}
	if done > 0 && done != total && time.Since(j.last) < 100*time.Millisecond {
		return
	}
	j.last = time.Now()
	j.state["name"] = strings.TrimPrefix(remote, strings.TrimRight(j.dir, "/")+"/")
	j.state["message"], j.state["total"], j.state["done"] = "正在传输", total, done
	j.publish()
}
func (j *rdpCopy) active() bool {
	return j.ctx.Err() == nil && j.d.share == j.share && j.d.s.key != nil
}
func (j *rdpCopy) walk(local, remote string, selected []any, depth int) error {
	if !j.active() || depth > 64 {
		return fileError
	}
	entries := map[string]object{}
	var names []any
	if j.upload {
		if selected != nil {
			names = selected
		} else {
			dir, err := j.root.Open(local)
			if err != nil {
				return fileError
			}
			rows, err := dir.ReadDir(50001)
			dir.Close()
			if err != nil && !errors.Is(err, io.EOF) || len(rows) > 50000 {
				return fileError
			}
			for _, item := range rows {
				names = append(names, item.Name())
			}
		}
	} else {
		result, err := j.d.exchange(j.ctx, uniqueID(), object{"op": "list", "path": remote, "share": j.share}, false)
		if err != nil || !j.active() || obj(result)["shareId"] != j.share {
			return fileError
		}
		for _, v := range list(obj(result)["items"]) {
			row := obj(v)
			name := str(row["name"])
			if entries[name] != nil {
				return fileError
			}
			entries[name] = row
			names = append(names, name)
		}
		if selected != nil {
			for _, v := range selected {
				if entries[str(v)] == nil {
					return errors.New("选中的文件已发生变化，请刷新")
				}
			}
			names = selected
		}
	}
	seen := map[string]bool{}
	for _, v := range names {
		j.count++
		name := str(v)
		if !j.active() || j.count > 50000 || !windowsName(name) || seen[strings.ToLower(name)] {
			return fileError
		}
		seen[strings.ToLower(name)] = true
		src, dst := filepath.Join(local, name), path.Join(remote, name)
		if !validDirectory(dst) {
			return fileError
		}
		var dir bool
		var size int64
		if j.upload {
			st, err := j.root.Lstat(src)
			if err != nil || !st.IsDir() && !st.Mode().IsRegular() {
				return fileError
			}
			dir, size = st.IsDir(), st.Size()
		} else {
			row := entries[name]
			if row["kind"] != "file" && row["kind"] != "directory" {
				return fileError
			}
			dir, size = row["kind"] == "directory", int64(number(row["size"]))
		}
		if !dir {
			if err := j.copyFile(src, dst, size); err != nil {
				return err
			}
			continue
		}
		if j.upload {
			ok, err := j.d.exchange(j.ctx, uniqueID(), object{"op": "mkdir", "share": j.share, "path": dst}, false)
			if err != nil || ok != true {
				return fileError
			}
		} else if j.root.Mkdir(src, 0700) != nil {
			return fileError
		}
		if err := j.walk(src, dst, nil, depth+1); err != nil {
			return err
		}
	}
	return nil
}
func (j *rdpCopy) copyFile(name, remote string, expected int64) error {
	d, root, up, share := j.d, j.root, j.upload, j.share
	j.progress(remote, 0, expected)
	token := uniqueID()
	ask := func(op, id string, fields object) (any, error) {
		if !j.active() {
			return nil, fileError
		}
		fields["share"] = share
		fields["op"] = op
		return d.exchange(j.ctx, id, fields, false)
	}
	op := "read"
	var file *os.File
	var err error
	tmp := filepath.Join(filepath.Dir(name), ".td-"+uniqueID()+".part")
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
		current, e := file.Stat()
		if e != nil || !os.SameFile(st, current) || current.Size() != expected {
			file.Close()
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
		var sent int64
		buf := make([]byte, 8192)
		for {
			n, err := file.Read(buf)
			if n > 0 {
				sent += int64(n)
				if sent > expected {
					return fileError
				}
				ok, e := ask("append", uniqueID(), object{"token": token, "data": buf[:n]})
				if e != nil || ok != true {
					return fileError
				}
				j.progress(remote, sent, expected)
			}
			if err == io.EOF {
				if sent != expected {
					return fileError
				}
				break
			}
			if err != nil {
				return fileError
			}
		}
	} else {
		if _, ok := size.(float64); !ok || size != float64(expected) {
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
			j.progress(remote, expected-int64(left), expected)
		}
	}
	if ok, e := ask("finish", uniqueID(), object{"token": token}); e != nil || ok != true || !j.active() {
		return fileError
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
