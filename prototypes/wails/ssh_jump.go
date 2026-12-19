package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"strings"
	"time"
)

// A relative endpoint (especially localhost) is meaningful only within this
// authenticated chain. Keep trust and saved host IDs separate from direct SSH.
func (c *connection) childRoute() string {
	h := sha256.New()
	for _, part := range []string{c.route, str(c.host["username"]), strings.ToLower(sshAddress(str(c.host["address"]), number(c.host["port"])))} {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	h.Write(c.hostKey.Marshal())
	return hex.EncodeToString(h.Sum(nil))
}

func (c *connection) dial(ctx context.Context, address string) (net.Conn, error) {
	if c.parent != nil {
		return c.parent.client.DialContext(ctx, "tcp", address)
	}
	return (&net.Dialer{KeepAlive: 15 * time.Second}).DialContext(ctx, "tcp", address)
}

func (s *service) newSSH(w int, id string, h object, mode, via string) (*connection, error) {
	parentCtx := s.ctx
	var parent *connection
	route := ""
	hostID := strings.TrimPrefix(str(h["id"]), "quick-")
	if via != "" {
		parent = s.sessions[via]
		if parent == nil || parent.w != w || parent.mode != "terminal" || parent.state != "connected" || parent.ctx.Err() != nil || parent.client == nil || parent.hostKey == nil || mode != "terminal" {
			return nil, errors.New("上一跳 SSH 会话不可用")
		}
		parentCtx = parent.ctx
		route = parent.childRoute()
		if !strings.HasPrefix(hostID, "jump-"+route+"-") {
			return nil, errors.New("SSH 跳转路径已变化，请从上一台主机重新连接")
		}
	} else if strings.HasPrefix(hostID, "jump-") {
		return nil, errors.New("该主机需要通过原跳板连接，请先登录上一台服务器")
	}
	ctx, cancel := context.WithCancel(parentCtx)
	return &connection{s: s, w: w, id: id, host: h, mode: mode, ctx: ctx, cancel: cancel, parent: parent, route: route}, nil
}

// Called on Enter for a locally typed simple SSH command. Never infer a
// destination from server output. An opaque foreground still owns its input.
func (c *connection) prepareJump() (string, error) {
	s := c.s
	if c.state != "connected" || c.shell == nil || c.hostKey == nil || c.ctx.Err() != nil {
		return "", invalid
	}
	rev := c.revision
	s.mu.Unlock()
	raw, err := c.readAccount(c.ctx, "foreground")
	s.mu.Lock()
	if c.ctx.Err() != nil || c.revision != rev || s.key == nil || s.sessions[c.id] != c {
		return "", errors.New("终端状态已变化，请重新输入跳转命令")
	}
	var uid string
	if err != nil || json.Unmarshal(raw, &uid) != nil || uid == "" || uid == "busy" {
		return "", nil
	}
	if c.capture != nil || c.approval != nil || c.verifying != nil || c.jobs["account"] != nil || c.jobs["softwareInstall"] != nil || c.jobs["apply"] != nil {
		return "", errors.New("请等待当前运维操作完成后再跳转")
	}
	// Cancel the edit line, never send its Enter to the parent shell.
	select {
	case c.input <- []byte{3}:
		c.trackInput("\x03")
	default:
		return "", errors.New("终端输入繁忙，请稍后重试")
	}
	return c.childRoute(), nil
}
