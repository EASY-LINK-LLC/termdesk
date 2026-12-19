package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/dop251/goja"
)

// Evaluate only the embedded, build-time bundle. Input is passed as data to a
// fixed entry point. No filesystem, process or network API is registered.
var compiledRules = sync.OnceValues(func() (*goja.Program, error) {
	data, err := assets.ReadFile("assets/rules.js")
	if err != nil {
		return nil, err
	}
	return goja.Compile("rules.js", string(data), false)
})

// Only these errors can replace a caller's generic failure. Never stringify
// exceptions: goja can include source, credentials, or the rejected value.
type ruleMessage string

func (m ruleMessage) Error() string { return string(m) }

var ruleMessages = sync.OnceValue(func() map[string]bool {
	data, err := assets.ReadFile("assets/rule-errors.json")
	var messages []string
	if err != nil || json.Unmarshal(data, &messages) != nil {
		return nil
	}
	known := make(map[string]bool, len(messages))
	for _, message := range messages {
		known[message] = true
	}
	return known
})

func ruleFailure(value goja.Value, fallback error) error {
	if obj, ok := value.(*goja.Object); ok && obj.ClassName() == "Error" {
		if text, ok := obj.Get("message").(goja.String); ok && text.Length() <= 180 {
			if message := text.String(); ruleMessages()[message] {
				return ruleMessage(message)
			}
		}
	}
	return fallback
}

func ruleOr(err, fallback error) error {
	if message, ok := err.(ruleMessage); ok {
		return message
	}
	return fallback
}

// Keep undefined distinct from explicit null for optional arguments (e.g.
// retry port, expected credential binding) across the JSON boundary.
func (p params) ruleArgs() (params, []int) {
	args := make(params, len(p))
	missing := []int{}
	for i, v := range p {
		if len(v) == 0 {
			missing = append(missing, i)
			v = encode(nil)
		}
		args[i] = v
	}
	return args, missing
}

