package main

import (
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

// Generated from the original runtime.cjs and protocol.cjs during bundling.
var diagnostics = func() (labels struct {
	Messages, Stages, Pauses map[string]string
	Allowed                  []string
}) {
	raw, err := assets.ReadFile("assets/rdp.json")
	if err != nil || json.Unmarshal(raw, &labels) != nil {
		panic("missing RDP diagnostics")
	}
	return
}()
var metricText = regexp.MustCompile("^[a-zA-Z0-9 ._+:/()-]{0,100}$")

func cleanMetrics(source object) object {
	out := object{}
	for _, name := range []string{"ownedDesktop", "desktopCursorChanged"} {
		if value, ok := source[name].(bool); ok {
			out[name] = value
		}
	}
	for _, name := range diagnostics.Allowed {
		value, present := source[name]
		if !present {
			continue
		}
		switch v := value.(type) {
		case bool, nil:
			out[name] = v
		case float64:
			if math.Abs(v) < 9007199254740991 {
				out[name] = v
			}
		case string:
			if metricText.MatchString(v) {
				out[name] = v
			}
		}
	}
	return out
}

func (d *remoteDesktop) metrics(fields object) {
	d.s.emit(d.w, "rdp:event", object{"id": d.id, "type": "metrics", "metrics": fields})
}

func rdpState(state, code string) object {
	e := object{"type": "state", "state": state}
	if state == "certificate-required" {
		code = state
	}
	msg := diagnostics.Messages[code]
	if msg == "" {
		for _, prefix := range []string{"rdp-disconnected-", "activex-fatal-"} {
			if digits, ok := strings.CutPrefix(code, prefix); ok {
				if n, err := strconv.ParseUint(digits, 10, 31); err == nil && strconv.FormatUint(n, 10) == digits {
					if prefix == "rdp-disconnected-" {
						msg = "RDP 连接已断开（系统代码 " + digits + "）。"
					} else {
						msg = "Windows RDP 控件发生错误（系统代码 " + digits + "）。"
					}
				}
			}
		}
	}
	if msg == "" && state == "error" {
		code = "native-error"
		msg = diagnostics.Messages[code]
	}
	if msg != "" {
		e["code"] = code
		e["message"] = msg
	}
	return e
}

func (d *remoteDesktop) fullscreenState() {
	win := d.s.windows[d.w]
	enabled := win != nil && d.s.key != nil && d.active && d.visible && !d.blocked && flag(win.geometry["fullscreen"]) && !flag(win.geometry["minimized"])
	if d.fullscreen != enabled {
		d.fullscreen = enabled
		d.s.emit(d.w, "rdp:event", object{"id": d.id, "type": "fullscreen", "enabled": enabled})
	}
}

// Restore only fullscreen requested by this session, never a window which
// the user had already put into fullscreen before opening the desktop.
func (d *remoteDesktop) restoreWindow() {
	if !d.enteredFullscreen {
		return
	}
	d.enteredFullscreen = false
	if d.s.windows[d.w] != nil {
		go d.s.native(packet{Window: d.w, Native: "fullscreen", Options: encode(object{"enabled": false})})
	}
}

func (d *remoteDesktop) end(state, code string) {
	if d.s.desktops[d.id] != d {
		return
	}
	delete(d.s.desktops, d.id)
	d.restoreWindow()
	d.visible = false
	d.fullscreenState()
	d.connected = false
	d.cancelFiles()
	d.clearBoard()
	d.stop()
	if d.frameTimer != nil {
		d.frameTimer.Stop()
	}
	if d.connectTimer != nil {
		d.connectTimer.Stop()
	}
	e := rdpState(state, code)
	e["id"] = d.id
	d.s.emit(d.w, "rdp:event", e)
}

func (d *remoteDesktop) deadline(delay time.Duration, code string) *time.Timer {
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		d.s.mu.Lock()
		defer d.s.mu.Unlock()
		if d.ctx.Err() == nil && (timer == d.connectTimer || timer == d.frameTimer) {
			d.end("error", code)
		}
	})
	return timer
}
func (d *remoteDesktop) ack() error {
	if d.pending == 0 {
		return nil
	}
	seq := d.pending
	d.pending = 0
	if d.frameTimer != nil {
		d.frameTimer.Stop()
		d.frameTimer = nil
	}
	return d.send(object{"type": "frame-ack", "seq": seq})
}

func within(v any, min, max int) bool {
	n := number(v)
	return (v == n || v == float64(n)) && n >= min && n <= max
}
func validRDPFrame(e object) bool {
	w, h := number(e["width"]), number(e["height"])
	if !within(e["seq"], 1, 9007199254740991) || !within(e["width"], 1, 8192) || !within(e["height"], 1, 8192) || w*h > 1<<24 || e["format"] != "rgba" {
		return false
	}
	r := obj(e["rect"])
	if !within(r["x"], 0, w-1) || !within(r["y"], 0, h-1) || !within(r["width"], 1, w-number(r["x"])) || !within(r["height"], 1, h-number(r["y"])) {
		return false
	}
	stride := 4 * number(r["width"])
	n := stride * number(r["height"])
	return within(e["stride"], stride, stride) && within(e["bytes"], n, n)
}

func (d *remoteDesktop) input(v object) error {
	if !d.focused || !flag(d.s.windows[d.w].geometry["focused"]) {
		return nil
	}
	now := time.Now().Unix()
	if now != d.second {
		d.second = now
		d.inputCount = 0
	}
	d.inputCount++
	if d.inputCount > 500 {
		d.send(object{"type": "release-input"})
		return invalid
	}
	switch v["kind"] {
	case "text":
		value := str(v["text"])
		if value == "" || len(utf16.Encode([]rune(value))) > 4096 || strings.ContainsRune(value, 0) {
			return invalid
		}
		return d.send(object{"type": "input", "kind": "text", "text": value})
	case "key":
		if !within(v["scanCode"], 1, 255) {
			return invalid
		}
		return d.send(object{"type": "input", "kind": "key", "scanCode": v["scanCode"], "down": flag(v["down"]), "extended": flag(v["extended"])})
	case "pointer":
		if !within(v["x"], 0, d.width-1) || !within(v["y"], 0, d.height-1) || !within(v["flags"], 0, 65535) {
			return invalid
		}
		return d.send(object{"type": "input", "kind": "pointer", "x": v["x"], "y": v["y"], "flags": v["flags"]})
	}
	return invalid
}
