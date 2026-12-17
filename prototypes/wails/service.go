package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const unavailable = "桌面服务已断开，请退出后重新打开"

type packet struct {
	ID      uint64          `json:"id"`
	Window  int             `json:"window"`
	Event   string          `json:"event"`
	Native  string          `json:"native"`
	Title   string          `json:"title"`
	Args    json.RawMessage `json:"args"`
	Options json.RawMessage `json:"options"`
	Value   json.RawMessage `json:"value"`
	Error   string          `json:"error"`
	Bytes   int             `json:"bytes"`
}
type service struct {
	ssh         sshPool
	relay       helperPool
	cmd         *exec.Cmd
	input       io.WriteCloser
	writer      sync.Mutex
	mu          sync.Mutex
	next        uint64
	calls       map[uint64]chan result
	ready, done chan struct{}
	event       func(packet, []byte)
	native      func(packet) (any, error)
}

func launch(root, profile string, event func(packet, []byte), native func(packet) (any, error)) (*service, error) {
	name := "node"
	if runtime.GOOS == "windows" {
		name = "node.exe"
	}
	cmd := exec.Command(filepath.Join(root, "runtime", name), "--no-warnings", "--no-global-search-paths", filepath.Join(root, "out", "main", "index.mjs"), profile)
	cmd.Dir = root
	// Do not inherit Node injection options, debugger flags or development URLs.
	for _, k := range []string{"HOME", "USER", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "SystemDrive", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "PATH", "SSH_AUTH_SOCK"} {
		if v := os.Getenv(k); v != "" {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
	}
	hideService(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	s := &service{cmd: cmd, input: stdin, ready: make(chan struct{}), done: make(chan struct{}), calls: make(map[uint64]chan result), event: event, native: native}
	go func() {
		s.read(out)
		s.ssh.stop()
		s.relay.stop()
		stdin.Close()
		cmd.Wait()
		close(s.done)
	}()
	return s, nil
}

func (s *service) send(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	s.writer.Lock()
	defer s.writer.Unlock()
	_, err = s.input.Write(append(raw, '\n'))
	return err
}

func (s *service) read(out io.Reader) {
	rd := bufio.NewReaderSize(out, 64<<10)
	var once sync.Once
	for {
		var line []byte
		for {
			part, err := rd.ReadSlice('\n')
			if len(line)+len(part) > 128<<20 {
				s.cmd.Process.Kill()
				return
			}
			line = append(line, part...)
			if err == nil {
				break
			}
			if err != bufio.ErrBufferFull {
				return
			}
		}
		var p packet
		if json.Unmarshal(line, &p) != nil || p.Bytes < 0 || p.Bytes > 64<<20 || p.Bytes != 0 && p.Event != "rdp:event" {
			s.cmd.Process.Kill()
			return
		}
		var frame []byte
		if p.Bytes > 0 {
			frame = make([]byte, p.Bytes)
			if _, err := io.ReadFull(rd, frame); err != nil {
				return
			}
		}
		switch {
		case p.Event != "":
			if p.Event == "ready" && p.Window == 1 {
				once.Do(func() { close(s.ready) })
			}
			s.event(p, frame)
		case strings.HasPrefix(p.Native, "ssh-"):
			s.dispatchSSH(p)
		case p.Native != "":
			go s.respond(p)
		default:
			s.mu.Lock()
			ch := s.calls[p.ID]
			s.mu.Unlock()
			if ch != nil {
				r := result{Error: p.Error}
				if len(p.Value) > 0 {
					r.Value = p.Value
				}
				ch <- r
			}
		}
	}
}
func (s *service) respond(p packet) {
	var value any
	var err error
	if strings.HasPrefix(p.Native, "fido-") || strings.HasPrefix(p.Native, "rdphost-") {
		err = s.relayCommand(p)
	} else {
		value, err = s.native(p)
	}
	reply := map[string]any{"reply": true, "id": p.ID, "value": value}
	if err != nil {
		reply["error"] = "系统操作未完成"
	}
	s.send(reply)
}
func (s *service) wait(ctx context.Context) error {
	select {
	case <-s.ready:
		return nil
	case <-s.done:
		return errors.New(unavailable)
	case <-time.After(15 * time.Second):
		return errors.New("启动桌面服务超时")
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (s *service) request(ctx context.Context, window int, name string, payload string, missing []int) result {
	if len(payload) > 64<<20 || !strings.HasPrefix(payload, "[") || !json.Valid([]byte(payload)) {
		return result{Error: "请求格式无效"}
	}
	s.mu.Lock()
	if len(s.calls) >= 2048 {
		s.mu.Unlock()
		return result{Error: "待处理请求过多"}
	}
	s.next++
	id := s.next
	ch := make(chan result, 1)
	s.calls[id] = ch
	s.mu.Unlock()
	defer func() { s.mu.Lock(); delete(s.calls, id); s.mu.Unlock() }()
	err := s.send(map[string]any{"id": id, "window": window, "channel": name, "args": json.RawMessage(payload), "missing": missing})
	if err != nil {
		return result{Error: unavailable}
	}
	select {
	case r := <-ch:
		return r
	case <-ctx.Done():
		return result{Error: "请求已取消"}
	case <-s.done:
		return result{Error: unavailable}
	}
}
func (s *service) stop() {
	if s == nil {
		return
	}
	go s.send(map[string]bool{"shutdown": true})
	select {
	case <-s.done:
	case <-time.After(6 * time.Second):
		s.cmd.Process.Kill()
	}
}

// A frame is the only binary body. The desktop receives just one framed event
// at a time per session, then acknowledges presentation via rdp:present.
func eventPayload(p packet, frame []byte) json.RawMessage {
	if len(frame) == 0 {
		return p.Args
	}
	var args []struct {
		ID    string                     `json:"id"`
		Type  string                     `json:"type"`
		Frame map[string]json.RawMessage `json:"frame"`
	}
	if json.Unmarshal(p.Args, &args) != nil || len(args) != 1 || args[0].Type != "frame" || args[0].Frame == nil {
		return nil
	}
	args[0].Frame["data"], _ = json.Marshal(frame)
	var buf bytes.Buffer
	if json.NewEncoder(&buf).Encode(args) != nil {
		return nil
	}
	return buf.Bytes()
}
