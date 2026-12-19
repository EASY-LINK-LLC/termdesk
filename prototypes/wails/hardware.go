package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"golang.org/x/crypto/ssh"
)

type prompt struct {
	candidates  map[int]object
	selected    int
	stopAttempt context.CancelFunc
	fido        bool
	fidoChoices map[int]bool
	action      string
	w           int
	id          string
	ctx         context.Context
	cancel      context.CancelFunc
	reply       chan object
}
type hardwareState struct {
	authorized [32]byte
	role       string
	elevation  *approval
	removal    int
	cooldown   time.Time
	active     *prompt
	keys       []any
	names      []string
	target     string
	pending    object
	approved   bool
	until      time.Time
}

func (h *hardwareState) startCooldown() {
	if now := time.Now(); !now.Before(h.cooldown) {
		h.cooldown = now.Add(15 * time.Second)
	}
}
func (s *service) coolingDown(w int) bool {
	if !time.Now().Before(s.hardware.cooldown) {
		return false
	}
	s.emit(w, "security:yubikey-prompt", object{"stage": "cooldown", "until": s.hardware.cooldown.UnixMilli()})
	return true
}

func (h *hardwareState) reset() {
	if h.active != nil {
		h.active.cancel()
	}
	*h = hardwareState{cooldown: h.cooldown}
}

var presented = errors.New("TERMDESK_YUBIKEY_ERROR_PRESENTED")
var keyError = errors.New("YubiKey 操作未完成，请检查钥匙和运行组件")

func (s *service) deviceReply(w int, ch string, p params) (any, error) {
	d := s.hardware.active
	if d == nil || d.w != w || d.id != param(p, 0) {
		return nil, invalid
	}
	if ch == "security:cancel" {
		if d.ctx.Err() != nil {
			return nil, nil
		}
		s.hardware.startCooldown()
		d.cancel()
		return nil, nil
	}
	if (ch == "fido:pin") != d.fido || d.ctx.Err() != nil {
		return nil, invalid
	}
	v := arg[object](p, 1)
	if d.fido {
		action := str(v["action"])
		serial := number(v["serial"])
		pin := str(v["pin"])
		if !d.fidoChoices[serial] || float64(serial) != v["serial"] || action != d.action || pin == "" || len(pin) > 63 {
			return nil, invalid
		}
		if action == "create" {
			username, ok := v["username"].(string)
			name, valid := v["name"].(string)
			if !ok || !valid || strings.TrimSpace(username) == "" || len(username) > 64 || len(name) > 64 {
				return nil, invalid
			}
		}
		d.fidoChoices = nil
	}
	if ch == "security:select-device" {
		serial := arg[int](p, 1)
		if len(d.candidates) < 2 || d.candidates[serial] == nil || d.stopAttempt == nil {
			return nil, invalid
		}
		if serial == d.selected {
			return nil, nil
		}
		// Invalidate the old touch synchronously, before acknowledging the choice.
		d.stopAttempt()
		d.stopAttempt = nil
		v = object{"serial": serial}
	}
	select {
	case d.reply <- v:
		return nil, nil
	default:
		return nil, invalid
	}
}
func (s *service) prompt(d *prompt, stage string, fields object) {
	fields["stage"] = stage
	fields["id"] = d.id
	s.emit(d.w, "security:yubikey-prompt", fields)
}

