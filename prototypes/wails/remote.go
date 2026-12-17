package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/netip"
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
	bounds object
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
	width, height, inputCount           int
	second                              int64
	connectTimer, frameTimer            *time.Timer
	fullscreen, enteredFullscreen       bool
	certificatePending                  object
	certificateRevision                 int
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
	v := object{"platform": platform, "backend": backend, "rendering": kind, "available": err == nil, "floatingControls": false}
	if err != nil {
		v["reason"] = diagnostics.Messages["backend-unavailable"]
	}
	return v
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

// A background session must not open a native confirmation over the
// selected desktop. Lock and tab changes invalidate an outstanding decision.
func (d *remoteDesktop) requestCertificate() {
	if d.certificatePending == nil {
		return
	}
	// A modal must not block the pipe reader (notably clipboard pause ACKs)
	// or a Wails window-focus callback on the main thread.
	go func() {
		d.s.mu.Lock()
		defer d.s.mu.Unlock()
		d.confirmCertificate()
	}()
}
func (d *remoteDesktop) confirmCertificate() {
	s := d.s
	win := s.windows[d.w]
	if d.certificatePending == nil || win == nil || win.certificateBusy || s.key == nil || !d.active || d.blocked || !flag(win.geometry["focused"]) || d.ctx.Err() != nil {
		return
	}
	win.certificateBusy = true
	revision := d.certificateRevision
	fp := str(d.certificatePending["fingerprint"])
	accept := d.certificate(fp, flag(d.certificatePending["changed"]), revision)
	win.certificateBusy = false
	if d.ctx.Err() == nil && s.key != nil && d.certificateRevision == revision && !d.blocked {
		d.certificatePending = nil
		d.send(object{"type": "certificate-decision", "fingerprint": fp, "accept": accept})
	}
	for _, other := range s.desktops {
		if other.w == d.w && other.certificatePending != nil && other.active && (other != d || revision != d.certificateRevision) {
			other.requestCertificate()
			break
		}
	}
}
func (d *remoteDesktop) certificate(fp string, changed bool, revision int) bool {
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
	title, button := "验证 RDP 服务器证书", "信任并连接"
	note := "核对该指纹后可保存信任；以后此地址和端口使用相同证书时不再询问。"
	if found != nil || changed {
		title, button = "RDP 服务器证书发生变化", "更新信任并连接"
		note = "与已信任的证书不一致，请核对服务器身份后再更新信任。"
	}
	if !s.confirmButton(d.w, title, d.host+":"+strconv.Itoa(d.port)+"\nSHA256: "+fp+"\n"+note, button) || d.ctx.Err() != nil || !d.active || d.blocked || revision != d.certificateRevision {
		return false
	}
	// Re-read after the unlocked native dialog to preserve approvals in other windows.
	previous := found["fingerprint"]
	saved, err = s.read(doc, object{"version": 1, "entries": []any{}})
	if err != nil {
		return false
	}
	items = list(saved["entries"])
	found = nil
	for _, x := range items {
		if v := obj(x); v["host"] == d.host && number(v["port"]) == d.port {
			found = v
			break
		}
	}
	if found["fingerprint"] != previous {
		return found["fingerprint"] == digest
	}
	if found == nil {
		found = object{"host": d.host, "port": d.port}
		saved["entries"] = append(items, found)
	}
	found["fingerprint"] = digest
	return s.write(doc, saved) == nil
}
func (d *remoteDesktop) receive(out io.Reader) bool {
	rd := bufio.NewReaderSize(out, 1<<20)
	for {
		var header []byte
		if runtime.GOOS == "windows" {
			line, err := rd.ReadSlice('\n')
			if err == io.EOF && len(line) == 0 {
				return true
			}
			if err != nil {
				return false
			}
			header = line
		} else {
			var size uint32
			err := binary.Read(rd, binary.BigEndian, &size)
			if err == io.EOF {
				return true
			}
			if err != nil || size < 2 || size > 1<<20 {
				return false
			}
			header = make([]byte, size)
			if _, err := io.ReadFull(rd, header); err != nil {
				return false
			}
		}
		var e object
		if json.Unmarshal(header, &e) != nil {
			return false
		}
		n := number(e["bytes"])
		if n < 0 || n > 64<<20 || n != 0 && e["type"] != "frame" || e["type"] == "frame" && !validRDPFrame(e) {
			return false
		}
		if n > 0 {
			data := make([]byte, n)
			if _, err := io.ReadFull(rd, data); err != nil {
				return false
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
	d.ack()
	d.certificateRevision++
	d.restoreWindow()
	d.fullscreenState()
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
			d.end("error", "clipboard-isolation-failed")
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
	case "clipboard-progress":
		if label, ok := diagnostics.Stages[str(e["stage"])]; ok {
			d.metrics(object{"clipboardProgress": label})
		}
		return
	case "clipboard-capabilities":
		var pause any
		if label, ok := diagnostics.Pauses[str(e["pausedBy"])]; ok && !flag(e["active"]) {
			pause = label
		}
		d.metrics(object{"clipboardText": flag(e["text"]), "clipboardFiles": flag(e["files"]), "nativeClipboard": flag(e["nativeSync"]), "clipboardActive": flag(e["active"]), "clipboardPause": pause})
		return
	case "clipboard-text":
		d.remoteOffer(e)
		return
	case "certificate":
		d.certificatePending = e
		d.certificateRevision++
		d.requestCertificate()
		return
	case "frame":
		if d.pending != 0 {
			d.end("error", "native-protocol-error")
			return
		}
		d.width, d.height = number(e["width"]), number(e["height"])
		d.pending = number(e["seq"])
		if s.key == nil || !d.active || !d.visible || d.blocked {
			d.ack()
			return
		}
		d.frameTimer = d.deadline(8*time.Second, "presenter-timeout")
		s.emit(d.w, "rdp:event", object{"type": "frame", "id": d.id, "frame": e})
		return
	case "error":
		d.end("error", str(e["code"]))
		return
	case "state":
		state := str(e["state"])
		switch state {
		case "failed", "error":
			d.end("error", str(e["code"]))
			return
		case "disconnected", "closed":
			d.end("closed", str(e["code"]))
			return
		case "certificate-required":
			d.end(state, "certificate-required")
			return
		case "connected", "connecting":
		default:
			return
		}
		d.connected = state == "connected"
		if d.connected && d.connectTimer != nil {
			d.connectTimer.Stop()
			d.connectTimer = nil
		}
		e = rdpState(state, str(e["code"]))
	case "input-captured", "input-released", "input-capture-lost":
		if e["type"] == "input-released" {
			d.released = true
		}
		if e["type"] == "input-captured" && d.active && d.visible && !d.blocked {
			d.released = false
			d.desktopFocused = flag(e["desktopFocused"])
		} else {
			d.focused = false
			d.desktopFocused = false
		}
		d.syncClipboard()
		if e["type"] != "input-released" {
			return
		}
		e = object{"type": "input-released"}
	case "activity":
		if !d.canClipboard() {
			return
		}
		s.resetTimer()
		e = object{"type": "activity"}
	case "ready":
		backend, renderer := e["version"], e["rendererKind"]
		if backend == nil {
			backend = "unknown"
		}
		if renderer == nil {
			renderer = e["rendering"]
		}
		if renderer == nil {
			renderer = "unknown"
		}
		d.metrics(cleanMetrics(object{"backendVersion": backend, "rendererKind": renderer}))
		return
	case "transport":
		d.metrics(cleanMetrics(object{"transport": e["actual"], "udpNegotiated": e["udpNegotiated"]}))
		return
	case "metrics":
		fields := obj(e["metrics"])
		if fields == nil {
			fields = e
		}
		d.metrics(cleanMetrics(fields))
		return
	case "clipboard-status":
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
	for _, k := range []string{"useSaved", "remember"} {
		if val, present := v[k]; present {
			if _, valid := val.(bool); !valid {
				return nil, errors.New("RDP 认证信息无效")
			}
		}
	}
	if raw, present := v["password"]; present {
		if _, valid := raw.(string); !valid {
			return nil, errors.New("RDP 认证信息无效")
		}
	}
	_, provided := v["password"]
	if flag(v["useSaved"]) && (provided || flag(v["remember"])) || !flag(v["useSaved"]) && !provided || len(utf16.Encode([]rune(str(v["password"])))) > 4096 {
		return nil, errors.New("RDP 认证信息无效")
	}
	count := 0
	for _, d := range s.desktops {
		if d.w == w {
			count++
		}
	}
	if count >= 4 {
		return nil, errors.New("session-limit")
	}
	if !within(v["width"], 320, 8192) || !within(v["height"], 200, 8192) || number(v["width"])*number(v["height"]) > 1<<24 || number(h["port"]) < 1 || number(h["port"]) > 65535 || str(h["address"]) == "" || h["protocol"] != "rdp" || h["auth"] != "password" {
		return nil, invalid
	}
	auth, err := s.credentials(w, h, v)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(s.ctx)
	id := uniqueID()
	host := strings.TrimSuffix(strings.ToLower(strings.Trim(strings.TrimSpace(str(h["address"])), "[]")), ".")
	if addr, err := netip.ParseAddr(host); err == nil {
		host = addr.String()
	}
	d := &remoteDesktop{s: s, id: id, host: host, width: number(v["width"]), height: number(v["height"]), port: number(h["port"]), w: w, ctx: ctx, stop: cancel, queue: make(chan []byte, 128)}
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
	d.connectTimer = d.deadline(45*time.Second, "connect-timeout")
	go d.output(in)
	go func() {
		clean := d.receive(out)
		cancel()
		cmd.Wait()
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.desktops[id] == d {
			if clean {
				d.end("closed", "native-exit")
			} else {
				d.end("error", "native-protocol-error")
			}
		}
	}()
	geo := s.windows[w].geometry
	handle, _ := strconv.ParseUint(str(geo["handle"]), 10, 64)
	err = d.send(object{"type": "connect", "host": host, "port": h["port"], "username": h["username"], "domain": str(h["domain"]), "password": auth["password"], "width": v["width"], "height": v["height"], "network": "auto", "parentHandle": strconv.FormatUint(handle, 16), "scaleFactor": geo["scale"], "rect": object{"x": 0, "y": 48, "width": 1, "height": 1}, "visible": false, "focused": false})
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
	if ch == "rdp:activate" && id != "" && (s.desktops[id] == nil || s.desktops[id].w != w) {
		return nil, invalid
	}
	if ch == "rdp:activate" || ch == "rdp:obstruct" {
		for _, d := range s.desktops {
			if d.w != w {
				continue
			}
			if ch == "rdp:activate" {
				if d.active && d.id != id {
					d.certificateRevision++
					d.restoreWindow()
				}
				d.active = id == d.id
			} else {
				if !d.blocked && arg[bool](p, 0) {
					d.certificateRevision++
				}
				d.blocked = arg[bool](p, 0)
				if runtime.GOOS == "windows" {
					d.send(object{"type": "input-blocked", "blocked": d.blocked})
				}
			}
			if !d.active || d.blocked {
				d.visible = false
				d.focused = false
				d.ack()
				d.fullscreenState()
				d.desktopFocused = false
				d.syncClipboard()
				d.send(object{"type": "release-input"})
				d.send(object{"type": "bounds", "visible": false, "focused": false, "rect": object{"x": 0, "y": 0, "width": 1, "height": 1}})
			}
		}
		for _, d := range s.desktops {
			if d.w == w && d.active {
				d.requestCertificate()
			}
		}
		return nil, nil
	}
	d := s.desktops[id]
	if d == nil || d.w != w {
		if ch == "rdp:close" || ch == "rdp:bounds" || ch == "rdp:release-input" || ch == "rdp:present" {
			return nil, nil
		}
		return nil, invalid
	}
	switch ch {
	case "rdp:port-script":
		if !d.connected || !d.active || !d.visible {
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
		if !d.connected {
			return nil, errors.New("请先连接 RDP 会话")
		}
		return d.rdpFiles(ch, v)
	case "rdp:bounds":
		d.visible = s.key != nil && d.active && !d.blocked && flag(v["visible"])
		d.focused = d.visible && flag(v["focused"])
		if !d.visible {
			d.ack()
			if !flag(s.windows[w].geometry["minimized"]) {
				d.restoreWindow()
			}
		}
		d.fullscreenState()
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
		d.bounds = req
		return nil, d.send(req)
	case "rdp:close":
		d.end("closed", "")
		return nil, nil
	case "rdp:present":
		if seq := number(v["seq"]); seq != 0 && seq == d.pending {
			return nil, d.ack()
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
		if runtime.GOOS == "windows" {
			return nil, invalid
		}
		return nil, d.input(v)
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
			d.enteredFullscreen = !flag(s.windows[w].geometry["fullscreen"])
			_, err := s.ask(w, "fullscreen", object{"enabled": d.enteredFullscreen})
			if err != nil {
				d.enteredFullscreen = false
			}
			return nil, err
		}
		if v["action"] == "ctrl-alt-del" {
			// Clicking the toolbar may have temporarily blurred the remote canvas.
			if runtime.GOOS == "darwin" && !d.focused && d.bounds != nil {
				d.bounds["focused"] = true
				err := d.send(d.bounds)
				d.bounds["focused"] = false
				if err != nil {
					return nil, err
				}
				defer d.send(d.bounds)
			}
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
