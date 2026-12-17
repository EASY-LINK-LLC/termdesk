package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/crypto/ssh"
)

// Private service protocol. Renderer calls still pass through the shared
// workspace, ownership, host trust and credential checks in the JS service.
type sshPool struct {
	mu    sync.Mutex
	peers map[string]*sshPeer
}
type sshPeer struct {
	service  *service
	id       string
	ctx      context.Context
	cancel   context.CancelFunc
	approval chan []byte
	mu       sync.Mutex
	client   *ssh.Client
	streams  map[string]*sshStream
}
type sshRequest struct {
	ID, Stream, Host, User, Kind, Command string
	Port, Cols, Rows                      int
	Data                                  []byte
}
type sshStream struct {
	peer     *sshPeer
	id       string
	ctx      context.Context
	cancel   context.CancelFunc
	session  *ssh.Session
	input    io.WriteCloser
	started  chan struct{}
	inflight chan struct{}
}

var errSSH = errors.New("invalid SSH operation")

func (pool *sshPool) stop() {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	for _, peer := range pool.peers {
		peer.cancel()
	}
}

// Register before dispatching async work. A close immediately following a
// connect must also cancel a DNS lookup or a pending fingerprint dialog.
func (s *service) dispatchSSH(p packet) {
	var r sshRequest
	valid := json.Unmarshal(p.Options, &r) == nil && len(r.ID) == 36 && len(r.Data) <= 1<<20
	clear(p.Options)
	pool := &s.ssh
	pool.mu.Lock()
	peer := pool.peers[r.ID]
	if valid && p.Native == "ssh-start" {
		if peer != nil || len(pool.peers) >= 128 || r.Host == "" || r.User == "" || r.Port < 1 || r.Port > 65535 {
			valid = false
		} else {
			ctx, cancel := context.WithCancel(context.Background())
			peer = &sshPeer{
				service: s, id: r.ID, ctx: ctx, cancel: cancel,
				approval: make(chan []byte), streams: make(map[string]*sshStream),
			}
			if pool.peers == nil {
				pool.peers = make(map[string]*sshPeer)
			}
			pool.peers[r.ID] = peer
		}
	}
	pool.mu.Unlock()
	go func() {
		defer clear(r.Data)
		err := errSSH
		if valid && peer != nil {
			err = peer.request(p.Native, r)
		}
		reply := map[string]any{"reply": true, "id": p.ID}
		if err != nil {
			reply["error"] = "SSH 操作未完成"
		}
		s.send(reply)
	}()
}

func (p *sshPeer) send(event, stream string, data any) error {
	return p.service.send(map[string]any{"relay": p.id, "event": event, "stream": stream, "data": data})
}

func (p *sshPeer) run(r sshRequest) {
	defer func() {
		p.cancel()
		pool := &p.service.ssh
		pool.mu.Lock()
		delete(pool.peers, p.id)
		pool.mu.Unlock()
		p.send("closed", "", nil)
	}()
	timer := time.AfterFunc(120*time.Second, p.cancel)
	defer timer.Stop()
	host := r.Host
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = host[1 : len(host)-1]
	}
	address := net.JoinHostPort(host, strconv.Itoa(r.Port))
	dialer := net.Dialer{KeepAlive: 15 * time.Second}
	raw, err := dialer.DialContext(p.ctx, "tcp", address)
	if err != nil {
		code := "connect"
		var dns *net.DNSError
		switch {
		case p.ctx.Err() != nil:
			code = "timeout"
		case errors.As(err, &dns):
			code = "dns"
		case errors.Is(err, syscall.ECONNREFUSED):
			code = "refused"
		}
		p.send("failure", "", code)
		return
	}
	defer raw.Close()
	stop := context.AfterFunc(p.ctx, func() { raw.Close() })
	defer stop()
	var pinned, secret []byte
	defer func() { clear(secret) }()
	cfg := &ssh.ClientConfig{User: r.User, HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
		if pinned != nil {
			if !bytes.Equal(key.Marshal(), pinned) {
				return errSSH
			}
			return nil
		}
		pinned = key.Marshal()
		if err := p.send("verify", "", pinned); err != nil {
			return err
		}
		select {
		case secret = <-p.approval:
			return nil
		case <-p.ctx.Done():
			return errSSH
		}
	}, Auth: []ssh.AuthMethod{ssh.PasswordCallback(func() (string, error) {
		if secret == nil {
			return "", errSSH
		}
		value := string(secret)
		clear(secret)
		secret = nil
		return value, nil
	})}}
	conn, channels, requests, err := ssh.NewClientConn(raw, address, cfg)
	clear(secret)
	secret = nil
	if err != nil {
		code := "connect"
		if pinned != nil {
			code = "auth"
		}
		if p.ctx.Err() != nil {
			code = "timeout"
		}
		p.send("failure", "", code)
		return
	}
	timer.Stop()
	client := ssh.NewClient(conn, channels, requests)
	defer client.Close()
	p.mu.Lock()
	p.client = client
	p.mu.Unlock()
	if p.send("ready", "", string(conn.ServerVersion())) != nil {
		return
	}
	go p.keepalive(client)
	client.Wait()
}