// Wait outside the workspace mutex so cancellation, system lock and device
// choice remain live. Never accept a late touch for a new workspace epoch.
func (s *service) withDevice(w int, role string, fn func(*prompt) (any, error)) (any, error) {
	if s.coolingDown(w) {
		return nil, presented
	}
	if s.hardware.active != nil {
		return nil, errors.New("另一项 YubiKey 操作正在进行")
	}
	parent := s.ctx
	if request := s.hardware.elevation; request != nil {
		parent = request.ctx
	}
	ctx, cancel := context.WithTimeout(parent, 180*time.Second)
	defer cancel()
	d := &prompt{fido: role == "fido", w: w, id: uniqueID(), ctx: ctx, cancel: cancel, reply: make(chan object, 1)}
	s.hardware.active = d
	epoch := s.epoch
	fields := object{"role": role}
	if request := s.hardware.elevation; request != nil {
		fields["elevationTarget"] = request.owner.elevationTarget()
	}
	if role == "removal" {
		fields["removalSerial"] = s.hardware.removal
	}
	s.prompt(d, "insert", fields)
	s.mu.Unlock()
	result, err := fn(d)
	s.mu.Lock()
	if s.hardware.active == d {
		s.hardware.active = nil
	}
	if epoch != s.epoch || ctx.Err() == context.Canceled || s.windows[w] == nil {
		s.prompt(d, "closed", object{})
		return nil, presented
	}
	if err != nil || ctx.Err() != nil {
		message := keyError.Error()
		if err != nil && (d.fido || errors.Is(err, errNoPair) || errors.Is(err, errNoUnpaired) || errors.Is(err, errPivWait) || errors.Is(err, errPivChanged)) {
			message = err.Error()
		}
		s.prompt(d, "failed", object{"message": message})
		return nil, presented
	}
	s.prompt(d, "closed", object{})
	return result, nil
}
func (s *service) helper(ctx context.Context, request object, fido bool, d *prompt) (any, error) {
	return s.runDevice(ctx, request, fido, d, nil)
}
func (s *service) fidoHelper(ctx context.Context) *exec.Cmd {
	var cmd *exec.Cmd
	root := filepath.Join(s.root, "fido2")
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(ctx, filepath.Join(root, "termdesk-yubikey.exe"), "--client")
	} else {
		python := "/opt/homebrew/opt/ykman/libexec/bin/python"
		if _, err := os.Stat(python); err != nil {
			python = "/usr/local/opt/ykman/libexec/bin/python"
		}
		cmd = exec.CommandContext(ctx, python, "-I", "-B", filepath.Join(root, "credentials.py"))
	}
	cmd.Dir = root
	hideService(cmd)
	return cmd
}

// Only relay fixed diagnostic strings from the reader. Never forward raw
// subprocess output (which can contain input or environment details).
func fidoFailure(message string) error {
	switch message {
	case "FIDO2 PIN 错误", "FIDO2 PIN 已锁定", "请重新插拔 YubiKey 后再试", "当前 YubiKey 上没有所选 SSH 凭据",
		"当前 YubiKey 未匹配这台主机的登录钥匙", "YubiKey 操作已取消", "YubiKey 存储已满", "等待触摸超时",
		"未检测到可用的 YubiKey，请检查连接和 FIDO2 接口", "请只插入本次要操作的一把 YubiKey",
		"请先在 Yubico Authenticator 中设置 FIDO2 PIN", "此钥匙不支持列出驻留凭据",
		"凭据已创建，请重新读取 YubiKey 查看", "YubiKey 已断开，请重新插入后再试",
		"所选 YubiKey 已不可用，请重新读取钥匙", "YubiKey 已更换，请重新读取钥匙",
		"此钥匙不支持受保护的 SSH 驻留凭据", "钥匙签名与已保存的公钥不匹配":
		return errors.New(message)
	}
	return keyError
}
func (s *service) runDevice(ctx context.Context, request object, fido bool, d *prompt, touch func()) (any, error) {
	var cmd *exec.Cmd
	if fido {
		if !s.fidoBusy.CompareAndSwap(false, true) {
			return nil, errors.New("另一项 YubiKey 操作正在进行，请在完成后重试")
		}
		defer s.fidoBusy.Store(false)
		cmd = s.fidoCommand(ctx)
	} else {
		cmd = s.pivCommand(ctx)
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, keyError
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, keyError
	}
	progress, err := cmd.StderrPipe()
	if err != nil || cmd.Start() != nil {
		return nil, keyError
	}
	done := make(chan struct{})
	defer func() { cmd.Process.Kill(); <-done; cmd.Wait() }()
	go func() {
		defer close(done)
		r := bufio.NewScanner(progress)
		for r.Scan() {
			if r.Text() == "touch" && touch != nil && ctx.Err() == nil {
				touch()
			}
			if d == nil || ctx.Err() != nil {
				continue
			}
			switch stage := r.Text(); stage {
			case "pair-touch-ready", "touch":
				s.prompt(d, "touch", object{})
			case "waiting", "connecting", "reading":
				s.prompt(d, "fido", object{"phase": stage})
			}
		}
	}()
	send := func(v object) error { b := append(encode(v), '\n'); defer clear(b); _, err := in.Write(b); return err }
	if send(request) != nil {
		return nil, keyError
	}
	scan := bufio.NewScanner(out)
	scan.Buffer(make([]byte, 4096), 512<<10)
	responses := make(chan object)
	reading, stop := context.WithCancel(ctx)
	defer stop()
	go func() {
		defer close(responses)
		for scan.Scan() {
			var msg object
			if json.Unmarshal(scan.Bytes(), &msg) != nil {
				return
			}
			select {
			case responses <- msg:
			case <-reading.Done():
				return
			}
		}
	}()
	var replies <-chan object
	var tick <-chan time.Time
	ticker := time.NewTicker(1500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil, keyError
		case <-tick:
			if send(object{"check": true}) != nil {
				return nil, keyError
			}
		case v := <-replies:
			fields := object{"action": v["action"], "serial": v["serial"], "pin": v["pin"]}
			if v["action"] == "create" {
				fields["username"] = v["username"]
				fields["name"] = v["name"]
			}
			tick = nil
			replies = nil
			if send(fields) != nil {
				return nil, keyError
			}
		case msg, ok := <-responses:
			if !ok || ctx.Err() != nil {
				return nil, keyError
			}
			if serials := list(msg["serials"]); serials != nil && d != nil && fido {
				seen := map[int]bool{}
				for _, v := range serials {
					n := number(v)
					if n <= 0 || n > 0xffffffff || float64(n) != v || seen[n] {
						return nil, keyError
					}
					seen[n] = true
				}
				if len(serials) == 0 {
					return nil, keyError
				}
				s.mu.Lock()
				if d.ctx.Err() != nil || s.hardware.active != d {
					s.mu.Unlock()
					return nil, keyError
				}
				d.fidoChoices = seen
				d.action = str(request["action"])
				s.mu.Unlock()
				replies = d.reply
				tick = ticker.C
				s.prompt(d, "fido-devices", object{"serials": serials, "action": request["action"]})
				continue
			}
			if fido && msg["error"] != nil {
				return nil, fidoFailure(str(msg["error"]))
			}
			if msg["error"] != nil || msg["result"] == nil {
				return nil, keyError
			}
			return msg["result"], nil
		}
	}
}

