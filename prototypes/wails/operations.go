package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path"
	"strings"
	"time"

	"github.com/dop251/goja"
	"golang.org/x/crypto/ssh"
)

type boundedOutput struct {
	bytes.Buffer
	limit int
}

func (b *boundedOutput) Write(p []byte) (int, error) {
	if b.Len()+len(p) > b.limit {
		return 0, invalid
	}
	return b.Buffer.Write(p)
}
func runSSH(ctx context.Context, client *ssh.Client, cmd string, input []byte, limit int, timeout time.Duration) ([]byte, error) {
	session, err := client.NewSession()
	if err != nil {
		return nil, err
	}
	defer session.Close()
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { session.Close() })
	defer stop()
	dst := &boundedOutput{limit: limit}
	session.Stdout = dst
	session.Stderr = io.Discard
	session.Stdin = bytes.NewReader(input)
	err = session.Run(cmd)
	if ctx.Err() != nil {
		return nil, invalid
	}
	return dst.Bytes(), err
}
func (s *service) operation(c *connection, ch string, p params) (any, error) {
	if c.state != "connected" {
		return nil, errors.New("请先连接 SSH 会话")
	}
	if ch == "ssh:cancel-scan" {
		if c.scan != nil {
			c.scan()
		}
		return nil, nil
	}
	if ch == "ssh:create-account" || ch == "ssh:retry-account-key" || ch == "ssh:operation" || ch == "ssh:terminal-account-root" || ch == "ssh:root-policy" || ch == "ssh:list-linux-users" || ch == "ssh:remove-linux-user" || ch == "ssh:configure-login-account" || ch == "ssh:enable-account-su" {
		if c.mode != "terminal" {
			return nil, errors.New("请先连接 SSH 终端")
		}
		return c.actions(ch, p)
	}
	ctx, cancel := context.WithCancel(c.ctx)
	defer cancel()
	s.mu.Unlock()
	defer s.mu.Lock()
	switch ch {
	case "ssh:history":
		failure := errors.New("无法读取命令历史，请检查连接与权限")
		fs, err := c.sftp()
		if err != nil {
			return nil, failure
		}
		home, err := fs.RealPath(".")
		if err != nil {
			return nil, failure
		}
		result := []string{}
		seen := map[string]bool{}
		for _, name := range []string{".bash_history", ".zsh_history"} {
			file := path.Join(home, name)
			info, err := fs.Lstat(file)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return nil, failure
			}
			if !info.Mode().IsRegular() {
				continue
			}
			f, err := fs.Open(file)
			if err != nil {
				return nil, failure
			}
			current, err := f.Stat()
			if err != nil || !current.Mode().IsRegular() || current.Size() < 0 {
				f.Close()
				return nil, failure
			}
			start := max(0, current.Size()-(256<<10))
			buf := make([]byte, min(current.Size(), 256<<10))
			n, err := f.ReadAt(buf, start)
			f.Close()
			if err != nil && err != io.EOF {
				clear(buf)
				return nil, failure
			}
			raw, err := rule("history", object{"text": string(buf[:n]), "truncated": start > 0})
			clear(buf)
			if err != nil {
				return nil, err
			}
			var lines []string
			json.Unmarshal(raw, &lines)
			for _, line := range lines {
				if !seen[line] && len(result) < 300 {
					result = append(result, line)
					seen[line] = true
				}
			}
		}
		return result, nil
	case "ssh:is-root-session", "ssh:login-account-admin-enabled", "ssh:initialization-used", "ssh:list-authorized-account-keys":
		if c.mode != "terminal" {
			return nil, errors.New("请先连接 SSH 终端")
		}
		return c.readAccount(ctx, ch)
	}
	return nil, unsupported
}
func (c *connection) readAccount(ctx context.Context, action string) (json.RawMessage, error) {
	args := object{"action": action, "user": str(c.host["username"]), "namespace": c.namespace}
	return evaluate("sessionRules", args, func(vm *goja.Runtime) error {
		return vm.Set("sessionRead", func(command, input string, limit, timeout int) string {
			if limit < 1 || limit > 2<<20 || timeout < 1 || timeout > 60000 || ctx.Err() != nil {
				panic(vm.NewGoError(invalid))
			}
			out, err := runSSH(ctx, c.client, command, []byte(input), limit, time.Duration(timeout)*time.Millisecond)
			code := 0
			if err != nil {
				var exit *ssh.ExitError
				if !errors.As(err, &exit) {
					panic(vm.NewGoError(invalid))
				}
				code = exit.ExitStatus()
			}
			return string(encode(object{"code": code, "output": strings.TrimRight(string(out), " \r\n\t")}))
		})
	})
}
