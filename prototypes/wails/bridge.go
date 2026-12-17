package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"sync"
	"time"
)

type result struct {
	Value any    `json:"value,omitempty"`
	Error string `json:"error,omitempty"`
}
type Bridge struct {
	mu         sync.Mutex
	db         *snapshot
	key        []byte
	revision   int
	sessions   map[string]*terminal
	deadline   *time.Timer
	generation uint64
	emit       func(string, any)
	smoke      bool
	native     func() bool
	finish     func(bool)
}

func newBridge() *Bridge { return &Bridge{sessions: make(map[string]*terminal)} }
func (b *Bridge) status() any {
	m := 5
	if b.db != nil {
		m = b.db.Minutes
	}
	return map[string]any{"configured": b.db != nil, "locked": b.key == nil, "lockMinutes": m, "mode": "password"}
}
func (b *Bridge) resetTimer() {
	b.generation++
	if b.deadline != nil {
		b.deadline.Stop()
	}
	if b.key == nil || b.db.Minutes == 0 {
		return
	}
	g := b.generation
	b.deadline = time.AfterFunc(time.Duration(b.db.Minutes)*time.Minute, func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		if g == b.generation {
			b.lock()
			b.emit("security:state", b.status())
		}
	})
}
func (b *Bridge) lock() {
	clear(b.key)
	b.key = nil
	b.resetTimer()
	for id, s := range b.sessions {
		s.close()
		delete(b.sessions, id)
	}
}
func (b *Bridge) stop() { b.mu.Lock(); defer b.mu.Unlock(); b.lock() }

type params []json.RawMessage

func arg[T any](p params, i int) (v T) {
	if i >= 0 && i < len(p) {
		if json.Unmarshal(p[i], &v) != nil {
			var zero T
			return zero
		}
	}
	return v
}

// This is the only exported binding. No generic file access, shell or network
// dispatch. Unknown Electron operations return a visible failure.
func (b *Bridge) dispatch(channel, payload string) result {
	var args params
	if len(payload) > 16_000_000 || json.Unmarshal([]byte(payload), &args) != nil {
		return result{Error: "调用参数无效"}
	}
	value, err := b.invoke(channel, args)
	if err != nil {
		return result{Error: err.Error()}
	}
	return result{Value: value}
}
func (b *Bridge) invoke(channel string, p params) (any, error) {
	if channel == "desktop:ready" {
		return b.smoke, nil
	}
	if b.smoke {
		switch channel {
		case "lab:native":
			return b.native(), nil
		case "lab:frame":
			if runtime.GOOS == "darwin" {
				return syntheticFrame()
			}
			return nil, nil
		case "lab:finish":
			stage := arg[int](p, 0)
			fmt.Printf("TermDesk Lab smoke stage=%d echo_ms=%d\n", stage, arg[int](p, 1))
			b.finish(stage == 100)
			return nil, nil
		}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	switch channel {
	case "window:geometry":
		return map[string]bool{"transitioning": false, "minimized": false, "fullscreen": false}, nil
	case "security:status":
		return b.status(), nil
	case "security:setup":
		var minutes int
		if b.db != nil || len(p) != 2 || string(p[1]) == "null" || json.Unmarshal(p[1], &minutes) != nil {
			return nil, invalid
		}
		switch minutes {
		case 0, 1, 5, 10, 30:
		default:
			return nil, invalid
		}
		db, key, err := setup(arg[string](p, 0), minutes)
		if err != nil {
			return nil, err
		}
		b.db, b.key = db, key
		b.resetTimer()
		return b.status(), nil
	case "security:unlock":
		if b.db == nil || b.key != nil {
			return nil, invalid
		}
		key, err := b.db.unlock(arg[string](p, 0))
		if err != nil {
			return nil, err
		}
		b.key = key
		b.resetTimer()
		return b.status(), nil
	case "security:lock":
		b.lock()
		return b.status(), nil
	case "security:activity":
		b.resetTimer()
		return nil, nil
	}
	if b.key == nil {
		return nil, errors.New("请先解锁工作区")
	}
	switch channel {
	case "window:bootstrap":
		return nil, nil
	case "workspace:load", "workspace:save":
		if channel == "workspace:save" {
			if len(p) != 2 {
				return nil, invalid
			}
			if err := b.db.save(b.key, p[0]); err != nil {
				return nil, err
			}
			b.revision++
		}
		data, err := b.db.read(b.key)
		return map[string]any{"revision": b.revision, "data": data}, err
	case "vault:available":
		return false, nil
	case "vault:host":
		return nil, nil
	case "snippets:list", "vault:list", "vault:yubikey-hosts", "fido:list":
		return []string{}, nil
	case "host-systems:list":
		return map[string]any{"revision": 0, "systems": map[string]string{}}, nil
	case "rdp:obstruct":
		return nil, nil
	case "rdp:info":
		return map[string]any{"available": false, "reason": "验证版仅测试本地画面管线"}, nil
	case "ssh:create":
		host := arg[struct {
			Address, Username, Auth string
			Port                    int
		}](p, 0)
		if host.Address != "lab.invalid" || host.Port != 22 || host.Username != "lab" || host.Auth != "password" || arg[string](p, 1) != "terminal" {
			return nil, errors.New("验证版仅允许连接内置 SSH 回显主机")
		}
		if len(b.sessions) >= maxSessions {
			return nil, errors.New("最多同时打开 32 个 SSH 会话")
		}
		id := uniqueID()
		b.sessions[id] = newTerminal(id, b.emit)
		return id, nil
	}
	id := arg[string](p, 0)
	t := b.sessions[id]
	if t != nil {
		switch channel {
		case "ssh:connect":
			if t.pipe != nil {
				return nil, invalid
			}
			if err := t.connect(arg[struct{ Password string }](p, 1).Password); err != nil {
				delete(b.sessions, id)
				return nil, errors.New("回显测试连接失败，请使用测试口令 lab")
			}
			b.emit("ssh:event", map[string]any{"id": id, "type": "state", "state": "connected", "message": "已连接"})
			return nil, nil
		case "ssh:resize":
			return nil, t.resize(arg[int](p, 1), arg[int](p, 2))
		case "ssh:ack":
			return nil, t.ack(arg[int](p, 1))
		case "ssh:write":
			data := arg[string](p, 1)
			if len(data) > 65536 || t.stdin == nil {
				return nil, invalid
			}
			// A blocked writer must not prevent lock, close, or xterm acknowledgements.
			b.mu.Unlock()
			defer b.mu.Lock()
			_, err := t.stdin.Write([]byte(data))
			return nil, err
		case "ssh:history":
			return []string{}, nil
		case "ssh:initialization-used":
			return false, nil
		case "ssh:close":
			t.close()
			delete(b.sessions, id)
			return nil, nil
		}
	}
	return nil, errors.New("此功能尚未接入 Wails 技术验证版")
}