// PC/SC enumeration order is not enrollment order. Known keys are
// offered primary-first, while a new registration must exclude both
// already-enrolled serials and public keys.
func pivCandidates(devices, keys []any, pair, vacant bool) ([]object, map[int]object) {
	choices := []object{}
	allowed := map[int]object{}
	for _, v := range devices {
		device := obj(v)
		serial := number(device["serial"])
		if serial <= 0 || str(device["public"]) == "" || allowed[serial] != nil {
			continue
		}
		if pair {
			if entry(keys, "public", str(device["public"])) != nil {
				continue
			}
			known := false
			for _, k := range keys {
				if number(obj(k)["serial"]) == serial {
					known = true
					break
				}
			}
			if known {
				continue
			}
			choices = append(choices, object{"serial": serial})
		}
		allowed[serial] = device
	}
	if pair {
		return choices, allowed
	}
	matched := map[int]object{}
	for i, x := range keys {
		key := obj(x)
		serial := number(key["serial"])
		device := allowed[serial]
		if device == nil || device["public"] != key["public"] {
			continue
		}
		matched[serial] = device
		index := i
		if vacant {
			index++
		}
		row := object{"serial": serial, "role": "primary"}
		if index > 0 {
			row["role"] = "backup"
			row["backupNumber"] = index
		}
		choices = append(choices, row)
	}
	return choices, matched
}

var (
	errNoPair     = errors.New("未检测到匹配的已配对钥匙")
	errNoUnpaired = errors.New("未检测到可登记的新钥匙")
	errPivWait    = errors.New("选择或触摸 YubiKey 超时，请重试")
	errPivChanged = errors.New("登记设备已更改，请重新选择")
)

