package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"time"
	"unicode/utf8"
)

const (
	vaultDoc   = "credentials-v1.json"
	snippetDoc = "snippets-v1.json"
	systemDoc  = "host-systems-v1.json"
	fidoDoc    = "fido-credentials-v1.json"
)

var dbError = errors.New("无法校验或写入工作区数据库")

func (s *service) verifyResources() error {
	data, err := assets.ReadFile("assets/security-resources.json")
	if err != nil {
		return dbError
	}
	var hashes map[string]map[string]string
	platform := map[string]string{"darwin": "darwin-arm64", "windows": "win32-x64"}[runtime.GOOS]
	if json.Unmarshal(data, &hashes) != nil || len(hashes[platform]) < 2 {
		return dbError
	}
	for name, digest := range hashes[platform] {
		path := filepath.Join(s.root, "security", name)
		st, err := os.Lstat(path)
		if err != nil || !st.Mode().IsRegular() {
			return dbError
		}
		data, err := os.ReadFile(path)
		sum := sha256.Sum256(data)
		if err != nil || hex.EncodeToString(sum[:]) != digest {
			return dbError
		}
	}
	return nil
}
func (s *service) secureCommand(ctx context.Context, args ...string) *exec.Cmd {
	file := "termdesk-security"
	if runtime.GOOS == "windows" {
		file += ".exe"
	}
	cmd := exec.CommandContext(ctx, filepath.Join(s.root, "security", file), args...)
	cmd.Dir = filepath.Dir(cmd.Path)
	cmd.Env = []string{}
	if runtime.GOOS == "windows" {
		cmd.Env = []string{"SystemRoot=" + os.Getenv("SystemRoot")}
	}
	hideService(cmd)
	return cmd
}
func (s *service) sql(mode, path string, input []byte) ([]byte, error) {
	ctx, cancel := context.WithTimeout(s.ctx, 30*time.Second)
	defer cancel()
	cmd := s.secureCommand(ctx, mode, path)
	cmd.Stdin = bytes.NewReader(input)
	out, err := cmd.Output()
	if err != nil || len(out) > 128<<20 {
		return nil, dbError
	}
	return out, nil
}
func backupFilters() []object {
	return []object{{"name": "TermDesk 数据库", "extensions": []string{"db"}}}
}
func databaseInfo(path string) (os.FileInfo, error) {
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() || st.Size() < 512 || st.Size() > 144<<20 {
		return nil, dbError
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		if _, err = os.Lstat(path + suffix); !os.IsNotExist(err) {
			return nil, dbError
		}
	}
	// Stat an open handle so Windows captures the file ID before any rename.
	f, err := os.Open(path)
	if err != nil {
		return nil, dbError
	}
	defer f.Close()
	return f.Stat()
}
func (s *service) readBackup(path string) (*snapshot, os.FileInfo, error) {
	info, err := databaseInfo(path)
	if err != nil {
		return nil, nil, dbError
	}
	data, err := s.sql("read", path, nil)
	var db snapshot
	if err != nil || json.Unmarshal(data, &db) != nil || !db.validHeader() {
		return nil, nil, dbError
	}
	return &db, info, nil
}

var recordID = regexp.MustCompile("^[a-f0-9-]{36}$")

func (item sealed) valid() bool {
	return len(item.IV) == 12 && len(item.Tag) == 16 && len(item.Ciphertext) > 0 && len(item.Ciphertext) <= 16000000
}

