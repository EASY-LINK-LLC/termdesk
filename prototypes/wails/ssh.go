package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

const (
	maxSessions = 32
	highWater   = 256 << 10
	lowWater    = 128 << 10
	chunkSize   = 32 << 10
)

// SSH peers both write their protocol banners first. Give each side a bounded
// outbound buffer on top of net.Pipe without opening a listening TCP socket.
type bufferedPipe struct {
	net.Conn
	queue chan []byte
	done  chan struct{}
	once  sync.Once
}

func buffered(conn net.Conn) *bufferedPipe {
	p := &bufferedPipe{Conn: conn, queue: make(chan []byte, 8), done: make(chan struct{})}
	go func() {
		defer p.Close()
		for {
			select {
			case <-p.done:
				return
			case data := <-p.queue:
				if _, err := conn.Write(data); err != nil {
					return
				}
			}
		}
	}()
	return p
}
func (p *bufferedPipe) Write(data []byte) (int, error) {
	select {
	case <-p.done:
		return 0, net.ErrClosed
	case p.queue <- append([]byte(nil), data...):
		return len(data), nil
	}
}
func (p *bufferedPipe) Close() error { p.once.Do(func() { close(p.done); p.Conn.Close() }); return nil }

func echoServer(conn net.Conn, key ssh.Signer) {
	defer conn.Close()
	cfg := &ssh.ServerConfig{PasswordCallback: func(c ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
		if c.User() != "lab" || string(password) != "lab" {
			return nil, errors.New("lab authentication failed")
		}
		return nil, nil
	}}
	cfg.AddHostKey(key)
	server, channels, requests, err := ssh.NewServerConn(conn, cfg)
	if err != nil {
		return
	}
	defer server.Close()
	go ssh.DiscardRequests(requests)
	for c := range channels {
		if c.ChannelType() != "session" {
			c.Reject(ssh.UnknownChannelType, "session only")
			continue
		}
		ch, reqs, err := c.Accept()
		if err != nil {
			return
		}
		defer ch.Close()
		for r := range reqs {
			switch r.Type {
			case "pty-req", "window-change":
				r.Reply(true, nil)
			case "shell":
				r.Reply(true, nil)
				go func() {
					defer ch.Close()
					io.WriteString(ch, "TermDesk Lab · SSH 中文回显测试（不执行命令）\r\n")
					io.Copy(ch, ch)
				}()
			default:
				r.Reply(false, nil)
			}
		}
		return
	}
}

type terminal struct {
	id         string
	cols, rows int
	pipe       net.Conn
	session    *ssh.Session
	stdin      io.WriteCloser
	mu         sync.Mutex
	flow       *sync.Cond
	pending    int
	closed     bool
	emit       func(string, any)
}

func newTerminal(id string, emit func(string, any)) *terminal {
	t := &terminal{id: id, cols: 100, rows: 30, emit: emit}
	t.flow = sync.NewCond(&t.mu)
	return t
}
func (t *terminal) connect(password string) error {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		return err
	}
	left, right := net.Pipe()
	t.pipe = buffered(left)
	go echoServer(buffered(right), signer)
	success := false
	defer func() {
		if !success {
			t.close()
		}
	}()
	t.pipe.SetDeadline(time.Now().Add(5 * time.Second))
	conn, ch, req, err := ssh.NewClientConn(t.pipe, "lab.invalid:22", &ssh.ClientConfig{
		User: "lab", Auth: []ssh.AuthMethod{ssh.Password(password)}, HostKeyCallback: ssh.FixedHostKey(signer.PublicKey()),
	})
	if err != nil {
		return errors.New("验证主机仅接受测试口令 lab")
	}
	client := ssh.NewClient(conn, ch, req)
	s, err := client.NewSession()
	if err != nil {
		return err
	}
	t.session = s
	if err = s.RequestPty("xterm-256color", t.rows, t.cols, ssh.TerminalModes{}); err != nil {
		return err
	}
	t.stdin, err = s.StdinPipe()
	if err != nil {
		return err
	}
	s.Stdout = t
	if err = s.Shell(); err != nil {
		return err
	}
	t.pipe.SetDeadline(time.Time{})
	success = true
	return nil
}
func (t *terminal) resize(cols, rows int) error {
	if cols < 1 || rows < 1 || cols > 4096 || rows > 4096 {
		return invalid
	}
	t.cols = cols
	t.rows = rows
	if t.session != nil {
		return t.session.WindowChange(rows, cols)
	}
	return nil
}

// The renderer acknowledges after xterm.write completes. Never buffer
// an unlimited stream behind a busy or hidden webview.
func (t *terminal) Write(data []byte) (int, error) {
	n := 0
	for len(data) > 0 {
		t.mu.Lock()
		if t.pending >= highWater {
			for !t.closed && t.pending >= lowWater {
				t.flow.Wait()
			}
		}
		if t.closed {
			t.mu.Unlock()
			return n, io.ErrClosedPipe
		}
		count := min(len(data), chunkSize, highWater-t.pending)
		t.pending += count
		t.mu.Unlock()
		t.emit("ssh:event", map[string]any{"type": "data", "id": t.id, "data": append([]byte(nil), data[:count]...), "bytes": count})
		data = data[count:]
		n += count
	}
	return n, nil
}
func (t *terminal) ack(n int) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if n < 1 || n > t.pending {
		return invalid
	}
	t.pending -= n
	if t.pending < lowWater {
		t.flow.Broadcast()
	}
	return nil
}
func (t *terminal) close() {
	t.mu.Lock()
	t.closed = true
	t.flow.Broadcast()
	t.mu.Unlock()
	if t.pipe != nil {
		t.pipe.Close()
	}
}