func (s *service) piv(w int, role string, req object) (any, error) {
	return s.withDevice(w, role, func(d *prompt) (any, error) {
		ctx, cancel := context.WithTimeout(d.ctx, 45*time.Second)
		defer cancel()
		keys := list(req["keys"])
		pair := req["action"] == "pair"
		choices := []object{}
		allowed := map[int]object{}
		waiting := false
		for len(choices) == 0 {
			value, err := s.helper(ctx, object{"action": "list"}, false, nil)
			if ctx.Err() == context.DeadlineExceeded {
				if pair {
					return nil, errNoUnpaired
				}
				return nil, errNoPair
			}
			if err != nil {
				return nil, err
			}
			choices, allowed = pivCandidates(list(value), keys, pair, flag(req["vacant"]))
			if len(choices) == 0 && len(list(value)) > 0 && !waiting {
				waiting = true
				s.prompt(d, "devices", object{"choices": []object{}})
			}
			if len(choices) == 0 {
				select {
				case <-ctx.Done():
					if pair {
						return nil, errNoUnpaired
					}
					return nil, errNoPair
				case <-time.After(650 * time.Millisecond):
				}
			}
		}
		delete(req, "vacant")
		if pair && len(keys) > 0 {
			req["action"] = "pair-new"
		}
		var selected int
		if len(choices) == 1 || !pair {
			selected = number(choices[0]["serial"])
		}
		for {
			fields := object{"choices": choices}
			if selected != 0 {
				fields["selected"] = selected
			}
			attempt, stop := context.WithCancel(ctx)
			s.mu.Lock()
			d.candidates = allowed
			d.selected = selected
			d.stopAttempt = stop
			s.mu.Unlock()
			s.prompt(d, "devices", fields)
			var data any
			var err error
			if selected == 0 {
				<-attempt.Done()
			} else {
				req["target"] = allowed[selected]
				data, err = s.helper(attempt, req, false, d)
			}
			// The reader is now closed. Serialize the commit point with deviceReply
			// so that a queued switch always wins over the previous reader's result.
			s.mu.Lock()
			d.stopAttempt = nil
			var next int
			select {
			case reply := <-d.reply:
				next = number(reply["serial"])
			default:
			}
			s.mu.Unlock()
			stop()
			if ctx.Err() != nil {
				return nil, errPivWait
			}
			if next != 0 {
				if allowed[next] == nil {
					return nil, invalid
				}
				selected = next
				continue
			}
			if selected == 0 {
				return nil, keyError
			}
			if pair && err == nil {
				key := obj(data)
				if number(key["serial"]) != selected || key["public"] != allowed[selected]["public"] {
					return nil, errPivChanged
				}
			}
			return data, err
		}
	})
}
func authInfo(db *snapshot) object {
	var a object
	if db != nil {
		json.Unmarshal(db.Auth, &a)
	}
	return a
}
func (s *service) openHardware(w int, db *snapshot) ([]byte, error) {
	a := authInfo(db)
	role := s.hardware.role
	s.hardware.role = ""
	if role == "" {
		role = "paired"
	}
	r, err := s.piv(w, role, object{"action": "open", "data": a["key"], "keys": a["keys"], "aad": db.aad("hardware"), "vacant": a["primaryVacant"]})
	if err != nil {
		return nil, err
	}
	return base64.StdEncoding.DecodeString(str(r))
}
func validLabel(name string) bool {
	return strings.TrimSpace(name) != "" && len(utf16.Encode([]rune(name))) <= 40 && strings.IndexFunc(name, func(r rune) bool { return r < 32 || r == 127 }) < 0
}
func (db *snapshot) keyNames(key []byte) ([]string, error) {
	a := authInfo(db)
	keys := list(a["keys"])
	var names []string
	if a["names"] != nil {
		var item sealed
		if json.Unmarshal(encode(a["names"]), &item) != nil {
			return nil, invalid
		}
		data, err := db.open(key, item, "key-names")
		defer clear(data)
		if err != nil || json.Unmarshal(data, &names) != nil || len(names) != len(keys) {
			return nil, invalid
		}
	} else {
		for i := range keys {
			name := "备用钥匙"
			if i > 1 {
				name += " " + strconv.Itoa(i)
			}
			if i == 0 {
				name = "主钥匙"
			}
			names = append(names, name)
		}
	}
	for i, name := range names {
		if !validLabel(name) {
			return nil, invalid
		}
		names[i] = strings.TrimSpace(name)
	}
	return names, nil
}
func (s *service) keyStatus(out object) {
	a := authInfo(s.db)
	names, err := s.db.keyNames(s.key)
	if err != nil {
		return
	}
	keys := []object{}
	for i, x := range list(a["keys"]) {
		keys = append(keys, object{"serial": obj(x)["serial"], "name": names[i]})
	}
	out["primaryVacant"] = flag(a["primaryVacant"])
	out["pairedKeys"] = keys
}
func (s *service) saveHardware(keys []any, names []string, vacant bool, minutes int) error {
	if len(keys) < 1 || len(names) != len(keys) || !validMinutes(minutes) {
		return invalid
	}
	db := snapshot{Version: 1, ID: uniqueID(), Minutes: minutes, Documents: encode(object{})}
	key := randomBytes(32)
	defer clear(key)
	if s.db != nil {
		if s.key == nil {
			return locked
		}
		db = *s.db
	}
	previous := len(list(authInfo(s.db)["keys"]))
	if len(keys) > max(9, previous) {
		return invalid
	}
	ctx, cancel := context.WithTimeout(s.ctx, 10*time.Second)
	defer cancel()
	wrap, err := s.helper(ctx, object{"action": "seal", "keys": keys, "data": key, "aad": db.aad("hardware"), "previousCount": previous}, false, nil)
	if err != nil {
		return err
	}
	item, err := db.seal(key, encode(names), "key-names")
	if err != nil {
		return err
	}
	a := object{"mode": "yubikey", "keys": keys, "names": item, "key": wrap}
	if vacant {
		a["primaryVacant"] = true
	}
	db.Auth = encode(a)
	if err = s.rotate(db, key); err != nil {
		return err
	}
	s.resetTimer()
	s.notifyState()
	return nil
}