// Reject malformed backup metadata before asking for any device touch.
func (db *snapshot) validHeader() bool {
	if db.Version != 1 || !recordID.MatchString(db.ID) || !validMinutes(db.Minutes) || len(db.MAC) != 32 {
		return false
	}
	var docs map[string]sealed
	if json.Unmarshal(db.Documents, &docs) != nil || docs == nil {
		return false
	}
	for name, v := range docs {
		switch name {
		case document, vaultDoc, snippetDoc, systemDoc, fidoDoc, recoveryDoc, "known-hosts-v1.json", "known-rdp-certificates-v1.json", "vmrack-v1.json", "rdp-keys-v1.json":
		default:
			return false
		}
		if !v.valid() {
			return false
		}
	}
	switch db.mode() {
	case "password":
		var a passwordAuth
		return json.Unmarshal(db.Auth, &a) == nil && len(a.Salt) == 16 && a.Key.valid() && len(a.Key.Ciphertext) == 32
	case "yubikey":
		var a struct {
			Keys []struct {
				Serial uint32
				Public string
			}
			Key           string
			Names         *sealed
			PrimaryVacant bool
		}
		if json.Unmarshal(db.Auth, &a) != nil || len(a.Key) == 0 || len(a.Key) > 16384 || len(a.Keys) < 1 || len(a.Keys) > 100 || a.Names != nil && !a.Names.valid() {
			return false
		}
		ids := map[uint32]bool{}
		public := map[string]bool{}
		for _, k := range a.Keys {
			data, err := base64.StdEncoding.DecodeString(k.Public)
			if k.Serial == 0 || ids[k.Serial] || public[k.Public] || err != nil || len(data) != 65 || data[0] != 4 || base64.StdEncoding.EncodeToString(data) != k.Public {
				return false
			}
			ids[k.Serial] = true
			public[k.Public] = true
		}
		return true
	}
	return false
}
func (s *service) persist(db *snapshot, path string, exclusive bool) error {
	data := encode(db)
	if len(data) == 0 || len(data) > 128<<20 {
		return dbError
	}
	tmp := filepath.Join(filepath.Dir(path), ".td-"+uniqueID()+".tmp")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return dbError
	}
	f.Close()
	defer os.Remove(tmp)
	if _, err = s.sql("create", tmp, data); err != nil {
		return err
	}
	back, err := s.sql("read", tmp, nil)
	if err != nil || !bytes.Equal(data, back) {
		return dbError
	}
	next, err := databaseInfo(tmp)
	if err != nil {
		return dbError
	}
	if exclusive {
		err = os.Link(tmp, path)
	} else {
		// Electron and Wails have separate single-instance locks. Reject a
		// stale snapshot if another client changed the file since we read it.
		current, statErr := databaseInfo(path)
		if statErr != nil || s.dbFile == nil || !os.SameFile(current, s.dbFile) ||
			current.Size() != s.dbFile.Size() || !current.ModTime().Equal(s.dbFile.ModTime()) {
			return errors.New("工作区数据库已变更或正在使用，已停止保存。请退出其他版本后重新打开 TermDesk。")
		}
		err = os.Rename(tmp, path)
	}
	if err != nil {
		return dbError
	}
	if path == s.databaseFile() {
		s.dbFile = next
	}
	return nil
}
func (db *snapshot) mode() string {
	var x struct{ Mode string }
	json.Unmarshal(db.Auth, &x)
	return x.Mode
}
func validMinutes(m int) bool { return m == 0 || m == 1 || m == 5 || m == 10 || m == 30 }
func (db *snapshot) validate(key []byte) error {
	if len(key) != 32 || !hmac.Equal(db.MAC, db.sign(key)) {
		return dbError
	}
	docs, err := db.contents(key)
	if err != nil {
		return err
	}
	for _, plain := range docs {
		if len(plain) > 16000000 {
			return dbError
		}
	}
	_, err = rule("validate", docs)
	return err
}
func (s *service) read(name string, base object) (object, error) {
	if s.key == nil {
		return nil, locked
	}
	var docs map[string]sealed
	if json.Unmarshal(s.db.Documents, &docs) != nil {
		return nil, dbError
	}
	item, ok := docs[name]
	if !ok {
		return base, nil
	}
	raw, err := s.db.open(s.key, item, name)
	if err != nil {
		return nil, dbError
	}
	defer clear(raw)
	var out object
	if json.Unmarshal(raw, &out) != nil || out == nil {
		return nil, dbError
	}
	return out, nil
}
func (s *service) commit(db snapshot, key []byte) error {
	db.MAC = db.sign(key)
	if err := s.persist(&db, s.databaseFile(), s.db == nil); err != nil {
		return err
	}
	s.db = &db
	return nil
}
func (s *service) write(name string, data object) error {
	return s.writeDocuments(map[string]object{name: data})
}
func (s *service) resetTimer() {
	if s.timer != nil {
		s.timer.Stop()
	}
	s.deadline = time.Time{}
	if s.key == nil || s.db.Minutes == 0 {
		return
	}
	delay := time.Duration(s.db.Minutes) * time.Minute
	s.deadline = time.Now().Add(delay)
	s.timer = time.AfterFunc(delay, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if !s.deadline.IsZero() && !time.Now().Before(s.deadline) {
			s.lock()
		}
	})
}

const brokenDB = "无法读取 TermDesk 数据库，请恢复完整备份后重试。"