func validHost(input object) (object, error) {
	raw, err := rule("host", input)
	var h object
	if err != nil || json.Unmarshal(raw, &h) != nil || h == nil {
		return nil, ruleOr(err, invalid)
	}
	return h, nil
}
func rule(kind string, args any) (json.RawMessage, error) {
	return evaluate(kind, args, nil)
}
func evaluate(kind string, args any, configure func(*goja.Runtime) error) (json.RawMessage, error) {
	prog, err := compiledRules()
	if err != nil {
		return nil, errors.New("无法加载内置规则")
	}
	vm := goja.New()
	vm.SetMaxCallStackSize(512)
	vm.Set("knownMessage", func(text string) bool { return ruleMessages()[text] })
	vm.Set("uuid", uniqueID)
	vm.Set("hexBytes", func(s string) string { b, _ := base64.StdEncoding.DecodeString(s); return hex.EncodeToString(b) })
	vm.Set("b64", func(text string) string { return base64.StdEncoding.EncodeToString([]byte(text)) })
	vm.Set("unb64", func(text string) string { b, _ := base64.StdEncoding.DecodeString(text); return string(b) })
	vm.Set("digest", func(text string, encoded bool, format string) string {
		raw := []byte(text)
		if encoded {
			raw, _ = base64.StdEncoding.DecodeString(text)
		}
		sum := sha256.Sum256(raw)
		if format == "hex" {
			return hex.EncodeToString(sum[:])
		}
		return base64.StdEncoding.EncodeToString(sum[:])
	})
	timeout := 8 * time.Second
	if configure != nil {
		timeout = 70 * time.Second
	}
	if kind == "platform" {
		timeout = 11 * time.Minute
	}
	if kind == "sessionRules" {
		timeout = 32 * time.Minute
	}
	timer := time.AfterFunc(timeout, func() { vm.Interrupt("timeout") })
	defer timer.Stop()
	_, err = vm.RunString(`const Buffer={alloc:n=>Buffer.from(''.padEnd(n,'\x00')),concat:chunks=>Buffer.from(chunks.map(c=>c.toString()).join('')),byteLength:s=>unescape(encodeURIComponent(s)).length,from:(s,format)=>{
 let encoded=format==='base64'?s:format==='latin1'?fromLatin(s):b64(s)
 return {fill:()=>{encoded=""},byteLength:Math.floor(encoded.replace(/=+$/,'').length*3/4),length:Math.floor(encoded.replace(/=+$/,'').length*3/4),toString:f=>f==='latin1'?asLatin(encoded):f==='base64'?encoded:f==='hex'?hexBytes(encoded):unb64(encoded)}
 }};`)
	if err != nil {
		return nil, invalid
	}
	if configure != nil {
		if err := configure(vm); err != nil {
			return nil, err
		}
	}
	if _, err = vm.RunProgram(prog); err != nil {
		return nil, errors.New("内置规则初始化失败")
	}
	async := kind == "platform" || kind == "sessionRules" || kind == "recordRules"
	fn := "run"
	if async {
		fn = kind
	}
	call, ok := goja.AssertFunction(vm.Get("rules").ToObject(vm).Get(fn))
	if !ok {
		return nil, invalid
	}
	var input any = object{"kind": kind, "args": args}
	if async {
		input = args
	}
	result, err := call(goja.Undefined(), vm.ToValue(string(encode(input))))
	if err != nil {
		failure := errors.New("数据格式无效或不符合当前操作规则")
		if ex, ok := err.(*goja.Exception); ok {
			return nil, ruleFailure(ex.Value(), failure)
		}
		return nil, failure
	}
	if async {
		promise, ok := result.Export().(*goja.Promise)
		if ok && promise.State() == goja.PromiseStateRejected {
			return nil, ruleFailure(promise.Result(), errors.New("请求未完成，请检查连接、权限和终端状态"))
		}
		if !ok || promise.State() != goja.PromiseStateFulfilled {
			return nil, errors.New("请求未完成，请检查连接、权限和终端状态")
		}
		result = promise.Result()
	}
	raw := json.RawMessage(result.String())
	if !json.Valid(raw) {
		return nil, invalid
	}
	return raw, nil
}
func (db *snapshot) contents(key []byte) (map[string]string, error) {
	var docs map[string]sealed
	if json.Unmarshal(db.Documents, &docs) != nil {
		return nil, dbError
	}
	out := map[string]string{}
	for name, item := range docs {
		raw, err := db.open(key, item, name)
		if err != nil {
			return nil, dbError
		}
		out[name] = string(raw)
		clear(raw)
	}
	return out, nil
}
func (s *service) merge(source *snapshot, key []byte) (any, error) {
	if s.key == nil {
		return nil, locked
	}
	local, err := s.db.contents(s.key)
	if err != nil {
		return nil, err
	}
	incoming, err := source.contents(key)
	if err != nil {
		return nil, err
	}
	raw, err := rule("merge", object{"incoming": incoming, "local": local})
	if err != nil {
		return nil, err
	}
	var out struct {
		Stats   object
		Changes map[string]string
	}
	if json.Unmarshal(raw, &out) != nil {
		return nil, invalid
	}
	db := *s.db
	var docs map[string]sealed
	if json.Unmarshal(db.Documents, &docs) != nil {
		return nil, dbError
	}
	for name, text := range out.Changes {
		if len(text) > 16000000 {
			return nil, dbError
		}
		item, err := db.seal(s.key, []byte(text), name)
		if err != nil {
			return nil, err
		}
		docs[name] = item
	}
	db.Documents = encode(docs)
	if err = s.commit(db, s.key); err != nil {
		return nil, err
	}
	s.revision++
	s.broadcast("vault:changed")
	s.broadcast("vmrack:changed")
	s.refreshSystems()
	data, err := s.read(document, nil)
	if err == nil {
		s.broadcast("workspace:changed", object{"data": data, "revision": s.revision, "imported": true})
	}
	return out.Stats, nil
}
