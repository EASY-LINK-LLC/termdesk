package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type object = map[string]any
type packet struct {
	Window               int
	Event, Native, Title string
	Args, Options        json.RawMessage
}
type workspaceWindow struct {
	certificateBusy         bool
	resizeTimer             *time.Timer
	transferIDs             []string
	openReads, openedCopies int
	drop                    *droppedFiles
	temp                    []string
	pending                 json.RawMessage
	calls                   map[string]context.CancelFunc
	geometry, bootstrap     object
	keyFiles                map[string][]byte
	roots                   map[string]string
	backup                  *snapshot
}
type service struct {
	trustMu             sync.Mutex
	monitoring          bool
	unlockWait          chan struct{}
	paths               map[*fileReservation]bool
	dbFailure           bool
	dbFile              os.FileInfo
	failures            int
	securityBusy        bool
	systemRevision      int
	portalBusy          bool
	mu                  sync.Mutex
	ctx                 context.Context
	cancel              context.CancelFunc
	root, profile, home string
	event               func(packet, []byte)
	native              func(packet) (any, error)
	windows             map[int]*workspaceWindow
	next                int
	db                  *snapshot
	key                 []byte
	revision, epoch     int
	timer               *time.Timer
	deadline            time.Time
	task                string
	token               string
	owner               int
	hardware            hardwareState
	fidoBusy            atomic.Bool
	fidoCommand         func(context.Context) *exec.Cmd
	pivCommand          func(context.Context) *exec.Cmd
	sessions            map[string]*connection
	transfers           map[string]*transfer
	desktops            map[string]*remoteDesktop
	serials             map[string]*serialPort
}

const unavailable = "桌面服务不可用，请检查程序文件"

var locked = errors.New("请先解锁工作区")
var unsupported = errors.New("此功能尚未迁移，请使用 Electron 版")

