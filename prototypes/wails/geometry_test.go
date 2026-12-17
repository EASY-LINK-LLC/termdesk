package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestWindowGeometry(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := make(chan object, 12)
	s := &service{ctx: ctx, windows: map[int]*workspaceWindow{1: newWindow(), 2: newWindow()}, event: func(p packet, _ []byte) {
		if p.Event != "window:geometry" {
			return
		}
		var state []object
		if json.Unmarshal(p.Args, &state) == nil && len(state) == 1 {
			events <- state[0]
		}
	}}
	send := func(action string) {
		t.Helper()
		if err := s.send(object{"window": 1, "lifecycle": action, "geometry": object{"fullscreen": action == "enter-full-screen"}}); err != nil {
			t.Fatal(err)
		}
	}
	expect := func(transition, full bool) {
		t.Helper()
		select {
		case event := <-events:
			if event["transitioning"] != transition || event["fullscreen"] != full {
				t.Fatal("unexpected resize state")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("missing resize state")
		}
	}
	send("resize")
	expect(true, false)
	send("focus")
	expect(true, false)
	send("resize")
	expect(true, false)
	expect(false, false)
	send("begin-full-screen")
	expect(true, false)
	send("enter-full-screen")
	expect(false, true)
	send("resize")
	expect(true, false)
	send("closed")
	select {
	case <-time.After(240 * time.Millisecond):
	case <-events:
		t.Fatal("stale resize callback")
	}
}