func (s *service) status(w int) object {
	if s.dbFailure {
		return object{"configured": true, "locked": true, "error": brokenDB, "lockMinutes": 5, "lockEpoch": s.epoch}
	}
	v := object{"configured": s.db != nil, "locked": s.key == nil, "lockMinutes": 5, "lockEpoch": s.epoch}
	if s.owner != 0 && s.owner != w {
		v["otherTask"] = s.task
	}
	if s.db != nil {
		v["mode"] = s.db.mode()
		v["lockMinutes"] = s.db.Minutes
		if s.key != nil && s.db.mode() == "yubikey" {
			s.keyStatus(v)
		}
	}
	return v
}
func (s *service) notifyState() {
	for w := range s.windows {
		s.emit(w, "security:state", s.status(w))
	}
}
func (s *service) endTask() {
	s.hardware.reset()
	s.token = ""
	s.task = ""
	s.owner = 0
	for _, win := range s.windows {
		win.backup = nil
	}
}
func (s *service) lock() {
	s.epoch++
	if s.key != nil && s.unlockWait == nil {
		s.unlockWait = make(chan struct{})
	}
	clear(s.key)
	s.key = nil
	s.resetTimer()
	s.endTask()
	for w, win := range s.windows {
		for _, cancel := range win.calls {
			cancel()
		}
		win.abortDrop()
		win.pending = nil
		for k, v := range win.keyFiles {
			clear(v)
			delete(win.keyFiles, k)
		}
		for id, c := range s.sessions {
			if c.w == w {
				c.cancelActions()
			}
			if c.w == w && c.state != "connected" {
				s.closeSSH(id)
			}
		}
	}
	for _, d := range s.desktops {
		d.cancelFiles()
		d.visible = false
		d.focused = false
		d.clipboard = false
		d.clearBoard()
		d.send(object{"type": "clipboard-enable", "enabled": false})
		d.pause()
	}
	// As in Electron, established serial sessions and accepted SFTP jobs
	// survive a workspace lock. Pending overwrite dialogs wait for unlock.
	s.notifyState()
}
func (s *service) authorize(w int, db *snapshot, password string) ([]byte, error) {
	if db == nil {
		return nil, invalid
	}
	var key []byte
	var err error
	if db.mode() == "password" {
		if n := utf8.RuneCountInString(password); n < 8 || n > 1024 {
			return nil, errors.New("主密码请输入 8–1024 个字符")
		}
		if s.failures > 0 {
			time.Sleep(time.Duration(min(1000, s.failures*150)) * time.Millisecond)
		}
		key, err = db.unlock(password)
		if err != nil {
			s.failures++
			return nil, errors.New("主密码错误或数据库已损坏")
		}
	} else {
		key, err = s.openHardware(w, db)
	}
	if err != nil {
		return nil, err
	}
	if err = db.validate(key); err == nil && db.mode() == "yubikey" {
		_, err = db.keyNames(key)
	}
	if err != nil {
		clear(key)
		return nil, err
	}
	return key, nil
}
func (s *service) security(w int, ch string, p params) (any, error) {
	if s.dbFailure && ch != "security:status" && ch != "security:lock" && ch != "security:activity" {
		return nil, errors.New(brokenDB)
	}
	win := s.windows[w]
	a := param(p, 0)
	minutes := arg[int](p, 0)
	switch ch {
	case "security:status":
		return s.status(w), nil
	case "security:focus":
		if s.owner != 0 {
			_, err := s.ask(s.owner, "focus", object{})
			return nil, err
		}
		return nil, nil
	case "security:activity":
		if flag(win.geometry["focused"]) && !flag(win.geometry["minimized"]) {
			s.resetTimer()
		}
		return nil, nil
	case "security:lock":
		s.lock()
		return s.status(w), nil
	case "security:begin":
		switch a {
		case "pair", "manage", "password", "import", "export":
		default:
			return nil, invalid
		}
		if s.key == nil && (s.db != nil || a != "pair" && a != "import") {
			return nil, locked
		}
		if s.owner != 0 || !recordID.MatchString(param(p, 1)) {
			return nil, errors.New("另一项安全操作正在进行")
		}
		s.task = a
		s.owner = w
		s.token = param(p, 1)
		s.notifyState()
		return nil, nil
	case "security:end":
		if s.owner == w && a == s.token {
			s.endTask()
			s.notifyState()
		}
		return nil, nil
	case "security:cancel", "security:select-device":
		return s.deviceReply(w, ch, p)
	case "security:setup":
		m := arg[int](p, 1)
		if s.db != nil || !validMinutes(m) || len(p) != 2 || string(p[1]) != string(encode(m)) {
			return nil, invalid
		}
		db, key, err := emptySnapshot(a, m)
		if err != nil {
			return nil, errors.New("主密码请输入 8–1024 个字符")
		}
		if err = s.commit(*db, key); err != nil {
			clear(key)
			return nil, err
		}
		s.key = key
		s.failures = 0
	case "security:unlock":
		if s.key != nil || s.db == nil {
			return nil, invalid
		}
		db := s.db
		key, err := s.authorize(w, db, a)
		if err != nil {
			return nil, err
		}
		if db != s.db || s.key != nil {
			clear(key)
			return nil, invalid
		}
		s.key = key
		s.failures = 0
		if s.unlockWait != nil {
			close(s.unlockWait)
			s.unlockWait = nil
		}
		for _, c := range s.sessions {
			c.flow.Broadcast()
		}
		for _, d := range s.desktops {
			d.send(object{"type": "suspend", "locked": false})
			d.requestCertificate()
		}
	case "security:minutes":
		if s.key == nil || !validMinutes(minutes) || len(p) != 1 || !bytes.Equal(p[0], encode(minutes)) {
			return nil, invalid
		}
		db := *s.db
		db.Minutes = minutes
		if err := s.commit(db, s.key); err != nil {
			return nil, err
		}
	case "database:open-directory":
		if s.key == nil {
			return nil, locked
		}
		_, err := s.ask(w, "openPath", object{"path": s.profile})
		return nil, err
	default:
		if s.owner != w || s.token == "" || param(p, len(p)-1) != s.token {
			return nil, invalid
		}
		task := map[string]string{"security:password": "password", "security:verify-switch": "password", "security:pair": "pair", "security:hardware": "pair", "security:prepare-key": "manage", "security:register-key": "manage", "security:remove-key": "manage", "security:rename-key": "manage", "security:confirm-key": "manage"}[ch]
		if task != "" && task != s.task {
			return nil, invalid
		}
		switch ch {
		case "database:export":
			if s.key == nil || s.task != "export" {
				return nil, locked
			}
			r, err := s.ask(w, "save", object{"title": "备份数据库", "filters": backupFilters(), "defaultPath": "TermDesk-backup-" + time.Now().Format("2006-01-02") + ".db"})
			if err != nil || flag(r["canceled"]) {
				return false, err
			}
			path := str(r["filePath"])
			if !filepath.IsAbs(path) || s.owner != w || s.token != a {
				return nil, invalid
			}
			err = s.persist(s.db, path, true)
			return err == nil, err
		case "database:select":
			if s.task != "import" {
				return nil, invalid
			}
			win.backup = nil
			path, err := s.choose(w, "选择 TermDesk 数据库备份", false)
			if err != nil || path == "" {
				return nil, err
			}
			if path == s.databaseFile() || s.owner != w || s.token != a {
				return nil, invalid
			}
			db, _, err := s.readBackup(path)
			if err != nil {
				return nil, err
			}
			win.backup = db
			return object{"mode": db.mode(), "name": filepath.Base(path)}, nil
		case "database:import":
			db := win.backup
			if db == nil || s.task != "import" {
				return nil, invalid
			}
			s.hardware.role = "backup-file"
			key, err := s.authorize(w, db, a)
			if err != nil {
				return nil, err
			}
			if s.db != nil {
				defer clear(key)
				return s.merge(db, key)
			}
			if err = s.commit(*db, key); err != nil {
				clear(key)
				return nil, err
			}
			s.key = key
			s.failures = 0
			s.resetTimer()
			s.notifyState()
			return true, nil
		case "security:password":
			if s.key == nil {
				return nil, locked
			}
			if s.db.mode() == "yubikey" {
				if !s.hardware.approved {
					return nil, invalid
				}
				if err := s.hardware.checkApproval(s.db); err != nil {
					return nil, err
				}
			}
			if s.db.mode() == "password" {
				key, err := s.authorize(w, s.db, a)
				if err != nil {
					return nil, err
				}
				clear(key)
			}
			db := *s.db
			auth := passwordAuth{Mode: "password", Salt: randomBytes(16)}
			wrap, err := derive(param(p, 1), auth.Salt)
			if err != nil {
				return nil, err
			}
			defer clear(wrap)
			next := randomBytes(32)
			defer clear(next)
			auth.Key, err = db.seal(wrap, next, "password")
			if err != nil {
				return nil, err
			}
			db.Auth = encode(auth)
			if err = s.rotate(db, next); err != nil {
				return nil, err
			}
			s.hardware.clearApproval()
		default:
			return s.manageKeys(w, ch, p)
		}
	}
	s.resetTimer()
	s.notifyState()
	return s.status(w), nil
}
func (s *service) workspace(ch string, p params) (any, error) {
	if ch == "host-systems:list" {
		v, err := s.read(systemDoc, object{"systems": object{}})
		return object{"revision": s.systemRevision, "systems": v["systems"]}, err
	}
	data, err := s.read(document, nil)
	if err != nil {
		return nil, err
	}
	if ch == "workspace:save" {
		if data == nil {
			data = object{"version": 1, "theme": "dark", "demo": false, "hosts": []any{}, "groups": []any{}}
		}
		raw, err := rule("workspace", object{"edit": arg[object](p, 0), "base": arg[object](p, 1), "current": data})
		if err != nil {
			return nil, err
		}
		var next object
		json.Unmarshal(raw, &next)
		if next == nil || number(next["version"]) != 1 || list(next["hosts"]) == nil || list(next["groups"]) == nil {
			return nil, invalid
		}
		if err = s.write(document, next); err != nil {
			return nil, err
		}
		data = next
		s.revision++
	} else if data != nil {
		raw, err := rule("readWorkspace", data)
		if err != nil {
			return nil, err
		}
		data = nil
		if json.Unmarshal(raw, &data) != nil {
			return nil, invalid
		}
	}
	out := object{"revision": s.revision, "data": data}
	if ch == "workspace:save" {
		s.broadcast("workspace:changed", out)
	}
	return out, nil
}