func encode(v any) json.RawMessage { data, _ := json.Marshal(v); return data }
func obj(v any) object             { m, _ := v.(object); return m }
func str(v any) string             { x, _ := v.(string); return x }
func flag(v any) bool              { x, _ := v.(bool); return x }
func number(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	}
	return 0
}
func list(v any) []any             { x, _ := v.([]any); return x }
func param(p params, i int) string { return arg[string](p, i) }
func newWindow() *workspaceWindow {
	return &workspaceWindow{bootstrap: object{}, roots: map[string]string{}, keyFiles: map[string][]byte{}}
}
func launch(root, profile string, event func(packet, []byte), native func(packet) (any, error)) (*service, error) {
	if err := os.MkdirAll(profile, 0700); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &service{ctx: ctx, cancel: cancel, root: root, profile: profile, event: event, native: native, windows: map[int]*workspaceWindow{1: newWindow()}, next: 1, sessions: map[string]*connection{}, transfers: map[string]*transfer{}, desktops: map[string]*remoteDesktop{}, serials: map[string]*serialPort{}}
	s.fidoCommand = s.fidoHelper
	s.pivCommand = func(ctx context.Context) *exec.Cmd { return s.secureCommand(ctx) }
	if err := s.verifyResources(); err != nil {
		cancel()
		return nil, err
	}
	if _, err := os.Lstat(s.databaseFile()); !os.IsNotExist(err) {
		s.db, s.dbFile, err = s.readBackup(s.databaseFile())
		s.dbFailure = err != nil
	}
	return s, nil
}
func (s *service) databaseFile() string       { return filepath.Join(s.profile, "termdesk.db") }
func (s *service) wait(context.Context) error { return s.ctx.Err() }
func (s *service) emit(w int, name string, args ...any) {
	s.event(packet{Window: w, Event: name, Args: encode(args)}, nil)
}
func (s *service) broadcast(name string, args ...any) {
	for w := range s.windows {
		s.emit(w, name, args...)
	}
}
func (s *service) ask(w int, action string, o object) (object, error) {
	win, epoch := s.windows[w], s.epoch
	s.mu.Unlock()
	v, err := s.native(packet{Window: w, Native: action, Options: encode(o)})
	s.mu.Lock()
	if win == nil || s.windows[w] != win || epoch != s.epoch || s.ctx.Err() != nil {
		return nil, invalid
	}
	var result object
	json.Unmarshal(encode(v), &result)
	return result, err
}
func (s *service) confirm(w int, title, detail string) bool {
	return s.confirmButton(w, title, detail, "确认")
}
func (s *service) confirmButton(w int, title, detail, accept string) bool {
	r, err := s.ask(w, "confirm", object{"title": "TermDesk", "message": title, "detail": detail, "buttons": []string{"取消", accept}, "cancelId": 0, "defaultId": 0})
	return err == nil && number(r["response"]) == 1
}
func (s *service) choose(w int, title string, dir bool) (string, error) {
	mode := "openFile"
	if dir {
		mode = "openDirectory"
	}
	options := object{"title": title, "properties": []string{mode}}
	if title == "选择 TermDesk 数据库备份" {
		options["filters"] = backupFilters()
	}
	r, err := s.ask(w, "open", options)
	if err != nil || flag(r["canceled"]) {
		return "", err
	}
	paths := list(r["filePaths"])
	if len(paths) != 1 || !filepath.IsAbs(str(paths[0])) {
		return "", invalid
	}
	return str(paths[0]), nil
}
func (s *service) send(value any) error {
	var m object
	if json.Unmarshal(encode(value), &m) != nil {
		return invalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	id := number(m["window"])
	if m["lifecycle"] == "lock" {
		// "Never" only suppresses automatic locking. Always invalidate pending
		// approvals and cancel hardware logins on sleep and screen lock.
		if s.key != nil && s.db != nil && s.db.Minutes == 0 {
			s.epoch++
			s.endTask()
			for _, win := range s.windows {
				for _, cancel := range win.calls {
					cancel()
				}
			}
			for id, c := range s.sessions {
				if c.approval != nil {
					c.approval.cancel()
				}
				if c.verifying != nil {
					c.verifying()
				}
				if c.hardwareLogin && c.state != "connected" {
					s.closeSSH(id)
				}
			}
			s.notifyState()
		} else {
			s.lock()
		}
		return nil
	}
	win := s.windows[id]
	if win == nil {
		return nil
	}
	if m["lifecycle"] == "closed" {
		owned := s.owner == id
		if owned {
			s.endTask()
		}
		if d := s.hardware.active; d != nil && d.w == id {
			d.cancel()
		}
		s.cleanup(id)
		delete(s.windows, id)
		if owned {
			s.notifyState()
		}
	} else if geo := obj(m["geometry"]); geo != nil {
		win.geometry = geo
		switch m["lifecycle"] {
		case "resize", "begin-resize", "begin-full-screen":
			if win.resizeTimer != nil {
				win.resizeTimer.Stop()
			}
			delay := 180 * time.Millisecond
			if m["lifecycle"] == "begin-full-screen" {
				delay = time.Second
			}
			// Hold terminal reflow until the frame has settled, just like the
			// Electron geometry events. Never end a newer transition on a stale timer.
			var pending *time.Timer
			pending = time.AfterFunc(delay, func() {
				s.mu.Lock()
				defer s.mu.Unlock()
				if s.windows[id] == win && win.resizeTimer == pending && s.ctx.Err() == nil {
					win.resizeTimer = nil
					s.emit(id, "window:geometry", geometry(win))
				}
			})
			win.resizeTimer = pending
		case "enter-full-screen", "leave-full-screen", "restore":
			if win.resizeTimer != nil {
				win.resizeTimer.Stop()
				win.resizeTimer = nil
			}
		}
		for _, d := range s.desktops {
			if d.w == id {
				if runtime.GOOS == "windows" {
					if m["lifecycle"] == "focus" || m["lifecycle"] == "blur" {
						d.send(object{"type": "sync-focus"})
					}
					if m["lifecycle"] == "move" || m["lifecycle"] == "resize" {
						d.send(object{"type": "position"})
					}
				}
				d.syncClipboard()
				d.fullscreenState()
				if m["lifecycle"] == "leave-full-screen" {
					d.enteredFullscreen = false
				}
				if m["lifecycle"] == "focus" {
					d.requestCertificate()
				}
			}
		}
		if m["lifecycle"] != "geometry" {
			s.emit(id, "window:geometry", geometry(win))
		}
	}
	return nil
}
func geometry(w *workspaceWindow) object {
	return object{"transitioning": w.resizeTimer != nil, "minimized": flag(w.geometry["minimized"]), "fullscreen": flag(w.geometry["fullscreen"])}
}
func (s *service) cleanup(w int) {
	if timer := s.windows[w].resizeTimer; timer != nil {
		timer.Stop()
		s.windows[w].resizeTimer = nil
	}
	for _, cancel := range s.windows[w].calls {
		cancel()
	}
	for _, id := range s.windows[w].transferIDs {
		if job := s.transfers[id]; job != nil {
			s.cancelTransfer(job)
			delete(s.transfers, id)
		}
	}
	s.windows[w].abortDrop()
	s.windows[w].pending = nil
	for _, dir := range s.windows[w].temp {
		os.RemoveAll(dir)
	}
	s.windows[w].temp = nil
	for k, v := range s.windows[w].keyFiles {
		clear(v)
		delete(s.windows[w].keyFiles, k)
	}
	for id, c := range s.sessions {
		if c.w == w {
			s.closeSSH(id)
		}
	}
	for id, d := range s.desktops {
		if d.w == w {
			d.stop()
			delete(s.desktops, id)
		}
	}
	for id, d := range s.serials {
		if d.w == w {
			d.port.Close()
			delete(s.serials, id)
		}
	}
}
func (s *service) stop() {
	if s == nil {
		return
	}
	s.cancel()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lock()
	for w := range s.windows {
		s.cleanup(w)
	}
}
func (s *service) request(ctx context.Context, w int, ch, payload string, missing []int) result {
	var p params
	if len(payload) > 64<<20 || json.Unmarshal([]byte(payload), &p) != nil || len(p) > 32 {
		return result{Error: "请求格式无效"}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx.Err() != nil || ctx.Err() != nil || s.windows[w] == nil {
		return result{Error: unavailable}
	}
	if s.key != nil && !s.deadline.IsZero() && time.Now().After(s.deadline) {
		s.lock()
	}
	for _, i := range missing {
		if i >= 0 && i < len(p) {
			p[i] = nil
		}
	}
	epoch := s.epoch
	// Keep the original exclusive security operation active across native
	// dialogs and touches, even while the main mutex has been released.
	switch ch {
	case "security:begin":
		if s.securityBusy {
			return result{Error: "已有安全操作正在进行"}
		}
	case "security:setup", "security:unlock", "security:minutes", "vault:export-credential", "vault:reveal-root", "ssh:confirm-elevation", "fido:manage":
		if s.owner != 0 {
			return result{Error: "请先完成当前安全操作"}
		}
		fallthrough
	case "security:pair", "security:hardware", "security:password", "security:prepare-key", "security:register-key", "security:confirm-key", "security:rename-key", "security:remove-key", "security:verify-switch", "database:export", "database:import":
		if s.securityBusy {
			return result{Error: "已有安全操作正在进行，请稍后重试"}
		}
		s.securityBusy = true
		defer func() { s.securityBusy = false }()
	}
	val, err := s.handle(w, ch, p)
	if (s.epoch != epoch && ch != "security:lock") || s.windows[w] == nil {
		return result{Error: "工作区已锁定或窗口已关闭"}
	}
	if err != nil {
		return result{Error: err.Error()}
	}
	if val == nil {
		return result{}
	}
	return result{Value: encode(val)}
}
func (s *service) handle(w int, ch string, p params) (any, error) {
	win := s.windows[w]
	switch ch {
	case "window:geometry":
		return geometry(win), nil
	case "window:bootstrap":
		return win.bootstrap, nil
	case "window:titlebar-colors":
		return nil, nil
	case "ssh:ack", "ssh:close", "ssh:resize", "ssh:cancel-scan":
		return s.sshRequest(w, ch, p)
	case "files:cancel":
		return s.files(w, ch, p)
	case "serial:close":
		return s.serial(w, ch, p)
	case "rdp:info":
		return s.rdpInfo(), nil
	case "rdp:obstruct", "rdp:activate", "rdp:bounds", "rdp:present", "rdp:release-input", "rdp:close":
		return s.rdp(w, ch, p)
	case "vault:available":
		return s.key != nil, nil
	}
	if strings.HasPrefix(ch, "security:") || strings.HasPrefix(ch, "database:") {
		return s.security(w, ch, p)
	}
	if s.key == nil {
		return nil, locked
	}
	switch ch {
	case "window:create", "window:duplicate":
		if len(s.windows) >= 8 {
			return nil, errors.New("最多打开 8 个工作区窗口")
		}
		next := newWindow()
		title := "TermDesk"
		if ch == "window:duplicate" {
			host, err := validHost(arg[object](p, 0))
			if err != nil {
				return nil, err
			}
			next.bootstrap = object{"host": host}
			title += " · " + str(host["name"])
		}
		s.next++
		s.windows[s.next] = next
		s.event(packet{Window: s.next, Event: "ready", Title: title}, nil)
		return nil, nil
	case "workspace:load", "workspace:save", "host-systems:list":
		return s.workspace(ch, p)
	case "ssh:key":
		return s.chooseKey(w)
	}
	switch strings.SplitN(ch, ":", 2)[0] {
	case "vault", "snippets":
		return s.records(w, ch, p)
	case "ssh":
		return s.sshRequest(w, ch, p)
	case "drop":
		return s.dropFiles(w, ch, p)
	case "files":
		return s.files(w, ch, p)
	case "rdp":
		return s.rdp(w, ch, p)
	case "fido":
		return s.fido(w, ch, p)
	case "vmrack":
		return s.platform(w, ch, p)
	case "serial":
		return s.serial(w, ch, p)
	}
	return nil, unsupported
}
func eventPayload(p packet, _ []byte) json.RawMessage { return p.Args }