var approvalExpired = errors.New("本次验证已过期，请重新验证")

func (h *hardwareState) clearApproval() {
	h.authorized = [32]byte{}
	h.approved = false
	h.until = time.Time{}
	h.target = ""
	h.pending = nil
}
func (h *hardwareState) checkApproval(db *snapshot) error {
	if h.until.IsZero() || db == nil {
		return invalid
	}
	if sha256.Sum256(db.Auth) != h.authorized {
		return errors.New("配对已更改，请重新操作")
	}
	if !time.Now().Before(h.until) {
		return approvalExpired
	}
	return nil
}
func retainedLabels(names []string, removed int, vacant bool) []string {
	labels := make([]string, 0, len(names)-1)
	for i, label := range names {
		if i == removed {
			continue
		}
		from, to := i, len(labels)
		if vacant {
			from++
		}
		if vacant || removed == 0 {
			to++
		}
		if from != to && (label == "备用钥匙 "+strconv.Itoa(from) || from == 1 && label == "备用钥匙") {
			label = "备用钥匙 " + strconv.Itoa(to)
		}
		labels = append(labels, label)
	}
	return labels
}

func (s *service) manageKeys(w int, ch string, p params) (any, error) {
	h := &s.hardware
	auth := authInfo(s.db)
	keys := list(auth["keys"])
	vacant := flag(auth["primaryVacant"])
	if s.db != nil && s.key == nil {
		return nil, locked
	}
	name := param(p, 1)
	if ch == "security:confirm-key" {
		name = param(p, 0)
	}
	if ch == "security:confirm-key" || ch == "security:rename-key" || ch == "security:pair" {
		if !validLabel(name) {
			return nil, invalid
		}
	}
	name = strings.TrimSpace(name)
	if ch == "security:pair" {
		if len(h.keys) >= 9 || len(keys) > 0 || (len(h.keys) == 0 && param(p, 0) != "primary") || (len(h.keys) > 0 && param(p, 0) != "backup") {
			return nil, invalid
		}
		key, err := s.piv(w, param(p, 0), object{"action": "pair", "keys": h.keys})
		if err != nil {
			return nil, err
		}
		h.keys = append(h.keys, key)
		h.names = append(h.names, name)
		return obj(key)["serial"], nil
	}
	if ch == "security:hardware" {
		if s.db != nil {
			if s.db.mode() != "password" {
				return nil, invalid
			}
			key, err := s.authorize(w, s.db, param(p, 1))
			clear(key)
			if err != nil {
				return nil, err
			}
		}
		minutes := arg[int](p, 0)
		if s.db != nil {
			minutes = s.db.Minutes
		}
		if err := s.saveHardware(h.keys, h.names, false, minutes); err != nil {
			return nil, err
		}
		return s.status(w), nil
	}
	if len(keys) == 0 {
		return nil, invalid
	}
	names, err := s.db.keyNames(s.key)
	if err != nil {
		return nil, err
	}
	idx := -1
	for i, v := range keys {
		if number(obj(v)["serial"]) == arg[int](p, 0) {
			idx = i
		}
	}
	switch ch {
	case "security:verify-switch", "security:prepare-key", "security:remove-key":
		h.clearApproval()
		if ch == "security:remove-key" {
			if idx < 0 || len(keys) < 2 {
				return nil, errors.New("至少保留一把钥匙")
			}
			h.role = "removal"
			h.removal = arg[int](p, 0)
		} else if ch == "security:prepare-key" {
			if len(keys) >= 9 || param(p, 0) != "add" && param(p, 0) != "addPrimary" || param(p, 0) == "addPrimary" && !vacant {
				return nil, invalid
			}
			h.role = "original"
		}
		db := s.db
		key, err := s.authorize(w, db, "")
		clear(key)
		if err != nil {
			return nil, err
		}
		if s.db == nil || !bytes.Equal(s.db.Auth, db.Auth) {
			return nil, keyError
		}
		if ch == "security:remove-key" {
			if idx < 0 || len(keys) < 2 {
				return nil, invalid
			}
			return nil, s.saveHardware(append(keys[:idx], keys[idx+1:]...), retainedLabels(names, idx, vacant), vacant || idx == 0, s.db.Minutes)
		}
		h.approved = ch == "security:verify-switch"
		h.target = param(p, 0)
		h.authorized = sha256.Sum256(db.Auth)
		h.until = time.Now().Add(time.Minute)
		h.pending = nil
		return nil, nil
	case "security:register-key":
		if err := h.checkApproval(s.db); err != nil {
			return nil, err
		}
		h.pending = nil
		if h.target != "add" && h.target != "addPrimary" || len(keys) >= 9 {
			return nil, invalid
		}
		role := "new-backup"
		if h.target == "addPrimary" {
			role = "new-primary"
		}
		k, err := s.piv(w, role, object{"action": "pair", "keys": keys})
		if err != nil {
			return nil, err
		}
		if err := h.checkApproval(s.db); err != nil {
			return nil, err
		}
		h.pending = obj(k)
		return h.pending["serial"], nil
	case "security:confirm-key":
		if err := h.checkApproval(s.db); err != nil {
			return nil, err
		}
		if h.pending == nil {
			return nil, invalid
		}
		if h.target == "addPrimary" && vacant {
			keys = append([]any{h.pending}, keys...)
			names = append([]string{name}, names...)
			vacant = false
		} else {
			keys = append(keys, h.pending)
			names = append(names, name)
		}
		if err := s.saveHardware(keys, names, vacant, s.db.Minutes); err != nil {
			return nil, err
		}
		h.clearApproval()
		return nil, nil
	case "security:rename-key":
		if idx < 0 {
			return nil, invalid
		}
		names[idx] = name
		labels, err := s.db.seal(s.key, encode(names), "key-names")
		if err != nil {
			return nil, err
		}
		auth["names"] = labels
		db := *s.db
		db.Auth = encode(auth)
		if err = s.commit(db, s.key); err != nil {
			return nil, err
		}
		s.notifyState()
		return nil, nil
	default:
		return nil, unsupported
	}
}
func (s *service) fido(w int, ch string, p params) (any, error) {
	if ch == "fido:pin" {
		return s.deviceReply(w, ch, p)
	}
	doc, err := s.read(fidoDoc, object{"version": 1, "entries": []any{}})
	if err != nil {
		return nil, err
	}
	entries := list(doc["entries"])
	switch ch {
	case "fido:list":
		out := []object{}
		for _, v := range entries {
			x := obj(v)
			delete(x, "handle")
			delete(x, "deviceSerial")
			delete(x, "requiresPin")
			out = append(out, x)
		}
		return out, nil
	case "fido:remove-local":
		id := param(p, 0)
		if entry(entries, "id", id) == nil {
			return false, nil
		}
		item := entry(entries, "id", id)
		label := str(item["name"])
		if label == "" {
			label = str(item["username"])
		}
		if label == "" {
			label = str(item["application"])
		}
		if !s.confirmButton(w, "从 TermDesk 移除这条凭据？", label+"\n\n仅移除当前工作区的记录。钥匙上的凭据会保留，再次读取钥匙可恢复。", "从 TermDesk 移除") {
			return false, nil
		}
		return s.runStore(w, "removeHardware", params{encode(item)})
	case "fido:manage":
		action := param(p, 0)
		if action != "read" && action != "create" {
			return nil, invalid
		}
		result, err := s.withDevice(w, "fido", func(d *prompt) (any, error) { return s.helper(d.ctx, object{"action": action}, true, d) })
		if err != nil {
			return nil, err
		}
		latest, err := s.read(fidoDoc, object{"version": 1, "entries": []any{}})
		if err != nil {
			return nil, err
		}
		raw, err := rule("rememberFido", object{"previous": latest, "entries": obj(result)["entries"]})
		var next object
		if err == nil {
			if json.Unmarshal(raw, &next) != nil {
				err = invalid
			} else {
				err = s.write(fidoDoc, next)
			}
		}
		if err != nil {
			state := "凭据已读取，"
			if action == "create" {
				state = "凭据已在钥匙上创建，"
			}
			return nil, errors.New(state + ruleOr(err, errors.New("数据库保存失败")).Error() + "。请重新读取钥匙。")
		}
		s.notifyVaultChanged(w)
		return nil, nil
	}
	return nil, unsupported
}

