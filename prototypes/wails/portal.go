package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/dop251/goja"
)

// A fresh browser profile for each operation. Web requests run inside the
// official console origin. No cookie, password or browser profile crosses IPC.
type portalSession struct {
	cmd   *exec.Cmd
	in    io.WriteCloser
	lines *bufio.Scanner
	dir   string
}

func (p *portalSession) close() {
	if p.in != nil {
		p.in.Close()
	}
	if p.cmd != nil && p.cmd.Process != nil {
		timer := time.AfterFunc(2500*time.Millisecond, func() { p.cmd.Process.Kill() })
		p.cmd.Wait()
		timer.Stop()
	}
	if p.dir != "" {
		for i := 0; i < 6; i++ {
			if os.RemoveAll(p.dir) == nil {
				break
			}
			time.Sleep(150 * time.Millisecond)
		}
	}
}
func (p *portalSession) start(ctx context.Context, root string) (bool, error) {
	if p.cmd != nil {
		return false, invalid
	}
	binary := filepath.Join(root, "portal", "login")
	var args []string
	if runtime.GOOS == "windows" {
		dir, err := os.MkdirTemp("", "termdesk-web-")
		if err != nil {
			return false, platformError
		}
		p.dir = dir
		args = []string{dir}
		binary += ".exe"
	}
	cmd := exec.CommandContext(ctx, binary, args...)
	p.cmd = cmd
	cmd.Dir = filepath.Dir(binary)
	in, err := cmd.StdinPipe()
	if err != nil {
		return false, platformError
	}
	p.in = in
	out, err := cmd.StdoutPipe()
	if err != nil {
		return false, platformError
	}
	p.lines = bufio.NewScanner(out)
	p.lines.Buffer(make([]byte, 4096), 8<<20)
	if cmd.Start() != nil || !p.lines.Scan() {
		return false, platformError
	}
	var status object
	if json.Unmarshal(p.lines.Bytes(), &status) != nil || (!flag(status["cancel"]) && !flag(status["ready"])) {
		return false, platformError
	}
	return flag(status["ready"]), nil
}
func portalRequest(address, method, body string) (object, error) {
	u, err := url.Parse(address)
	if err != nil || u.User != nil || u.Scheme != "https" || u.Host != "api.vmrack.net" || u.Fragment != "" || !strings.HasPrefix(u.Path, "/v1/") || strings.Contains(u.Path, "..") || len(body) > 65536 {
		return nil, invalid
	}
	switch method {
	case "GET":
		if body != "" {
			return nil, invalid
		}
	case "POST":
		if u.Path != "/v1/product/price/upgrade/baremetal" && u.Path != "/v1/product/order/upgrade/baremetal" {
			return nil, invalid
		}
	case "PUT":
		if u.Path != "/v1/compute/instance/vpc_create_status" {
			return nil, invalid
		}
	default:
		return nil, invalid
	}
	return object{"path": u.RequestURI(), "method": method, "body": body}, nil
}
func (p *portalSession) bind(vm *goja.Runtime, ctx context.Context, root string, valid func() bool) {
	guard := func(ok bool) {
		if !ok || ctx.Err() != nil || !valid() {
			panic(vm.NewGoError(platformError))
		}
	}
	vm.Set("verify", func() { guard(true) })
	vm.Set("loginPortal", func() bool {
		guard(true)
		ok, err := p.start(ctx, root)
		guard(err == nil)
		return ok
	})
	vm.Set("portalFetch", func(url, method, body string) string {
		request, err := portalRequest(url, method, body)
		guard(err == nil && p.in != nil)
		timer := time.AfterFunc(30*time.Second, func() { p.cmd.Process.Kill() })
		defer timer.Stop()
		_, err = p.in.Write(append(encode(request), '\n'))
		guard(err == nil && p.lines.Scan() && json.Valid(p.lines.Bytes()))
		return p.lines.Text()
	})
}
