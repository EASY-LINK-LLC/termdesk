package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

type connection struct {
	sessionState
	forward         *elevationAgent
	approval        *approval
	namespace       string
	s               *service
	w               int
	id, mode, state string
	host            object
	ctx             context.Context
	cancel          context.CancelFunc
	pin             chan string
	waitingPin      bool
	client          *ssh.Client
	shell           *ssh.Session
	stdin           io.WriteCloser
	cols, rows      int
	flow            *sync.Cond
	pending         int
	filesMu         sync.Mutex
	files           *sftp.Client
	scan            context.CancelFunc
	input           chan []byte
}

func (c *connection) event(event object) { event["id"] = c.id; c.s.emit(c.w, "ssh:event", event) }
func (c *connection) status(state, msg string) {
	c.state = state
	c.event(object{"type": "state", "state": state, "message": msg})
}
func (c *connection) fail(msg string) {
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	if c.ctx.Err() == nil {
		c.status("error", msg)
		c.cancel()
		c.flow.Broadcast()
	}
}
func (s *service) closeSSH(id string) {
	c := s.sessions[id]
	if c == nil {
		return
	}
	delete(s.sessions, id)
	c.cancel()
	c.flow.Broadcast()
	for _, t := range s.transfers {
		if t.session == id || t.target == id {
			t.cancel()
		}
	}
	c.status("closed", "连接已关闭")
}
func (s *service) sshRequest(w int, ch string, p params) (any, error) {
	id := param(p, 0)
	if ch == "ssh:create" {
		h := arg[object](p, 0)
		mode := param(p, 1)
		if mode == "" {
			mode = "terminal"
		}
		count := 0
		for _, conn := range s.sessions {
			if conn.w == w {
				count++
			}
		}
		if str(h["address"]) == "" || str(h["username"]) == "" || number(h["port"]) < 1 || number(h["port"]) > 65535 || mode != "terminal" && mode != "sftp" || count >= 32 {
			return nil, invalid
		}
		id = uniqueID()
		ctx, cancel := context.WithCancel(s.ctx)
		s.sessions[id] = &connection{s: s, w: w, id: id, host: h, mode: mode, ctx: ctx, cancel: cancel, pin: make(chan string, 1), flow: sync.NewCond(&s.mu), cols: 100, rows: 30, input: make(chan []byte, 64)}
		return id, nil
	}
	c := s.sessions[id]
	if c == nil || c.w != w {
		return nil, errors.New("会话已结束")
	}
	switch ch {
	case "ssh:connect":
		if c.state != "" {
			return nil, invalid
		}
		auth, err := s.credentials(w, c.host, arg[object](p, 1))
		if err != nil {
			return nil, err
		}
		c.status("connecting", "正在连接服务器")
		go c.connect(auth)
	case "ssh:close":
		s.closeSSH(id)
	case "ssh:resize":
		cols, rows := arg[int](p, 1), arg[int](p, 2)
		if cols < 2 || cols > 1000 || rows < 1 || rows > 500 {
			return nil, invalid
		}
		c.cols, c.rows = cols, rows
		if c.shell != nil {
			go c.shell.WindowChange(rows, cols)
		}
	case "ssh:write":
		if c.state != "connected" || c.shell == nil || len(param(p, 1)) > 65536 {
			return nil, invalid
		}
		select {
		case c.input <- []byte(param(p, 1)):
			c.trackInput(param(p, 1))
		default:
			return nil, errors.New("输入过多，请稍后重试")
		}
	case "ssh:ack":
		n := arg[int](p, 1)
		if n > 0 && n <= 65536 {
			c.pending = max(0, c.pending-n)
			if c.pending < lowWater {
				c.flow.Broadcast()
			}
		}
	case "ssh:confirm-elevation", "ssh:cancel-elevation":
		return c.answerElevation(param(p, 1), param(p, 2), ch == "ssh:cancel-elevation")
	case "ssh:fido-pin":
		pin := param(p, 1)
		if pin == "" && (c.verifying != nil || c.waitingPin || c.approval != nil && c.approval.owner.device != nil || c.state == "authenticating") {
			if time.Now().After(s.hardware.cooldown) {
				s.hardware.cooldown = time.Now().Add(15 * time.Second)
			}
			if c.approval != nil {
				c.approval.cancel()
			} else if c.verifying != nil {
				c.verifying()
			} else if c.state != "connected" {
				c.cancel()
				c.status("error", "已取消 YubiKey 登录")
			}
			return nil, nil
		}
		if !c.waitingPin || pin == "" || len(pin) > 63 {
			return nil, invalid
		}
		select {
		case c.pin <- pin:
			c.waitingPin = false
		default:
			return nil, invalid
		}
	default:
		return s.operation(c, ch, p)
	}
	return nil, nil
}
func (c *connection) trust(address string, key ssh.PublicKey) error {
	s := c.s
	s.mu.Lock()
	defer s.mu.Unlock()
	if c.ctx.Err() != nil || s.key == nil {
		return locked
	}
	fp := ssh.FingerprintSHA256(key)
	digest := sha256.New()
	digest.Write(key.Marshal())
	digest.Write([]byte{0})
	digest.Write([]byte(str(c.host["username"])))
	c.hostKey = key
	c.namespace = fmt.Sprintf("termdesk-sudo-%x", digest.Sum(nil))
	const file = "known-hosts-v1.json"
	hosts, err := s.read(file, object{})
	if err != nil {
		return err
	}
	old := str(hosts[address])
	if old != fp {
		c.status("verifying", "正在校验服务器指纹")
		msg := "首次连接 " + address
		detail := "服务器指纹：\n" + fp
		if old != "" {
			msg = "服务器指纹发生变化：" + address
			detail = "原指纹：\n" + old + "\n新指纹：\n" + fp
		}
		if !s.confirm(c.w, msg, detail) || c.ctx.Err() != nil {
			return invalid
		}
		hosts, err = s.read(file, object{})
		if err != nil || str(hosts[address]) != old && hosts[address] != fp {
			return invalid
		}
		hosts[address] = fp
		if err = s.write(file, hosts); err != nil {
			return err
		}
	}
	c.status("authenticating", "正在进行身份验证")
	return nil
}
func (c *connection) connect(auth object) {
	s := c.s
	host := strings.Trim(str(c.host["address"]), "[]")
	port := number(c.host["port"])
	address := net.JoinHostPort(host, strconv.Itoa(port))
	endpoint := fmt.Sprintf("[%s]:%d", strings.ToLower(host), port)
	var pinned []byte
	cfg := &ssh.ClientConfig{User: str(c.host["username"]), HostKeyCallback: func(_ string, _ net.Addr, k ssh.PublicKey) error {
		if pinned != nil {
			if bytes.Equal(pinned, k.Marshal()) {
				return nil
			}
			return invalid
		}
		if err := c.trust(endpoint, k); err != nil {
			return err
		}
		pinned = k.Marshal()
		return nil
	}}
	var elevated *elevationAgent
	if device := obj(auth["device"]); device != nil {
		candidates := append([]any{device}, list(auth["backups"])...)
		// PublicKeysCallback runs after the server identity check. Never prompt
		// for a device or a PIN before the host has been accepted.
		cfg.Auth = []ssh.AuthMethod{ssh.PublicKeysCallback(func() ([]ssh.Signer, error) {
			keys, err := c.selectDevice(candidates)
			if err == nil {
				sk := keys[0].(*securitySigner)
				elevated = &elevationAgent{c: c, ctx: c.ctx, pub: sk.pub, device: sk.credential}
			}
			return keys, err
		})}
	} else if c.host["auth"] == "key" {
		key, err := signer(str(auth["privateKey"]), str(auth["passphrase"]))
		if err != nil {
			c.fail("请检查私钥格式和口令")
			return
		}
		if c.mode == "terminal" {
			s.mu.Lock()
			elevated = c.softwareAgent(c.ctx, key.PublicKey(), auth)
			s.mu.Unlock()
		}
		cfg.Auth = []ssh.AuthMethod{ssh.PublicKeys(key)}
	} else {
		pass := []byte(str(auth["password"]))
		cfg.Auth = []ssh.AuthMethod{ssh.PasswordCallback(func() (string, error) { defer clear(pass); return string(pass), nil })}
		defer clear(pass)
	}
	auth = nil
	timer := time.AfterFunc(120*time.Second, func() { c.fail("连接超时") })
	defer timer.Stop()
	raw, err := (&net.Dialer{KeepAlive: 15 * time.Second}).DialContext(c.ctx, "tcp", address)
	if err != nil {
		c.fail("SSH 连接失败，请检查网络和地址")
		return
	}
	defer raw.Close()
	stop := context.AfterFunc(c.ctx, func() { raw.Close() })
	defer stop()
	conn, channels, reqs, err := ssh.NewClientConn(raw, address, cfg)
	cfg.Auth = nil
	if err != nil {
		if pinned == nil {
			c.fail("服务器身份未确认或 SSH 协商失败")
		} else {
			c.fail("认证失败，请检查用户名、密码或私钥")
		}
		return
	}
	timer.Stop()
	client := ssh.NewClient(conn, channels, reqs)
	defer client.Close()
	s.mu.Lock()
	if c.ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	c.client = client
	rows, cols := c.rows, c.cols
	s.mu.Unlock()
	go c.keepalive(client)
	if c.mode == "terminal" {
		session, err := client.NewSession()
		if err != nil {
			c.fail("无法创建终端")
			return
		}
		defer session.Close()
		if elevated != nil {
			s.mu.Lock()
			elevated.ns = c.namespace
			c.forward = elevated
			s.mu.Unlock()
			if agent.ForwardToAgent(client, elevated) != nil || agent.RequestAgentForwarding(session) != nil {
				s.mu.Lock()
				c.forward = nil
				s.mu.Unlock()
			}
		}
		stdin, err := session.StdinPipe()
		if err != nil || session.RequestPty("xterm-256color", rows, cols, ssh.TerminalModes{}) != nil {
			c.fail("无法创建伪终端")
			return
		}
		out, _ := session.StdoutPipe()
		stderr, _ := session.StderrPipe()
		if session.Shell() != nil {
			c.fail("无法打开终端")
			return
		}
		s.mu.Lock()
		if c.ctx.Err() != nil {
			s.mu.Unlock()
			return
		}
		c.shell = session
		c.stdin = stdin
		c.status("connected", "已连接")
		s.mu.Unlock()
		go c.writeInput(stdin)
		go c.output(stderr, false)
		go c.probe(client, endpoint)
		c.output(out, true)
		session.Wait()
	} else {
		s.mu.Lock()
		if c.ctx.Err() == nil {
			c.status("connected", "SSH 已认证，等待打开 SFTP")
		}
		s.mu.Unlock()
		go c.probe(client, endpoint)
		client.Wait()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if c.ctx.Err() == nil {
		c.status("closed", "连接已断开")
		c.cancel()
		c.flow.Broadcast()
	}
}
func (c *connection) keepalive(client *ssh.Client) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.ctx.Done():
			return
		case <-ticker.C:
			timer := time.AfterFunc(45*time.Second, func() { c.fail("SSH 连接超时") })
			_, _, err := client.SendRequest("keepalive@openssh.com", true, nil)
			timer.Stop()
			if err != nil {
				return
			}
		}
	}
}
func (c *connection) output(reader io.Reader, stdout bool) {
	data := make([]byte, chunkSize)
	defer clear(data)
	for {
		n, err := reader.Read(data)
		if n > 0 {
			s := c.s
			s.mu.Lock()
			chunk := data[:n]
			if capture := c.capture; stdout && capture != nil {
				s.mu.Unlock()
				packet := captured{data: chunk, response: make(chan []byte, 1)}
				select {
				case capture.in <- packet:
					select {
					case chunk = <-packet.response:
					case <-capture.done:
						chunk = nil
					case <-c.ctx.Done():
						return
					}
				case <-capture.done:
				case <-c.ctx.Done():
					return
				}
				if len(chunk) == 0 {
					continue
				}
				s.mu.Lock()
			}
			for (s.key == nil || c.pending > highWater) && c.ctx.Err() == nil {
				c.flow.Wait()
			}
			if c.ctx.Err() != nil {
				s.mu.Unlock()
				return
			}
			c.publish(chunk)
			s.mu.Unlock()
		}
		if err != nil {
			return
		}
	}
}
func (c *connection) writeInput(in io.Writer) {
	for {
		select {
		case <-c.ctx.Done():
			return
		case b := <-c.input:
			_, err := in.Write(b)
			clear(b)
			if err != nil {
				c.fail("终端写入失败")
				return
			}
		}
	}
}
func (c *connection) probe(client *ssh.Client, endpoint string) {
	out, err := runSSH(c.ctx, client, "if [ -r /etc/os-release ]; then cat /etc/os-release; elif [ -r /usr/lib/os-release ]; then cat /usr/lib/os-release; fi 2>/dev/null; printf '\\n__TERMDESK_UNAME__\\n'; uname -s 2>/dev/null", nil, 16384, 5*time.Second)
	if err != nil {
		return
	}
	system := ""
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "ID=") {
			switch id := strings.Trim(strings.TrimPrefix(line, "ID="), "\"'"); id {
			case "debian", "ubuntu", "centos", "rocky", "alma":
				system = id
			case "almalinux":
				system = "alma"
			}
		}
	}
	if system == "" && bytes.Contains(out, []byte("__TERMDESK_UNAME__\nLinux")) {
		system = "linux"
	}
	if system == "" {
		return
	}
	s := c.s
	s.mu.Lock()
	defer s.mu.Unlock()
	if c.ctx.Err() != nil {
		return
	}
	doc, err := s.read(systemDoc, object{"version": 1, "systems": object{}})
	systems := obj(doc["systems"])
	if err != nil || systems == nil || systems[endpoint] == system {
		return
	}
	systems[endpoint] = system
	if s.write(systemDoc, doc) == nil {
		s.broadcast("host-systems:changed", object{"revision": time.Now().UnixMilli(), "systems": systems})
	}
}
func (c *connection) sftp() (*sftp.Client, error) {
	c.filesMu.Lock()
	defer c.filesMu.Unlock()
	if c.ctx.Err() != nil {
		return nil, invalid
	}
	if c.files == nil {
		f, err := sftp.NewClient(c.client)
		if err != nil {
			return nil, errors.New("无法打开 SFTP")
		}
		c.files = f
	}
	return c.files, nil
}
