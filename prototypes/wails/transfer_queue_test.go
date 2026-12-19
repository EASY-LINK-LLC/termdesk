package main

import (
	"context"
	"io"
	"os"
	"testing"
	"time"
)

func TestFileDiagnostics(t *testing.T) {
	for err, want := range map[error]string{
		os.ErrPermission: "没有权限", os.ErrNotExist: "文件或目录不存在", io.EOF: "SFTP 连接已断开，请重新连接",
	} {
		if got := fileFailure(err).Error(); got != want {
			t.Errorf("want %q, got %q", want, got)
		}
	}
	if _, err := localList(t.TempDir(), "missing"); err == nil || err.Error() != "文件或目录不存在" {
		t.Errorf("missing directory: %v", err)
	}
}

func TestTransferQueue(t *testing.T) {
	s := &service{event: func(packet, []byte) {}, windows: map[int]*workspaceWindow{1: newWindow()}, transfers: map[string]*transfer{}}
	w := s.windows[1]
	release := make(chan struct{})
	for _, id := range []string{"a", "b", "c", "d"} {
		ctx, cancel := context.WithCancel(context.Background())
		task := &transfer{w: 1, state: object{"state": "queued"}, finished: make(chan struct{}), cancel: cancel}
		task.run = func() error {
			select {
			case <-release:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		task.reservation, _ = s.reserve(access{"peer", "/" + id, true})
		s.transfers[id] = task
		w.transferIDs = append(w.transferIDs, id)
	}
	s.mu.Lock()
	s.pump(1)
	for i, id := range w.transferIDs {
		if (s.transfers[id].state["state"] == "running") != (i < 2) {
			t.Error("order or concurrency")
		}
	}
	if _, err := s.reserve(access{"peer", "/c/file", false}); err == nil {
		t.Error("queued path not reserved")
	}
	s.cancelTransfer(s.transfers["c"])
	s.cancelTransfer(s.transfers["c"])
	if s.transfers["c"].state["state"] != "cancelled" || len(s.paths) != 3 {
		t.Error("queued cancellation")
	}
	close(release)
	s.mu.Unlock()
	for _, task := range s.transfers {
		select {
		case <-task.finished:
		case <-time.After(3 * time.Second):
			t.Fatal("stalled")
		}
	}
	if len(s.paths) != 0 || s.transfers["d"].state["state"] != "completed" {
		t.Fatal("queue did not drain")
	}
}

func TestTransferPaths(t *testing.T) {
	s := &service{}
	a, b := &connection{host: fixtureHost(22)}, &connection{host: fixtureHost(22)}
	a.host["address"] = "Host.Example."
	b.host["address"] = "host.example"
	read := remoteAccess(a, "/目录", false)
	if _, err := s.reserve(read); err != nil {
		t.Fatal(err)
	}
	if _, err := s.reserve(remoteAccess(b, "/目录/文件", false)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.reserve(remoteAccess(b, "/目录/文件", true)); err == nil {
		t.Fatal("cross-session overlap")
	}
	if _, err := s.reserve(remoteAccess(b, "/目录2", true)); err != nil {
		t.Fatal("adjacent path")
	}
	if localRelative("a/../b") || localRelative("a\\..\\b") || validName("a\nb") || remotePath("") {
		t.Fatal("invalid path")
	}
}
