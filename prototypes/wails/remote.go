package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

type remoteDesktop struct {
	clipboardState
	remoteFiles
	desktopFocused, released, connected bool
	pauseRequest                        string
	clipboard                           bool
	generation                          int
	intent                              time.Time
	s                                   *service
	id, host                            string
	w, port                             int
	ctx                                 context.Context
	stop                                context.CancelFunc
	queue                               chan []byte
	active, visible, focused, blocked   bool
	pending                             int
}

func (s *service) rdpHelper() string {
	name := "termdesk-freerdp"
	if runtime.GOOS == "windows" {
		name = "termdesk-rdp-host.exe"
	}
	return filepath.Join(s.root, "rdp", name)
}
func (s *service) rdpInfo() object {
	platform, backend, kind := "darwin", "FreeRDP", "frames"
	if runtime.GOOS == "windows" {
		platform, backend, kind = "win32", "Microsoft RDP", "native"
	}
	_, err := os.Stat(s.rdpHelper())
	return object{"platform": platform, "backend": backend, "rendering": kind, "available": err == nil, "floatingControls": false}
}
func (d *remoteDesktop) send(v object) error {
	b := encode(v)
	if len(b) > 65536 {
		return invalid
	}
	select {
	case d.queue <- append(b, '\n'):
		return nil
	case <-d.ctx.Done():
		return invalid
	default:
		d.stop()
		return errors.New("RDP 输入队列已满")
	}
}
func (d *remoteDesktop) output(input io.WriteCloser) {
	defer input.Close()
	for {
		select {
		case <-d.ctx.Done():
			return
		case b := <-d.queue:
			_, err := input.Write(b)
			clear(b)
			if err != nil {
				d.stop()
				return
			}
		}
	}
}
func (d *remoteDesktop) certificate(fp string) bool {
	digest := strings.ToLower(strings.ReplaceAll(fp, ":", ""))
	if _, err := hex.DecodeString(digest); err != nil || len(digest) != 64 {
		return false
	}
	const doc = "known-rdp-certificates-v1.json"
	s := d.s
	saved, err := s.read(doc, object{"version": 1, "entries": []any{}})
	if err != nil {
		return false
	}
	items := list(saved["entries"])
	var found object
	for _, x := range items {
		v := obj(x)
		if v["host"] == d.host && number(v["port"]) == d.port {
			found = v
			break
		}
	}
	if found["fingerprint"] == digest {
		return true
	}
	title := "验证 RDP 服务器证书"
	if found != nil {
		title = "RDP 服务器证书发生变化"
	}
	prev := s.db
	if !s.confirm(d.w, title, d.host+":"+strconv.Itoa(d.port)+"\nSHA256: "+fp) || d.ctx.Err() != nil || s.db != prev {
		return false
	}
	if found == nil {
		found = object{"host": d.host, "port": d.port}
		saved["entries"] = append(items, found)
	}
	found["fingerprint"] = digest
	return s.write(doc, saved) == nil
}
func (d *remoteDesktop) receive(out io.Reader) {
	rd := bufio.NewReaderSize(out, 1<<20)
	for {
		var header []byte
		if runtime.GOOS == "windows" {
			line, err := rd.ReadSlice('\n')
			if err != nil {
				return
			}
			header = line
		} else {
			var size uint32
			if binary.Read(rd, binary.BigEndian, &size) != nil || size < 2 || size > 1<<20 {
				return
			}
			header = make([]byte, size)
			if _, err := io.ReadFull(rd, header); err != nil {
				return
			}
		}
		var e object
		if json.Unmarshal(header, &e) != nil {
			return
		}
		n := number(e["bytes"])
		if n < 0 || n > 64<<20 || n != 0 && e["type"] != "frame" {
			return
		}
		if n > 0 {
			data := make([]byte, n)
			if _, err := io.ReadFull(rd, data); err != nil {
				return
			}
			e["data"] = data
		}
		d.s.mu.Lock()
		if d.ctx.Err() == nil {
			d.observe(e)
		}
		d.s.mu.Unlock()
	}
}
func (d *remoteDesktop) pause() {
	if d.pending != 0 {
		d.send(object{"type": "frame-ack", "seq": d.pending})
		d.pending = 0
	}
	d.send(object{"type": "release-input"})
	if runtime.GOOS != "windows" {
		d.send(object{"type": "suspend", "locked": true})
		return
	}
	request := uniqueID()
	d.pauseRequest = request
	d.send(object{"type": "suspend", "locked": true, "request": request})
	time.AfterFunc(2*time.Second, func() {
		d.s.mu.Lock()
		defer d.s.mu.Unlock()
		if d.pauseRequest == request && d.ctx.Err() == nil {
			d.stop()
		}
	})
}
func (d *remoteDesktop) observe(e object) {
	s := d.s
	switch e["type"] {
	case "clipboard-paused":
		if d.pauseRequest == e["request"] {
			d.pauseRequest = ""
		}
		return
	case "desktop-focus":
		d.desktopFocused = flag(e["focused"]) && d.active && d.visible && !d.blocked
		d.syncClipboard()
		return
	case "clipboard-error", "clipboard-paste", "file-channel", "clipboard-files", "clipboard-published", "clipboard-set-files", "clipboard-files-ready", "clipboard-files-list":
		d.reply(e)
		return
	case "clipboard-capabilities":
		s.emit(d.w, "rdp:event", object{"type": "metrics", "id": d.id, "metrics": object{"clipboardText": e["text"], "clipboardFiles": e["files"], "nativeClipboard": e["nativeSync"], "clipboardActive": e["active"]}})
		return
	case "clipboard-text":
		d.remoteOffer(e)
		return
	case "certificate":
		fp := str(e["fingerprint"])
		accept := d.certificate(fp)
		d.send(object{"type": "certificate-decision", "fingerprint": fp, "accept": accept})
		return
	case "frame":
		seq := number(e["seq"])
		if s.key == nil || !d.active || !d.visible || d.blocked {
			d.send(object{"type": "frame-ack", "seq": seq})
			return
		}
		if d.pending != 0 {
			d.stop()
			return
		}
		d.pending = seq
		s.emit(d.w, "rdp:event", object{"type": "frame", "id": d.id, "frame": e})
		return
	case "state":
		d.connected = e["state"] == "connected"
		if e["state"] == "failed" {
			e["state"] = "error"
		}
		if e["state"] == "disconnected" {
			e["state"] = "closed"
		}
		if e["state"] == "error" {
			e["message"] = "远程桌面连接失败，请检查服务器、账号和证书"
		}
	case "input-captured", "input-released", "input-capture-lost":
		d.released = e["type"] == "input-released"
		d.desktopFocused = e["type"] == "input-captured" && flag(e["desktopFocused"])
		d.syncClipboard()
	case "activity", "ready", "metrics", "clipboard-status":
	default:
		return
	}
	e["id"] = d.id
	s.emit(d.w, "rdp:event", e)
}
func (s *service) startRDP(w int, v object) (any, error) {
	h, err := validHost(obj(v["host"]))
	if err != nil {
		return nil, err
	}
	for _, field := range []string{"keyLogin", "smartcard", "credentialId", "passphrase", "keyToken"} {
		if _, ok := v[field]; ok {
			return nil, invalid
		}
	}
	_, provided := v["password"]
	if flag(v["useSaved"]) && (provided || flag(v["remember"])) || !flag(v["useSaved"]) && !provided || len(utf16.Encode([]rune(str(v["password"])))) > 4096 {
		return nil, errors.New("RDP 认证信息无效")
	}
	if number(v["width"]) < 1 || number(v["height"]) < 1 || number(v["width"]) > 8192 || number(v["height"]) > 8192 || number(h["port"]) < 1 || number(h["port"]) > 65535 || str(h["address"]) == "" || h["protocol"] != "rdp" || h["auth"] != "password" || len(s.desktops) >= 4 {
		return nil, invalid
	}
	auth, err := s.credentials(w, h, v)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(s.ctx)
	id := uniqueID()
	d := &remoteDesktop{s: s, id: id, host: strings.ToLower(str(h["address"])), port: number(h["port"]), w: w, ctx: ctx, stop: cancel, queue: make(chan []byte, 128)}
	cmd := exec.CommandContext(ctx, s.rdpHelper())
	hideService(cmd)
	cmd.Dir = filepath.Dir(cmd.Path)
	in, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, invalid
	}
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		cancel()
		in.Close()
		return nil, errors.New("无法启动 RDP 助手")
	}
	s.desktops[id] = d
	go d.output(in)
	go func() {
		d.receive(out)
		cancel()
		cmd.Wait()
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.desktops[id] == d {
			delete(s.desktops, id)
			s.emit(w, "rdp:event", object{"type": "state", "id": id, "state": "closed", "message": "远程桌面已关闭"})
		}
	}()
	geo := s.windows[w].geometry
	handle, _ := strconv.ParseUint(str(geo["handle"]), 10, 64)
	err = d.send(object{"type": "connect", "host": h["address"], "port": h["port"], "username": h["username"], "domain": str(h["domain"]), "password": auth["password"], "width": v["width"], "height": v["height"], "network": "auto", "parentHandle": strconv.FormatUint(handle, 16), "scaleFactor": geo["scale"], "rect": object{"x": 0, "y": 48, "width": 1, "height": 1}, "visible": false, "focused": false})
	return object{"id": id}, err
}
func (s *service) rdp(w int, ch string, p params) (any, error) {
	id := param(p, 0)
	v := arg[object](p, 0)
	if v != nil {
		id = str(v["id"])
	}
	if ch == "rdp:connect" {
		return s.startRDP(w, v)
	}
	if ch == "rdp:activate" || ch == "rdp:obstruct" {
		for _, d := range s.desktops {
			if d.w != w {
				continue
			}
			if ch == "rdp:activate" {
				d.active = id == d.id
			} else {
				d.blocked = arg[bool](p, 0)
				if runtime.GOOS == "windows" {
					d.send(object{"type": "input-blocked", "blocked": d.blocked})
				}
			}
			if !d.active || d.blocked {
				d.visible = false
				d.desktopFocused = false
				d.syncClipboard()
				d.send(object{"type": "release-input"})
				d.send(object{"type": "bounds", "visible": false, "focused": false, "rect": object{"x": 0, "y": 0, "width": 1, "height": 1}})
			}
		}
		return nil, nil
	}
	d := s.desktops[id]
	if d == nil || d.w != w {
		if ch == "rdp:close" || ch == "rdp:bounds" {
			return nil, nil
		}
		return nil, invalid
	}
	switch ch {
	case "rdp:port-script":
		if !d.active || !d.visible {
			return nil, invalid
		}
		port := number(v["port"])
		raw, err := rule("rdpPort", object{"current": d.port, "next": port})
		if err != nil {
			return nil, err
		}
		var script string
		if json.Unmarshal(raw, &script) != nil {
			return nil, invalid
		}
		name := "Set-RdpPort-" + strconv.Itoa(port) + ".ps1"
		var file string
		switch v["delivery"] {
		case "save":
			reply, err := s.ask(w, "save", object{"title": "保存 RDP 端口脚本", "defaultPath": name})
			if err != nil || flag(reply["canceled"]) {
				return false, err
			}
			file = str(reply["filePath"])
		case "send":
			file, err = s.scratch(w, name)
		default:
			return nil, invalid
		}
		if err != nil || !filepath.IsAbs(file) || d.ctx.Err() != nil {
			return nil, invalid
		}
		f, err := os.OpenFile(file, os.O_WRONLY|os.O_EXCL|os.O_CREATE, 0600)
		if err != nil {
			return nil, fileError
		}
		_, err = io.WriteString(f, script)
		if f.Close() != nil || err != nil {
			return nil, fileError
		}
		if v["delivery"] == "send" {
			_, err = d.sendPaths([]string{file}, false)
		}
		return err == nil, err
	case "rdp:file-list", "rdp:file-mutate", "rdp:file-copy", "rdp:send-local-files", "rdp:receive-files", "rdp:send-file-plugin":
		return d.rdpFiles(ch, v)
	case "rdp:bounds":
		d.visible = s.key != nil && d.active && !d.blocked && flag(v["visible"])
		d.focused = d.visible && flag(v["focused"])
		d.syncClipboard()
		geo := s.windows[w].geometry
		rect := obj(v["rect"])
		if rect == nil {
			return nil, invalid
		}
		req := object{"type": "bounds", "rect": rect, "visible": d.visible, "focused": d.focused}
		if runtime.GOOS == "darwin" {
			rect["scaleFactor"] = geo["scale"]
		} else {
			scale, _ := geo["scale"].(float64)
			if scale <= 0 {
				scale = 1
			}
			surface, regions, covered := fitSurface(rect, list(v["overlays"]), scale)
			req["rect"] = surface
			req["overlays"] = regions
			req["focused"] = d.visible
			req["startupCovered"] = !d.connected && covered
			req["displayWidth"] = max(1, min(8192, int(float64(number(rect["width"]))*scale+0.5)))
			req["displayHeight"] = max(1, min(8192, int(float64(number(rect["height"]))*scale+0.5)))
		}
		return nil, d.send(req)
	case "rdp:close":
		d.stop()
		delete(s.desktops, id)
		return nil, nil
	case "rdp:present":
		if seq := number(v["seq"]); seq != 0 && seq == d.pending {
			d.pending = 0
			return nil, d.send(object{"type": "frame-ack", "seq": seq})
		}
		return nil, nil
	case "rdp:release-input":
		d.focused = false
		d.desktopFocused = false
		if runtime.GOOS == "windows" {
			d.released = true
		}
		d.syncClipboard()
		return nil, d.send(object{"type": "release-input"})
	}
	if s.key == nil || !d.active || !d.visible || d.blocked {
		return nil, invalid
	}
	switch ch {
	case "rdp:input":
		if !d.focused || runtime.GOOS == "windows" {
			return nil, invalid
		}
		v["type"] = "input"
		delete(v, "id")
		return nil, d.send(v)
	case "rdp:clipboard":
		if runtime.GOOS == "windows" {
			return nil, errors.New("Windows 远程桌面使用原生剪贴板同步")
		}
		if !d.canClipboard() {
			return nil, invalid
		}
		switch v["action"] {
		case "copy-intent":
			revision, err := d.boardRevision()
			if err != nil {
				return nil, err
			}
			d.intentRevision = revision
			d.intent = time.Now().Add(5 * time.Second)
			return nil, d.send(object{"type": "clipboard-copy-intent"})
		case "to-local":
			if d.hasText {
				return nil, d.writeBoard(object{"text": d.remoteText})
			}
			revision, err := d.boardRevision()
			if err != nil {
				return nil, err
			}
			return nil, d.receiveBoard(revision)
		case "to-remote":
			return nil, d.syncFromLocal(false)
		}
	case "rdp:command":
		if v["action"] == "fullscreen" {
			_, err := s.ask(w, "fullscreen", object{"enabled": !flag(s.windows[w].geometry["fullscreen"])})
			return nil, err
		}
		if v["action"] == "ctrl-alt-del" {
			return nil, d.send(object{"type": "key", "action": "ctrl-alt-del"})
		}
	}
	return nil, unsupported
}

