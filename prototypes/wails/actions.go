package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"regexp"
	"strings"
	"time"

	"github.com/dop251/goja"
	"golang.org/x/crypto/ssh"
)

type captured struct {
	data     []byte
	response chan []byte
}
type terminalCapture struct {
	in   chan captured
	done chan struct{}
}
type job struct {
	cancel context.CancelFunc
	token  string
}
type sessionState struct {
	line           string
	editing        bool
	inputOwner     *job
	capture        *terminalCapture
	draft          sealed
	accountPending json.RawMessage
	migrated       int
	verifying      context.CancelFunc
	hostKey        ssh.PublicKey
	revision       int
	jobs           map[string]*job
	logs           json.RawMessage
	follow         *job
}

func (c *connection) cancelActions() {
	if c.approval != nil {
		c.approval.cancel()
	}
	if c.follow != nil {
		c.follow.cancel()
		c.follow = nil
	}
	for _, j := range c.jobs {
		j.cancel()
	}
}
func (c *connection) trackInput(data string) {
	if data == "" || data == "\x1b[I" || data == "\x1b[O" {
		return
	}
	c.revision++
	c.line = ""
	c.editing = !strings.ContainsAny(data[len(data)-1:], "\r\n\x03\x04\x1a")
}
func (c *connection) publish(data []byte) {
	c.line += string(data[max(0, len(data)-1024):])
	c.line = c.line[max(strings.LastIndexByte(c.line, '\n')+1, len(c.line)-1024):]
	line := strings.TrimSpace(terminalControl.ReplaceAllString(c.line, ""))
	prompt := !c.editing && c.inputOwner == nil && (bytes.Contains(data, []byte("\x1b[?2004h")) ||
		strings.HasSuffix(line, "#") || strings.HasSuffix(line, "$") || strings.HasSuffix(line, "%"))
	for len(data) > 0 {
		n := min(len(data), chunkSize)
		c.pending += n
		c.event(object{"type": "data", "data": base64.StdEncoding.EncodeToString(data[:n]), "bytes": n, "prompt": prompt && n == len(data)})
		data = data[n:]
	}
}
func taskKey(kind string) string {
	switch kind {
	case "setZoneTarget":
		return "apply"
	case "softwareRemove", "dockerDatabase", "databaseMetrics", "nginxSiteWrite", "nginxSiteRead", "nginxAction", "dockerContainerAction", "supervisorProcessAction", "serviceAction", "writeSupervisorConfig", "updateSupervisorConfig", "applyTuning":
		return "softwareInstall"
	}
	return kind
}
func (c *connection) actions(ch string, p params) (any, error) {
	s := c.s
	var kind string
	if ch == "ssh:operation" {
		kind = param(p, 1)
	} else {
		kind = "account"
	}
	input := arg[object](p, 2)
	if kind == "stopManagedLog" {
		if c.follow != nil && c.follow.token == str(input["token"]) {
			c.follow.cancel()
			c.follow = nil
		}
		return true, nil
	}
	key := taskKey(kind)
	if c.jobs == nil {
		c.jobs = map[string]*job{}
	}
	if prev := c.jobs[key]; prev != nil {
		switch kind {
		case "performance", "unitConfig", "softwareVersions", "softwareInventory":
			prev.cancel()
		default:
			return nil, errors.New("该工具正在执行，请稍后重试")
		}
	}
	if kind == "account" {
		for _, other := range s.sessions {
			if other != c && (other.jobs["account"] != nil || len(other.accountPending) > 0) && other.host["address"] == c.host["address"] && other.host["port"] == c.host["port"] {
				return nil, errors.New("请先完成该服务器的账户操作")
			}
		}
	}
	if kind == "logs" || kind == "supervisorLog" {
		if c.follow != nil {
			c.follow.cancel()
			c.follow = nil
		}
	}
	host := maps.Clone(c.host)
	if c.migrated > 0 {
		host["port"] = c.migrated
	}
	values, missing := p[1:].ruleArgs()
	args := object{"action": "actions", "pending": c.accountPending, "migrated": c.migrated, "actionName": ch, "kind": kind, "host": host, "input": arg[any](p, 2), "params": values, "missing": missing, "logs": c.logs}
	if ch == "ssh:configure-login-account" {
		ids := arg[[]string](p, 2)
		if len(p) < 4 || ids == nil || len(ids) > 512 || len(ids) == 0 && len(list(arg[object](p, 4)["remove"])) == 0 || !bytes.Equal(p[3], encode(arg[bool](p, 3))) {
			return nil, errors.New("请核对当前账户和所选公钥")
		}
		if param(p, 1) != c.host["username"] {
			return nil, errors.New("请在当前 SSH 登录账号的终端配置已有账户")
		}
	}
	ctx, cancel := context.WithCancel(c.ctx)
	defer cancel()
	task := &job{cancel: cancel, token: str(input["token"])}
	c.jobs[key] = task
	if kind == "directories" {
		c.scan = cancel
	}
	revision := c.revision
	s.mu.Unlock()
	raw, err := evaluate("sessionRules", args, func(vm *goja.Runtime) error { return c.actionVM(vm, ctx, revision, task) })
	s.mu.Lock()
	if c.inputOwner == task {
		c.inputOwner = nil
		c.event(object{"type": "terminal-input-lock", "locked": false})
	}
	if c.jobs[key] == task {
		delete(c.jobs, key)
		if kind == "directories" {
			c.scan = nil
		}
	}
	if ctx.Err() != nil {
		if c.ctx.Err() != nil {
			return nil, errors.New("终端已断开，请重新连接")
		}
		return nil, errors.New("操作已取消")
	}
	if err != nil {
		return nil, ruleOr(err, errors.New("操作未能确认完成，请检查终端状态和权限后刷新"))
	}
	var answer struct{ Result, Logs, Pending json.RawMessage }
	if json.Unmarshal(raw, &answer) != nil {
		return nil, invalid
	}
	if ch == "ssh:create-account" || ch == "ssh:retry-account-key" {
		c.accountPending = answer.Pending
	}
	if len(answer.Logs) > 0 {
		c.logs = answer.Logs
	}
	if len(answer.Result) == 0 {
		return nil, nil
	}
	return answer.Result, nil
}

