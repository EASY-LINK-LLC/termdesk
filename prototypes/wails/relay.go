package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// Both Windows helpers authenticate their direct parent. Launch them from
// the HWND owner, never from Node. Only the private service can request this.
type helper struct {
	kind   string
	input  io.WriteCloser
	cancel context.CancelFunc
}
type helperPool struct {
	mu     sync.Mutex
	closed bool
	active map[string]*helper
}
type relayStream struct {
	s          *service
	id, stream string
}

func (w relayStream) Write(data []byte) (int, error) {
	if err := w.s.send(map[string]any{"relay": w.id, "stream": w.stream, "data": data}); err != nil {
		return 0, err
	}
	return len(data), nil
}
func (r *helperPool) stop() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	for _, h := range r.active {
		h.cancel()
	}
}

func (s *service) relayCommand(p packet) error {
	var opts struct {
		ID   string
		Data []byte
	}
	denied := errors.New("invalid helper request")
	kind, action, _ := strings.Cut(p.Native, "-")
	if runtime.GOOS != "windows" || (kind != "fido" && kind != "rdphost") || json.Unmarshal(p.Options, &opts) != nil || len(opts.ID) != 36 || len(opts.Data) > 1<<20 {
		return denied
	}
	defer clear(opts.Data)
	r := &s.relay
	r.mu.Lock()
	h := r.active[opts.ID]
	if r.closed {
		r.mu.Unlock()
		return denied
	}
	if action == "start" {
		defer r.mu.Unlock()
		if h != nil || len(r.active) >= 32 {
			return denied
		}
		if kind == "fido" {
			for _, other := range r.active {
				if other.kind == kind {
					return denied
				}
			}
		}
		return s.startHelper(kind, opts.ID)
	}
	r.mu.Unlock()
	if h == nil || h.kind != kind {
		return denied
	}
	switch action {
	case "cancel":
		h.cancel()
		return nil
	case "write":
		_, err := h.input.Write(opts.Data)
		return err
	case "end":
		return h.input.Close()
	}
	return denied
}

// Called under the pool lock. Never accept paths or arguments from a request.
func (s *service) startHelper(kind, id string) error {
	var c *exec.Cmd
	var ctx context.Context
	var cancel context.CancelFunc
	if kind == "fido" {
		ctx, cancel = context.WithTimeout(context.Background(), 3*time.Minute)
		c = exec.CommandContext(ctx, filepath.Join(s.cmd.Dir, "fido2", "termdesk-yubikey.exe"), "--client")
		c.Stderr = relayStream{s, id, "progress"}
	} else {
		ctx, cancel = context.WithCancel(context.Background())
		c = exec.CommandContext(ctx, filepath.Join(s.cmd.Dir, "rdp", "termdesk-rdp-host.exe"))
	}
	hideService(c)
	c.Dir = filepath.Dir(c.Path)
	c.Env = s.cmd.Env
	c.Stdout = relayStream{s, id, "out"}
	in, err := c.StdinPipe()
	if err != nil {
		cancel()
		return err
	}
	if err = c.Start(); err != nil {
		in.Close()
		cancel()
		return err
	}
	r := &s.relay
	if r.active == nil {
		r.active = make(map[string]*helper)
	}
	r.active[id] = &helper{kind, in, cancel}
	go func() {
		err := c.Wait()
		cancel()
		r.mu.Lock()
		delete(r.active, id)
		r.mu.Unlock()
		s.send(map[string]any{"relay": id, "stream": "exit", "ok": err == nil})
	}()
	return nil
}