func (d *remoteDesktop) canClipboard() bool {
	win := d.s.windows[d.w]
	return win != nil && d.s.key != nil && d.active && d.visible && !d.blocked && (flag(win.geometry["focused"]) || d.desktopFocused) && !flag(win.geometry["minimized"]) && (d.focused || runtime.GOOS == "windows" && !d.released)
}
func (d *remoteDesktop) syncClipboard() {
	active := d.canClipboard()
	if active == d.clipboard {
		return
	}
	d.clipboard = active
	d.activation++
	d.intent = time.Time{}
	if active && runtime.GOOS == "darwin" {
		go d.pollBoard(d.activation)
	}
	d.send(object{"type": "clipboard-enable", "enabled": active})
}

// Keep the original viewport and display resolution fixed as controls
// appear. Send clipped, viewport-relative device pixels to the native host.
func fitSurface(rect object, overlays []any, scale float64) (object, []object, bool) {
	px := func(v int) int { return int(float64(v)*scale + 0.5) }
	width, height := max(1, min(px(number(rect["width"])), 8192)), max(1, min(px(number(rect["height"])), 8192))
	surface := object{"x": max(0, px(number(rect["x"]))), "y": max(0, px(number(rect["y"]))), "width": width, "height": height}
	regions := []object{}
	covered := false
	for _, v := range overlays {
		box := obj(v)
		x, y, w, h := number(box["x"]), number(box["y"]), number(box["width"]), number(box["height"])
		l, t := max(px(x), 0), max(px(y), 0)
		r, b := min(width, px(x+w)), min(height, px(y+h))
		if l >= r || t >= b {
			continue
		}
		if l == 0 && t == 0 && r == width && b == height || len(regions) >= 64 {
			covered = true
			regions = []object{{"x": 0, "y": 0, "width": width, "height": height}}
			break
		}
		regions = append(regions, object{"x": l, "y": t, "width": r - l, "height": b - t})
	}
	return surface, regions, covered
}