var terminalControl = regexp.MustCompile("\x1b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\x07\x1b]*(?:\x07|\x1b\\\\))")

func (c *connection) actionVM(vm *goja.Runtime, ctx context.Context, revision int, task *job) error {
	s := c.s
	check := func() {
		if ctx.Err() != nil {
			panic(vm.NewGoError(invalid))
		}
	}
	vm.Set("sessionCheck", check)
	c.accountVM(vm, ctx)
	vm.Set("sessionStatus", func() string {
		s.mu.Lock()
		defer s.mu.Unlock()
		return string(encode(object{"state": c.state, "revision": c.revision, "locked": c.inputOwner != nil, "line": c.line, "editing": c.editing}))
	})
	vm.Set("sessionInputLock", func(locked bool) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if locked {
			if c.inputOwner != nil || c.revision != revision || c.editing || len(c.input) != 0 || ctx.Err() != nil || c.state != "connected" || s.key == nil {
				panic(vm.NewGoError(invalid))
			}
			c.inputOwner = task
		} else if c.inputOwner == task {
			c.inputOwner = nil
		} else {
			return
		}
		c.event(object{"type": "terminal-input-lock", "locked": locked})
	})
	vm.Set("sessionTerminal", func(cmd string, ms int, ready func(), step func(string) string) {
		if err := c.terminal(ctx, task, revision, cmd, ms, ready, step); err != nil {
			panic(vm.NewGoError(invalid))
		}
	})
	vm.Set("sessionNamespace", func(user string) string {
		h := sha256.New()
		h.Write(c.hostKey.Marshal())
		h.Write([]byte{0})
		h.Write([]byte(user))
		return fmt.Sprintf("termdesk-sudo-%x", h.Sum(nil))
	})
	vm.Set("sessionEvent", func(raw string) {
		var event object
		if json.Unmarshal([]byte(raw), &event) == nil && ctx.Err() == nil {
			c.event(event)
		}
	})
	vm.Set("stripTerminal", func(v string) string { return terminalControl.ReplaceAllString(v, "") })
	vm.Set("asLatin", func(b64 string) string {
		b, _ := base64.StdEncoding.DecodeString(b64)
		r := make([]rune, len(b))
		for i, v := range b {
			r[i] = rune(v)
		}
		return string(r)
	})
	vm.Set("fromLatin", func(v string) string {
		b := []byte{}
		for _, r := range v {
			b = append(b, byte(r))
		}
		return base64.StdEncoding.EncodeToString(b)
	})
	vm.Set("ipVersion", func(v string) int {
		ip := net.ParseIP(v)
		if ip == nil {
			return 0
		}
		if ip.To4() != nil {
			return 4
		}
		return 6
	})
	vm.Set("sessionRandom", func(n int) string {
		if n != 32 {
			panic(vm.NewGoError(invalid))
		}
		return base64.StdEncoding.EncodeToString(randomBytes(n))
	})
	vm.Set("verifyConnection", func() bool { return c.verifyConnection(ctx) })
	run := func(cmd, input string, limit, ms int, install bool) string {
		check()
		if limit < 1 || limit > 2<<20 || ms < 0 || ms > 1800000 {
			panic(vm.NewGoError(invalid))
		}
		if ms == 0 {
			ms = 1800000
		}
		runCtx, cancel := context.WithTimeout(ctx, time.Duration(ms)*time.Millisecond)
		defer cancel()
		session, err := c.client.NewSession()
		if err != nil {
			panic(vm.NewGoError(invalid))
		}
		defer session.Close()
		stop := context.AfterFunc(runCtx, func() { session.Close() })
		defer stop()
		dst := &boundedOutput{limit: limit}
		session.Stdout = dst
		session.Stderr = io.Discard
		session.Stdin = strings.NewReader(input)
		if install {
			session.Stdout = outputWriter{c, runCtx}
		}
		code := 0
		if err = session.Run(cmd); err != nil {
			var exit *ssh.ExitError
			if !errors.As(err, &exit) {
				panic(vm.NewGoError(invalid))
			}
			code = exit.ExitStatus()
		}
		if runCtx.Err() != nil {
			panic(vm.NewGoError(invalid))
		}
		return string(encode(object{"code": code, "output": strings.TrimRight(dst.String(), " \n\r\t")}))
	}
	vm.Set("sessionRead", func(cmd, input string, limit, ms int) string { return run(cmd, input, limit, ms, false) })
	vm.Set("sessionExec", func(cmd, input string, ms int, install bool) string { return run(cmd, input, 2<<20, ms, install) })
	vm.Set("sessionFollow", func(program, source string) bool { return c.followLog(ctx, task.token, program, source) })
	return nil
}