// PublicKeysCallback runs after host-key verification. A fresh probe must
// succeed before asking for a PIN on a server that requires verification.
type deviceLogin struct {
	signer  *securitySigner
	failure error
	signed  bool
}

func (d *deviceLogin) clearPIN() {
	if d.signer != nil {
		d.signer.clearPIN()
	}
}

func (d *deviceLogin) auth(c *connection, ctx context.Context, candidates []any, forward **elevationAgent) ssh.AuthMethod {
	method := ssh.PublicKeysCallback(func() ([]ssh.Signer, error) {
		if d.signer != nil {
			if !d.signer.touchOnly {
				return nil, nil
			}
			d.signer.forcePin = true
			return []ssh.Signer{d.signer}, nil
		}
		sk, err := c.selectDeviceContext(ctx, candidates)
		if err != nil {
			d.failure = err
			return nil, err
		}
		sk.login = d
		sk.parent = ctx
		d.signer = sk
		*forward = &elevationAgent{c: c, ctx: ctx, pub: sk.pub, device: sk.credential}
		return []ssh.Signer{sk}, nil
	})
	return ssh.RetryableAuthMethod(method, 2)
}

func (c *connection) beginKey(ctx context.Context) error {
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	if ctx.Err() != nil || c.ctx.Err() != nil || c.s.key == nil || c.waitingForKey() {
		return keyError
	}
	if c.s.coolingDown(c.w) {
		return errors.New("YubiKey 正在准备，请稍后重试")
	}
	c.keyWait = ctx
	return nil
}
func (c *connection) waitingForKey() bool {
	return c.keyWait != nil && c.keyWait.Err() == nil && c.ctx.Err() == nil
}