// A negative reply also proves liveness. Bound a stuck request independently
// of the read loop so an unreachable network cannot keep a session forever.
func (p *sshPeer) keepalive(client *ssh.Client) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-p.ctx.Done():
			return
		case <-ticker.C:
			timer := time.AfterFunc(45*time.Second, p.cancel)
			_, _, err := client.SendRequest("keepalive@openssh.com", true, nil)
			timer.Stop()
			if err != nil {
				p.cancel()
				return
			}
		}
	}
}

func (p *sshPeer) request(action string, r sshRequest) error {
	switch action {
	case "ssh-start":
		go p.run(r)
		return nil
	case "ssh-close":
		p.cancel()
		return nil
	case "ssh-approve":
		// Only the verifier owns the copy handed to the handshake.
		secret := bytes.Clone(r.Data)
		select {
		case p.approval <- secret:
			return nil
		case <-p.ctx.Done():
			clear(secret)
			return errSSH
		}
	}
	if len(r.Stream) != 36 {
		return errSSH
	}
	p.mu.Lock()
	stream := p.streams[r.Stream]
	client := p.client
	if action == "ssh-open" && client != nil && stream == nil && len(p.streams) < 32 {
		ctx, cancel := context.WithCancel(p.ctx)
		stream = &sshStream{peer: p, id: r.Stream, ctx: ctx, cancel: cancel, started: make(chan struct{}), inflight: make(chan struct{}, 8)}
		p.streams[r.Stream] = stream
		p.mu.Unlock()
		go stream.run(client, r)
		return nil
	}
	p.mu.Unlock()
	if stream == nil {
		return errSSH
	}
	switch action {
	case "ssh-drop":
		stream.cancel()
		return nil
	case "ssh-ack":
		select {
		case <-stream.inflight:
			return nil
		default:
			return errSSH
		}
	}
	select {
	case <-stream.started:
	case <-stream.ctx.Done():
		return errSSH
	}
	switch action {
	case "ssh-write":
		_, err := stream.input.Write(r.Data)
		return err
	case "ssh-eof":
		return stream.input.Close()
	case "ssh-resize":
		if validSize(r) {
			return stream.session.WindowChange(r.Rows, r.Cols)
		}
	}
	return errSSH
}
func validSize(r sshRequest) bool {
	return r.Rows >= 1 && r.Rows <= 500 && r.Cols >= 2 && r.Cols <= 1000
}

func (st *sshStream) run(client *ssh.Client, r sshRequest) {
	p := st.peer
	code := -1
	defer func() {
		st.cancel()
		p.mu.Lock()
		delete(p.streams, st.id)
		p.mu.Unlock()
		p.send("exit", st.id, code)
	}()
	session, err := client.NewSession()
	if err != nil {
		return
	}
	defer session.Close()
	stop := context.AfterFunc(st.ctx, func() { session.Close() })
	defer stop()
	st.session = session
	st.input, err = session.StdinPipe()
	if err != nil {
		return
	}
	if r.Kind == "sftp" {
		// RequestSubsystem does not start Session's copy goroutines or Wait.
		out, err := session.StdoutPipe()
		if err != nil {
			return
		}
		diagnostics, err := session.StderrPipe()
		if err != nil || session.RequestSubsystem("sftp") != nil || st.ctx.Err() != nil {
			return
		}
		if p.send("opened", st.id, nil) != nil {
			return
		}
		close(st.started)
		go io.Copy(io.Discard, diagnostics)
		_, _ = io.Copy(sshOutput{st, "stdout"}, out)
		return
	}
	session.Stdout = sshOutput{st, "stdout"}
	session.Stderr = sshOutput{st, "stderr"}
	switch r.Kind {
	case "shell":
		if !validSize(r) {
			return
		}
		if session.RequestPty("xterm-256color", r.Rows, r.Cols, ssh.TerminalModes{}) != nil {
			return
		}
		err = session.Shell()
	case "exec":
		if r.Command == "" || len(r.Command) > 1<<20 {
			return
		}
		err = session.Start(r.Command)
	default:
		return
	}
	if err != nil || st.ctx.Err() != nil {
		return
	}
	if p.send("opened", st.id, nil) != nil {
		return
	}
	close(st.started)
	err = session.Wait()
	var exit *ssh.ExitError
	if err == nil {
		code = 0
	} else if errors.As(err, &exit) {
		code = exit.ExitStatus()
	}
}

type sshOutput struct {
	st    *sshStream
	event string
}

func (w sshOutput) Write(data []byte) (int, error) {
	st := w.st
	select {
	case <-st.started:
	case <-st.ctx.Done():
		return 0, io.ErrClosedPipe
	}
	// Eight 32 KiB frames at most, across both streams. Credits come from
	// downstream reads, so paused xterm and SFTP readers cannot grow the pipe.
	written := 0
	for len(data) > 0 {
		part := data[:min(len(data), chunkSize)]
		select {
		case st.inflight <- struct{}{}:
		case <-st.ctx.Done():
			return written, io.ErrClosedPipe
		}
		if err := st.peer.send(w.event, st.id, part); err != nil {
			return written, err
		}
		written += len(part)
		data = data[len(part):]
	}
	return written, nil
}