type outputWriter struct {
	c   *connection
	ctx context.Context
}

func (w outputWriter) Write(p []byte) (int, error) {
	if w.ctx.Err() != nil {
		return 0, invalid
	}
	w.c.event(object{"type": "software-install-output", "text": string(p)})
	return len(p), nil
}

// Check the same host key on a fresh transport, before acknowledging a
// firewall change. Stop at host verification without sending credentials.
func (c *connection) verifyConnection(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	c.s.mu.Lock()
	port := number(c.host["port"])
	if c.migrated > 0 {
		port = c.migrated
	}
	c.s.mu.Unlock()
	addr := sshAddress(str(c.host["address"]), port)
	raw, err := c.dial(ctx, addr)
	if err != nil {
		return false
	}
	defer raw.Close()
	stop := context.AfterFunc(ctx, func() { raw.Close() })
	defer stop()
	ok := false
	conn, _, _, _ := ssh.NewClientConn(raw, addr, &ssh.ClientConfig{User: str(c.host["username"]), HostKeyCallback: func(_ string, _ net.Addr, k ssh.PublicKey) error {
		ok = bytes.Equal(k.Marshal(), c.hostKey.Marshal())
		return invalid
	}})
	if conn != nil {
		conn.Close()
	}
	return ok && ctx.Err() == nil
}