// Rotate the data key with the unlock method or recipient set. Keep the
// previous key and sealed documents live until the replacement is durable.
func (s *service) rotate(db snapshot, next []byte) error {
	var docs map[string]sealed
	if json.Unmarshal(db.Documents, &docs) != nil || docs == nil {
		return dbError
	}
	for name, item := range docs {
		plain, err := db.open(s.key, item, name)
		if err != nil {
			return dbError
		}
		sealed, err := db.seal(next, plain, name)
		clear(plain)
		if err != nil {
			return err
		}
		docs[name] = sealed
	}
	// Session-only secrets follow the same rotation, but never reach disk.
	rotated := map[*sealed]sealed{}
	rewrap := func(v *sealed, label string) error {
		if len(v.IV) == 0 {
			return nil
		}
		plain, err := db.open(s.key, *v, label)
		if err != nil {
			return err
		}
		defer clear(plain)
		fresh, err := db.seal(next, plain, label)
		if err == nil {
			rotated[v] = fresh
		}
		return err
	}
	for _, c := range s.sessions {
		if c.verifying != nil || c.approval != nil || c.jobs["account"] != nil {
			return errors.New("请先完成当前账户操作或提权验证")
		}
		if err := rewrap(&c.draft, "draft/"+c.id); err != nil {
			return err
		}
		if c.forward != nil {
			if err := rewrap(&c.forward.material, "elevation/"+c.id); err != nil {
				return err
			}
		}
	}
	db.Documents = encode(docs)
	if err := s.commit(db, next); err != nil {
		return err
	}
	for old, fresh := range rotated {
		*old = fresh
	}
	clear(s.key)
	s.key = bytes.Clone(next)
	return nil
}
func (s *service) writeDocuments(changes map[string]object) error {
	raw := map[string]json.RawMessage{}
	for k, v := range changes {
		raw[k] = encode(v)
	}
	return s.writeRaw(raw)
}
func (s *service) writeRaw(changes map[string]json.RawMessage) error {
	if s.key == nil {
		return locked
	}
	db := *s.db
	var docs map[string]sealed
	if json.Unmarshal(db.Documents, &docs) != nil || docs == nil {
		return dbError
	}
	// An endpoint change or deletion invalidates the associated recovery
	// password in the very same commit. Explicit account updates take priority.
	if workspace, ok := changes[document]; ok {
		if blob, stored := docs[recoveryDoc]; stored && changes[recoveryDoc] == nil {
			roots, err := db.open(s.key, blob, recoveryDoc)
			if err != nil {
				return dbError
			}
			defer clear(roots)
			retained, err := rule("retainedRoots", object{"workspace": workspace, "roots": string(roots)})
			if err != nil {
				return err
			}
			if string(retained) != "null" {
				changes[recoveryDoc] = retained
			}
		}
	}
	for name, v := range changes {
		plain := v
		defer clear(plain)
		if len(plain) == 0 || len(plain) > 16000000 {
			return dbError
		}
		if _, err := rule("validate", object{name: string(plain)}); err != nil {
			return err
		}
		item, err := db.seal(s.key, plain, name)
		if err != nil {
			return err
		}
		docs[name] = item
	}
	db.Documents = encode(docs)
	return s.commit(db, s.key)
}