type securitySigner struct {
	login               *deviceLogin
	touchOnly, forcePin bool
	c                   *connection
	pub                 ssh.PublicKey
	credential          object
	matchedPIN          []byte
	parent              context.Context
}

func (k *securitySigner) PublicKey() ssh.PublicKey { return k.pub }
func (k *securitySigner) Sign(_ io.Reader, data []byte) (*ssh.Signature, error) {
	sig, err := k.sign(k.parent, data)
	if err != nil {
		k.login.failure = err
	} else {
		k.login.signed = true
		k.touchOnly = sig.Rest[0]&4 == 0
	}
	return sig, err
}
func (k *securitySigner) clearPIN() { clear(k.matchedPIN); k.matchedPIN = nil }
func (k *securitySigner) sign(parent context.Context, data []byte) (*ssh.Signature, error) {
	c := k.c
	hash := sha256.Sum256(data)
	e := k.credential
	req := object{"action": "sign", "id": e["id"], "application": e["application"], "handle": e["handle"], "publicKey": e["publicKey"], "challenge": hash[:]}
	ctx, cancel := context.WithTimeout(parent, 90*time.Second)
	defer cancel()
	defer k.clearPIN()
	if err := c.beginKey(ctx); err != nil {
		return nil, err
	}
	c.authStage("等待插入 YubiKey")
	if len(k.matchedPIN) > 0 {
		req["pin"] = string(k.matchedPIN)
	} else if k.forcePin || flag(e["requiresPin"]) {
		ready, err := c.s.helper(ctx, object{"action": "detect"}, true, nil)
		if err != nil {
			return nil, err
		}
		if !flag(obj(ready)["deviceReady"]) {
			return nil, keyError
		}
		pin, err := c.requestPin(ctx)
		if err != nil {
			return nil, err
		}
		req["pin"] = pin
	}
	result, err := c.deviceRequest(ctx, req)
	if err != nil {
		return nil, err
	}
	raw, err := base64.StdEncoding.DecodeString(str(result["signature"]))
	if err != nil || len(raw) > 90 {
		return nil, keyError
	}
	if ctx.Err() != nil {
		return nil, keyError
	}
	return checkedSignature(k.pub, raw, data, req["pin"] != nil)
}
func (c *connection) authStage(msg string) {
	c.s.mu.Lock()
	defer c.s.mu.Unlock()
	if !c.waitingForKey() {
		return
	}
	if c.state != "connected" {
		c.status("authenticating", msg)
	} else {
		stage := "insert"
		if msg == "等待触摸 YubiKey" {
			stage = "touch"
		}
		c.event(object{"type": "elevation", "stage": stage})
	}
}
func (c *connection) requestPin(ctx context.Context) (string, error) {
	c.s.mu.Lock()
	if !c.waitingForKey() || ctx.Err() != nil || c.waitingPin {
		c.s.mu.Unlock()
		return "", keyError
	}
	c.pin = make(chan string, 1)
	pinChannel := c.pin
	c.waitingPin = true
	if c.state == "connected" {
		c.event(object{"type": "elevation", "stage": "pin"})
	} else {
		c.status("authenticating", "请输入 YubiKey 的 FIDO2 PIN")
		c.event(object{"type": "fido-pin"})
	}
	c.s.mu.Unlock()
	defer func() { c.s.mu.Lock(); c.waitingPin = false; c.pin = nil; c.s.mu.Unlock() }()
	select {
	case pin := <-pinChannel:
		if ctx.Err() != nil {
			return "", keyError
		}
		c.authStage("等待插入 YubiKey")
		return pin, nil
	case <-ctx.Done():
		return "", keyError
	}
}
func (c *connection) deviceRequest(ctx context.Context, req object) (object, error) {
	for i := 0; i < 2; i++ {
		answer, err := c.s.runDevice(ctx, req, true, nil, func() { c.authStage("等待触摸 YubiKey") })
		if err != nil {
			return nil, err
		}
		if !flag(obj(answer)["pinRequired"]) {
			return obj(answer), nil
		}
		if req["pin"] != nil {
			return nil, keyError
		}
		pin, err := c.requestPin(ctx)
		if err != nil {
			return nil, err
		}
		req["pin"] = pin
	}
	return nil, keyError
}
func (c *connection) selectDeviceContext(parent context.Context, entries []any) (*securitySigner, error) {
	if len(entries) == 0 {
		return nil, keyError
	}
	e := obj(entries[0])
	var pin []byte
	if len(entries) > 1 {
		ctx, cancel := context.WithTimeout(parent, 90*time.Second)
		defer cancel()
		if err := c.beginKey(ctx); err != nil {
			return nil, err
		}
		c.authStage("等待插入 YubiKey")
		candidates := []object{}
		for _, v := range entries {
			x := object{}
			for _, key := range []string{"id", "handle", "application", "requiresPin", "deviceSerial"} {
				if val := obj(v)[key]; val != nil {
					x[key] = val
				}
			}
			candidates = append(candidates, x)
		}
		req := object{"action": "match", "candidates": candidates}
		result, err := c.deviceRequest(ctx, req)
		if err != nil {
			return nil, err
		}
		e = entry(entries, "id", str(result["matched"]))
		pin = []byte(str(req["pin"]))
	}
	pub, _, _, _, err := ssh.ParseAuthorizedKey([]byte(str(e["publicKey"])))
	if err != nil || !strings.HasPrefix(pub.Type(), "sk-") {
		clear(pin)
		return nil, keyError
	}
	return &securitySigner{c: c, pub: pub, credential: e, matchedPIN: pin}, nil
}
func checkedSignature(pub ssh.PublicKey, raw, data []byte, requireUV bool) (*ssh.Signature, error) {
	if len(raw) <= 5 || raw[len(raw)-5]&1 == 0 || requireUV && raw[len(raw)-5]&4 == 0 {
		return nil, keyError
	}
	sig := &ssh.Signature{Format: pub.Type(), Blob: bytes.Clone(raw[:len(raw)-5]), Rest: bytes.Clone(raw[len(raw)-5:])}
	if pub.Verify(data, sig) != nil {
		return nil, keyError
	}
	return sig, nil
}
