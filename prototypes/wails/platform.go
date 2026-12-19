package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"

	"encoding/json"
	"errors"
	"github.com/dop251/goja"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

var platformError = errors.New("VMRack 请求未完成，请检查账号、参数和服务状态")

const platformAPI = `
const AbortSignal={any:signals=>signals[0],timeout:()=>({})}
class URL {
 constructor(path,base){const q=path.indexOf('?');this.host=base.slice(8);this.pathname=q<0?path:path.slice(0,q);this.search=q<0?'':path.slice(q)}
 set search(value){this.query=value&&!value.startsWith('?')?'?'+value:value}
 get search(){return this.query}
 toString(){return 'https://'+this.host+this.pathname+this.search}
}
class URLSearchParams {
 constructor(input={}){this.entries=Object.entries(input)}
 set(k,v){this.entries=this.entries.filter(e=>e[0]!==k);this.append(k,v)}
 append(k,v){this.entries.push([k,v])}
 toString(){return this.entries.map(pair=>pair.map(v=>encodeURIComponent(v).replace(/%20/g,'+')).join('=')).join('&')}
}
`

func platformVM(vm *goja.Runtime, ctx context.Context, confirm func(string, string) bool, client *http.Client) error {
	vm.Set("ipVersion", func(ip string) int {
		v := net.ParseIP(ip)
		if v == nil {
			return 0
		}
		if v.To4() != nil {
			return 4
		}
		return 6
	})
	vm.Set("mac", func(secret, value string) string {
		k, _ := base64.StdEncoding.DecodeString(secret)
		defer clear(k)
		m := hmac.New(sha256.New, k)
		m.Write([]byte(value))
		return base64.StdEncoding.EncodeToString(m.Sum(nil))
	})
	vm.Set("confirmPlatform", confirm)
	vm.Set("verify", func() {
		if ctx.Err() != nil {
			panic(vm.NewGoError(platformError))
		}
	})
	vm.Set("requestPlatform", func(address, raw string) string {
		fail := func() { panic(vm.NewGoError(platformError)) }
		u, err := url.Parse(address)
		if err != nil || u.User != nil || u.Scheme != "https" || u.Fragment != "" || !strings.HasPrefix(u.Path, "/v1/") || (u.Host != "openapi-la.vmrack.net" && u.Host != "api.vmrack.net") {
			fail()
		}
		var opts struct {
			Method, Body string
			Headers      map[string]string
		}
		if json.Unmarshal([]byte(raw), &opts) != nil {
			fail()
		}
		if opts.Method == "" {
			opts.Method = "GET"
		}
		if u.Host == "api.vmrack.net" && (opts.Method != "GET" || len(opts.Headers) != 0) {
			fail()
		}
		req, err := http.NewRequestWithContext(ctx, opts.Method, address, strings.NewReader(opts.Body))
		if err != nil {
			fail()
		}
		for k, v := range opts.Headers {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			fail()
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(io.LimitReader(resp.Body, (4<<20)+1))
		if err != nil || len(data) > 4<<20 {
			fail()
		}
		return string(encode(object{"status": resp.StatusCode, "body": string(data)}))
	})
	_, err := vm.RunString(platformAPI)
	return err
}
func (s *service) platform(w int, ch string, p params) (any, error) {
	win := s.windows[w]
	for i := range p {
		if len(p[i]) == 0 {
			p[i] = json.RawMessage("null")
		}
	}
	const doc = "vmrack-v1.json"
	record, err := s.read(doc, nil)
	if err != nil {
		return nil, err
	}
	source := encode(record)
	params := object{"command": strings.TrimPrefix(ch, "vmrack:"), "args": p, "record": string(source)}
	if strings.HasPrefix(ch, "vmrack:purchase") {
		params["pending"] = win.pending
		win.pending = nil
	}
	timeout := 60 * time.Second
	web := ch == "vmrack:metal-web" || ch == "vmrack:enable-private-ip"
	if web {
		if s.portalBusy {
			return nil, errors.New("正在进行官网操作，请稍候")
		}
		s.portalBusy = true
		defer func() { s.portalBusy = false }()
		timeout = 10 * time.Minute
	}
	ctx, cancel := context.WithTimeout(s.ctx, timeout)
	defer cancel()
	if win.calls == nil {
		win.calls = map[string]context.CancelFunc{}
	}
	id := uniqueID()
	win.calls[id] = cancel
	defer delete(win.calls, id)
	epoch := s.epoch
	current := func() bool { return s.windows[w] == win && s.epoch == epoch && s.key != nil && ctx.Err() == nil }
	confirm := func(account, details string) bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		if !current() {
			return false
		}
		return s.confirm(w, "请确认 VMRack 操作", account+"\n"+details)
	}
	valid := func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		if !current() {
			return false
		}
		latest, err := s.read(doc, nil)
		return err == nil && bytes.Equal(source, encode(latest))
	}
	s.mu.Unlock()
	var portal portalSession
	raw, err := evaluate("platform", params, func(vm *goja.Runtime) error {
		err := platformVM(vm, ctx, confirm, &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return platformError }})
		if web && err == nil {
			portal.bind(vm, ctx, s.root, valid)
		}
		return err
	})
	portal.close()
	s.mu.Lock()
	if !current() {
		return nil, platformError
	}
	if err != nil {
		return nil, ruleOr(err, platformError)
	}
	latest, err := s.read(doc, nil)
	if err != nil || !bytes.Equal(encode(latest), source) {
		return nil, platformError
	}
	var reply struct {
		Result   json.RawMessage
		Save     object
		Pending  json.RawMessage
		External string
	}
	if json.Unmarshal(raw, &reply) != nil {
		return nil, platformError
	}
	if len(reply.Pending) > 0 {
		win.pending = reply.Pending
	}
	if reply.Save != nil {
		if err = s.write(doc, reply.Save); err != nil {
			return nil, err
		}
		s.broadcast("vmrack:changed")
	}
	if reply.External != "" {
		u, err := url.Parse(reply.External)
		if err != nil || u.Scheme != "https" || u.User != nil || u.Host != "www.vmrack.net" && u.Host != "console.vmrack.net" {
			return nil, invalid
		}
		_, err = s.ask(w, "external", object{"url": reply.External})
		return nil, err
	}
	return reply.Result, nil
}
