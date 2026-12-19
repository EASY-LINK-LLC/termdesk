package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

type connection struct {
	parent        *connection
	route         string
	hardwareLogin bool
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
	keyWait         context.Context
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
	for childID, child := range s.sessions {
		if child.parent == c {
			s.closeSSH(childID)
		}
	}
	c.cancel()
	c.flow.Broadcast()
	for _, t := range s.transfers {
		if t.session == id || t.target == id {
			s.cancelTransfer(t)
		}
	}
	c.status("closed", "连接已关闭")
}
func (s *service) sshRequest(w int, ch string, p params) (any, error) {
	id := param(p, 0)
	if ch == "ssh:create" {
		h, err := validHost(arg[object](p, 0))
		if err != nil || h["protocol"] == "serial" || h["protocol"] == "rdp" {
			return nil, ruleOr(err, errors.New("请选择 SSH 主机"))
		}
		if len(s.sessions) >= 128 {
			return nil, errors.New("最多同时保留 128 个 SSH 会话，请先关闭不需要的标签")
		}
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
		if len(p) > 2 && param(p, 2) == "" {
			return nil, invalid
		}
		c, err := s.newSSH(w, id, h, mode, param(p, 2))
		if err != nil {
			return nil, err
		}
		c.flow = sync.NewCond(&s.mu)
		c.cols, c.rows = 100, 30
		c.input = make(chan []byte, 64)
		s.sessions[id] = c
		return id, nil
	}
	c := s.sessions[id]
	if c == nil || c.w != w {
		return nil, errors.New("会话已结束")
	}
	switch ch {
	case "ssh:prepare-jump":
		return c.prepareJump()
	case "ssh:connect":
		if c.state != "" {
			return nil, invalid
		}
		auth, err := s.credentials(w, c.host, arg[object](p, 1))
		if err != nil {
			return nil, err
		}
		c.hardwareLogin = auth["device"] != nil
		c.status("connecting", "正在连接服务器")
		go c.connect(auth)
	case "ssh:close":
		if c.waitingForKey() {
			s.hardware.startCooldown()
		}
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
		pin, valid := arg[any](p, 1).(string)
		if !valid || !c.waitingForKey() {
			return nil, invalid
		}
		if pin == "" {
			s.hardware.startCooldown()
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
		if !c.waitingPin || len(pin) > 63 {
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
	// Serialize native confirmations across windows without blocking lock or cancel.
	s.trustMu.Lock()
	defer s.trustMu.Unlock()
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
	c.status("verifying", "正在校验服务器指纹")
	if old != fp {
		label := address
		if c.parent != nil {
			label = str(c.host["username"]) + "@" + sshAddress(str(c.host["address"]), number(c.host["port"])) + "（经 " + str(c.parent.host["name"]) + "）"
		}
		msg := "首次连接 " + label
		detail := "服务器指纹：\n" + fp
		accept := "信任并连接"
		if old != "" {
			msg = "服务器指纹发生变化：" + label
			accept = "更新信任并连接"
			detail = "原指纹：\n" + old + "\n\n新指纹：\n" + fp
		}
		reply, err := s.ask(c.w, "confirm", object{"title": "确认服务器身份", "message": msg, "detail": detail + "\n\n请通过可信渠道核对指纹。确认后将保存在此设备。", "buttons": []string{"取消", accept}, "defaultId": 0, "cancelId": 0})
		if err != nil || number(reply["response"]) != 1 || c.ctx.Err() != nil {
			return errTrustCancelled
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

var errTrustCancelled = errors.New("已取消服务器身份确认")

func sshDialMessage(err error) string {
	switch networkResult(err, runtime.GOOS) {
	case loginRefused:
		return "连接被拒绝，请检查地址、端口和 SSH 服务"
	case loginDialTimeout:
		return "连接超时，请检查网络和防火墙"
	case loginDNS:
		return "无法解析主机地址"
	case loginUnreachable:
		return "无法到达 SSH 服务器，请检查网络和路由"
	}
	return "SSH 连接失败，请检查网络、认证信息或私钥格式"
}
func sshAddress(host string, port int) string {
	return net.JoinHostPort(strings.Trim(host, "[]"), strconv.Itoa(port))
}

func (c *connection) connect(auth object) {
	s := c.s
	host := str(c.host["address"])
	port := number(c.host["port"])
	address := sshAddress(host, port)
	endpoint := fmt.Sprintf("[%s]:%d", strings.ToLower(str(c.host["address"])), port)
	if c.parent != nil {
		endpoint += " via " + sshAddress(str(c.parent.host["address"]), number(c.parent.host["port"])) + " (" + c.route + ")"
	}
	var pinned []byte
	var progress loginProgress
	cfg := &ssh.ClientConfig{User: str(c.host["username"]), AuthCallback: progress.observe, HostKeyCallback: func(_ string, _ net.Addr, k ssh.PublicKey) error {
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
	var login deviceLogin
	var elevated *elevationAgent
	if device := obj(auth["device"]); device != nil {
		candidates := append([]any{device}, list(auth["backups"])...)
		cfg.Auth = []ssh.AuthMethod{login.auth(c, c.ctx, candidates, &elevated)}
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
	timer := time.AfterFunc(120*time.Second, func() {
		s.mu.Lock()
		state, waiting := c.state, c.waitingForKey()
		s.mu.Unlock()
		switch {
		case waiting:
			c.fail("等待 YubiKey 确认超时，请重试")
		case state == "authenticating":
			c.fail("SSH 认证超时，请检查服务器响应及授权状态")
		case state == "verifying":
			c.fail("等待服务器身份确认超时")
		default:
			c.fail("连接超时，请检查网络和防火墙")
		}
	})
	defer timer.Stop()
	raw, err := c.dial(c.ctx, address)
	if err != nil {
		if c.parent != nil {
			c.fail("上一跳无法连接目标，请检查目标地址、端口和 SSH TCP 转发权限")
		} else {
			c.fail(sshDialMessage(err))
		}
		return
	}
	defer raw.Close()
	stop := context.AfterFunc(c.ctx, func() { raw.Close() })
	defer stop()
	conn, channels, reqs, err := ssh.NewClientConn(raw, address, cfg)
	cfg.Auth = nil
	login.clearPIN()
	if err != nil {
		if errors.Is(err, errTrustCancelled) {
			c.fail(errTrustCancelled.Error())
		} else {
			c.fail(progress.connectionMessage(c.ctx, err, &login, c.hardwareLogin || c.host["auth"] == "key"))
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
		go c.probe(client)
		c.output(out, true)
		session.Wait()
	} else {
		s.mu.Lock()
		if c.ctx.Err() == nil {
			c.status("connected", "SSH 已认证，等待打开 SFTP")
		}
		s.mu.Unlock()
		go c.probe(client)
		client.Wait()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if c.ctx.Err() == nil {
		if c.mode == "terminal" {
			c.status("closed", "远程终端已退出")
		} else {
			c.status("closed", "服务器已结束连接，请重新连接")
		}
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
func (c *connection) probe(client *ssh.Client) {
	out, err := runSSH(c.ctx, client, "if [ -r /etc/os-release ]; then cat /etc/os-release; elif [ -r /usr/lib/os-release ]; then cat /usr/lib/os-release; fi 2>/dev/null; printf '\\n__TERMDESK_UNAME__\\n'; uname -s 2>/dev/null", nil, 16384, 5*time.Second)
	if err != nil {
		return
	}
	s := c.s
	s.mu.Lock()
	defer s.mu.Unlock()
	if c.ctx.Err() != nil || s.key == nil {
		return
	}
	s.runStore(c.w, "detectHost", params{encode(c.host), encode(string(out))})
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
			return nil, errors.New("服务器未提供 SFTP 服务")
		}
		if c.ctx.Err() != nil {
			f.Close()
			return nil, errors.New("SSH 会话已断开")
		}
		c.files = f
		// SFTP can end independently of the shell. Only evict this channel,
		// never retry an ambiguous write or invalidate a later replacement.
		go func() {
			f.Wait()
			c.filesMu.Lock()
			if c.files == f {
				c.files = nil
			}
			c.filesMu.Unlock()
		}()
	}
	return c.files, nil
}