// Feed the original marker parser on its VM goroutine. Hide only tagged
// output, and keep the foreground PTY separate from background exec streams.
func (c *connection) terminal(ctx context.Context, task *job, rev int, cmd string, ms int, ready func(), step func(string) string) error {
	if ms <= 0 || ms > 1800000 || len(cmd) > 65536 {
		return invalid
	}
	s := c.s
	cap := &terminalCapture{in: make(chan captured), done: make(chan struct{})}
	s.mu.Lock()
	if c.inputOwner != task || c.capture != nil || c.revision != rev || c.editing || ctx.Err() != nil || c.state != "connected" || s.key == nil {
		s.mu.Unlock()
		return invalid
	}
	c.capture = cap
	c.line = ""
	select {
	case c.input <- []byte(cmd):
	default:
		c.capture = nil
		s.mu.Unlock()
		return invalid
	}
	s.mu.Unlock()
	complete := false
	defer func() {
		s.mu.Lock()
		if c.capture == cap {
			c.capture = nil
		}
		if !complete && c.ctx.Err() == nil {
			c.cancel()
			c.flow.Broadcast()
		}
		close(cap.done)
		s.mu.Unlock()
	}()
	ready()
	timer := time.NewTimer(time.Duration(ms) * time.Millisecond)
	defer timer.Stop()
	for {
		select {
		case <-timer.C:
			return invalid
		case <-c.ctx.Done():
			return invalid
		case packet := <-cap.in:
			text := step(base64.StdEncoding.EncodeToString(packet.data))
			var result struct {
				Data []byte
				Done bool
			}
			if json.Unmarshal([]byte(text), &result) != nil {
				return invalid
			}
			if result.Done {
				c.s.mu.Lock()
				if c.capture == cap {
					c.capture = nil
				}
				c.s.mu.Unlock()
			}
			packet.response <- result.Data
			if result.Done {
				complete = true
				return nil
			}
		}
	}
}

var logToken = regexp.MustCompile("^[a-f0-9-]{36}$")

func (c *connection) followLog(parent context.Context, token, program, source string) bool {
	if parent.Err() != nil || !logToken.MatchString(token) || strings.Contains(program, "'") {
		return false
	}
	ctx, cancel := context.WithCancel(c.ctx)
	watch := &job{cancel: cancel, token: token}
	c.s.mu.Lock()
	if c.follow != nil {
		c.follow.cancel()
	}
	c.follow = watch
	c.s.mu.Unlock()
	started := make(chan bool, 1)
	go func() {
		defer cancel()
		live := false
		defer func() {
			c.s.mu.Lock()
			defer c.s.mu.Unlock()
			if c.follow == watch {
				c.follow = nil
				if live && ctx.Err() == nil {
					c.event(object{"type": "managed-log", "token": token})
				}
			}
			if !live {
				started <- false
			}
		}()
		stream, err := c.client.NewSession()
		if err != nil {
			return
		}
		defer stream.Close()
		stop := context.AfterFunc(ctx, func() { stream.Close() })
		defer stop()
		stdin, err := stream.StdinPipe()
		if err != nil {
			return
		}
		defer stdin.Close()
		stdout, err := stream.StdoutPipe()
		if err != nil {
			return
		}
		if stream.Start("exec python3 -I -c '"+program+"'") != nil {
			return
		}
		if _, err = io.WriteString(stdin, source+"\n"); err != nil {
			return
		}
		var first [1]byte
		if _, err = io.ReadFull(stdout, first[:]); err != nil || first[0] != '1' {
			return
		}
		live = true
		started <- true
		data := make([]byte, 32768)
		for {
			n, err := stdout.Read(data)
			if n > 0 && ctx.Err() == nil {
				c.event(object{"type": "managed-log", "token": token, "text": string(data[:n])})
			}
			if err != nil {
				return
			}
		}
	}()
	select {
	case ok := <-started:
		return ok
	case <-parent.Done():
	case <-time.After(8 * time.Second):
	}
	cancel()
	return false
}
