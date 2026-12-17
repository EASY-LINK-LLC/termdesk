package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestRDPStateAndGeometry(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	win := newWindow()
	win.geometry = object{"focused": true}
	s := &service{ctx: ctx, key: []byte{1}, windows: map[int]*workspaceWindow{1: win}}
	d := &remoteDesktop{s: s, ctx: ctx, stop: cancel, w: 1, id: "demo", active: true, visible: true, focused: true, queue: make(chan []byte, 10)}
	s.desktops = map[string]*remoteDesktop{d.id: d}
	var events []object
	s.event = func(p packet, _ []byte) {
		if p.Event != "rdp:event" {
			return
		}
		var payload []object
		if json.Unmarshal(p.Args, &payload) != nil || len(payload) != 1 {
			t.Fatal("invalid event")
		}
		events = append(events, payload[0])
	}
	d.observe(object{"type": "ready", "version": "3.0", "rendererKind": "frames"})
	d.observe(object{"type": "transport", "actual": "TCP", "udpNegotiated": false})
	d.observe(object{"type": "metrics", "metrics": object{"fps": float64(60), "engine": "untrusted\ntext", "unexpected": "invalid"}})
	d.observe(object{"type": "clipboard-capabilities", "pausedBy": "locked"})
	d.observe(object{"type": "clipboard-progress", "stage": "paste-sent"})
	if len(events) != 5 || obj(events[0]["metrics"])["rendererKind"] != "frames" || obj(events[1]["metrics"])["transport"] != "TCP" || len(obj(events[2]["metrics"])) != 1 || obj(events[3]["metrics"])["clipboardPause"] != "工作区锁定" || obj(events[4]["metrics"])["clipboardProgress"] != "Ctrl+V 已提交给控件" {
		t.Fatal("unexpected RDP diagnostics")
	}
	d.observe(object{"type": "state", "state": "connected"})
	if !d.connected {
		t.Fatal("missing connected state")
	}
	win.geometry["fullscreen"] = true
	d.fullscreenState()
	d.fullscreenState()
	if len(events) != 7 || events[6]["enabled"] != true {
		t.Fatal("duplicate or missing fullscreen transition")
	}
	d.visible = false
	d.fullscreenState()
	if len(events) != 8 || events[7]["enabled"] != false {
		t.Fatal("stale fullscreen state")
	}
	d.observe(object{"type": "error", "code": "authentication-failed", "message": "untrusted"})
	d.end("closed", "native-exit")
	if len(events) != 9 || events[8]["state"] != "error" || events[8]["message"] != "认证失败，请检查账号、域及密码。" || len(s.desktops) != 0 {
		t.Fatal("authentication error overwritten or unsafe")
	}
	for _, code := range []string{"rdp-disconnected-65537", "activex-fatal-0"} {
		if rdpState("error", code)["code"] != code {
			t.Fatal("missing system reason")
		}
	}
	for _, code := range []string{"malformed", "activex-fatal-001", "rdp-disconnected-2147483648"} {
		if rdpState("error", code)["code"] != "native-error" {
			t.Fatal("untrusted native diagnostic")
		}
	}
}

func TestRDPFramesAndInput(t *testing.T) {
	frame := object{"width": 800, "height": 600, "stride": 16, "bytes": 32, "format": "rgba", "seq": 1, "rect": object{"x": 796, "y": 598, "width": 4, "height": 2}}
	if !validRDPFrame(frame) {
		t.Fatal("valid dirty rectangle")
	}
	for k, v := range (object{"seq": 0, "width": 799, "height": 599, "stride": 20, "bytes": 36, "format": "unsupported", "rect": nil}) {
		old := frame[k]
		frame[k] = v
		if validRDPFrame(frame) {
			t.Fatal("accepted invalid frame", k)
		}
		frame[k] = old
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	win := newWindow()
	win.geometry = object{"focused": true}
	s := &service{ctx: ctx, windows: map[int]*workspaceWindow{1: win}}
	d := &remoteDesktop{s: s, w: 1, width: 800, height: 600, ctx: ctx, stop: cancel, focused: true, queue: make(chan []byte, 5)}
	if d.input(object{"kind": "pointer", "x": 800, "y": 2, "flags": 0}) == nil || d.input(object{"kind": "key", "scanCode": 256}) == nil || d.input(object{"kind": "text", "text": "\x00"}) == nil {
		t.Fatal("malformed input accepted")
	}
	if d.input(object{"kind": "pointer", "x": 799, "y": 599, "flags": 0}) != nil {
		t.Fatal("valid pointer rejected")
	}
	win.geometry["focused"] = false
	if d.input(object{"kind": "key", "scanCode": 1}) != nil || len(d.queue) != 1 {
		t.Fatal("forwarded background input")
	}
	d.pending = 1
	s.mu.Lock()
	d.frameTimer = d.deadline(time.Hour, "presenter-timeout")
	if d.ack() != nil || d.ack() != nil || len(d.queue) != 2 || d.frameTimer != nil || d.pending != 0 {
		t.Fatal("frame ACK not idempotent")
	}
	s.mu.Unlock()
}

// Hold the native prompt open while another tab becomes active. The first
// answer cannot authorize a background session or update the trust database.
func TestServiceRDPCertificate(t *testing.T) {
	h := newServiceTest(t)
	h.must("security:setup", uniqueID(), 5)
	s := h.s
	ctx, cancel := context.WithCancel(h.ctx)
	defer cancel()
	d := &remoteDesktop{s: s, ctx: ctx, stop: cancel, w: 1, id: uniqueID(), host: "lab.invalid", port: 3389, queue: make(chan []byte, 32)}
	prompts := make(chan struct{}, 2)
	answers := make(chan int, 2)
	s.mu.Lock()
	s.desktops[d.id] = d
	s.native = func(p packet) (any, error) {
		if p.Native != "confirm" {
			return nil, invalid
		}
		prompts <- struct{}{}
		select {
		case n := <-answers:
			return object{"response": n}, nil
		case <-h.ctx.Done():
			return nil, invalid
		}
	}
	fp := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	d.observe(object{"type": "certificate", "fingerprint": fp})
	s.mu.Unlock()
	select {
	case <-prompts:
		t.Fatal("background certificate prompt")
	case <-time.After(60 * time.Millisecond):
	}
	h.must("rdp:activate", d.id)
	select {
	case <-prompts:
	case <-time.After(time.Second):
		t.Fatal("no foreground confirmation")
	}
	h.must("rdp:activate", nil)
	answers <- 1
	// Re-select and decline. The stale acceptance must not suppress this dialog.
	h.must("rdp:activate", d.id)
	select {
	case <-prompts:
	case <-time.After(2 * time.Second):
		t.Fatal("previous approval accepted")
	}
	answers <- 0
	timeout := time.After(2 * time.Second)
	for {
		select {
		case raw := <-d.queue:
			event := decode[object](t, raw)
			if event["type"] != "certificate-decision" {
				continue
			}
			if event["accept"] != false {
				t.Fatal("applied stale certificate approval")
			}
			h.must("rdp:close", d.id)
			return
		case <-timeout:
			t.Fatal("no certificate decision")
		}
	}
}
