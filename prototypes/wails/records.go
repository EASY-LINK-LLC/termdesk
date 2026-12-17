package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/dop251/goja"
	"golang.org/x/crypto/ssh"
)

func (s *service) chooseKey(w int) (any, error) {
	path, err := s.choose(w, "选择 SSH 私钥", false)
	if err != nil || path == "" {
		return nil, err
	}
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() || st.Size() > 1<<20 {
		return nil, errors.New("请选择不超过 1MB 的私钥文件")
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > 1<<20 {
		return nil, invalid
	}
	files := s.windows[w].keyFiles
	for k, v := range files {
		clear(v)
		delete(files, k)
	}
	token := uniqueID()
	files[token] = raw
	return object{"token": token, "name": filepath.Base(path)}, nil
}
func signer(key, phrase string) (ssh.Signer, error) {
	if len(key) > 1<<20 || len(phrase) > 32768 {
		return nil, invalid
	}
	key = strings.TrimSpace(key)
	if strings.HasPrefix(key, "PuTTY-User-Key-File-") {
		return readPPK(key, phrase)
	}
	raw := []byte(key)
	defer clear(raw)
	parsed, err := ssh.ParsePrivateKey(raw)
	var missing *ssh.PassphraseMissingError
	if phrase == "" || !errors.As(err, &missing) {
		return parsed, err
	}
	pass := []byte(phrase)
	defer clear(pass)
	return ssh.ParsePrivateKeyWithPassphrase(raw, pass)
}
func entryIndex(items []any, field, id string) int {
	for i, it := range items {
		if str(obj(it)[field]) == id {
			return i
		}
	}
	return -1
}
func entry(items []any, field, id string) object {
	i := entryIndex(items, field, id)
	if i < 0 {
		return nil
	}
	return obj(items[i])
}
func (s *service) vault() (object, error) {
	return s.read(vaultDoc, object{"version": 1, "entries": []any{}, "bindings": []any{}})
}

// Preserve omitted JS arguments. In particular, an absent expected binding
// accepts any current binding, whereas null explicitly expects no binding.
func (s *service) runStore(w int, channel string, p params) (json.RawMessage, error) {
	if s.key == nil || s.db == nil || s.windows[w] == nil {
		return nil, locked
	}
	args := make(params, len(p))
	var missing []int
	for i, v := range p {
		if len(v) == 0 {
			missing = append(missing, i)
			v = encode(nil)
		}
		args[i] = v
	}
	if missing == nil {
		missing = []int{}
	}
	var docs map[string]sealed
	if json.Unmarshal(s.db.Documents, &docs) != nil {
		return nil, dbError
	}
	raw, err := evaluate("recordRules", object{"channel": channel, "args": args, "missing": missing}, func(vm *goja.Runtime) error {
		read := func(name string) any {
			switch name {
			case document, vaultDoc, snippetDoc, systemDoc, fidoDoc:
			case recoveryDoc:
				if channel != "rootApproved" {
					panic(vm.NewGoError(invalid))
				}
			default:
				panic(vm.NewGoError(invalid))
			}
			item, ok := docs[name]
			if !ok {
				return nil
			}
			plain, err := s.db.open(s.key, item, name)
			if err != nil {
				panic(vm.NewGoError(dbError))
			}
			defer clear(plain)
			return string(plain)
		}
		vm.Set("readDocument", read)
		if channel == "exportApproved" || channel == "rootApproved" {
			vm.Set("readApproved", read)
		}
		vm.Set("takeFile", func(token string) string {
			files := s.windows[w].keyFiles
			value := files[token]
			delete(files, token)
			defer clear(value)
			return base64.StdEncoding.EncodeToString(value)
		})
		vm.Set("inspectPrivateKey", func(text, phrase string) string {
			k, err := signer(text, phrase)
			if err != nil {
				return "null"
			}
			pub := k.PublicKey()
			return string(encode(object{"algorithm": pub.Type(), "public": pub.Marshal()}))
		})
		return vm.Set("createPrivateKey", func(phrase string) string {
			if channel != "vault:generate" {
				return ""
			}
			_, key, err := ed25519.GenerateKey(rand.Reader)
			if err != nil {
				return ""
			}
			defer clear(key)
			var block *pem.Block
			if phrase == "" {
				block, err = ssh.MarshalPrivateKey(key, "")
			} else {
				block, err = ssh.MarshalPrivateKeyWithPassphrase(key, "", []byte(phrase))
			}
			if err != nil {
				return ""
			}
			defer clear(block.Bytes)
			return string(pem.EncodeToMemory(block))
		})
	})
	if err != nil {
		return nil, err
	}
	defer clear(raw)
	var outcome struct {
		Changes map[string]string
		Value   json.RawMessage
		Error   string
	}
	if json.Unmarshal(raw, &outcome) != nil {
		return nil, invalid
	}
	if outcome.Error != "" {
		return nil, errors.New(outcome.Error)
	}
	if len(outcome.Changes) > 0 {
		changes := map[string]json.RawMessage{}
		for name, value := range outcome.Changes {
			switch name {
			case vaultDoc:
				if !strings.HasPrefix(channel, "vault:") && channel != "resolveLogin" && channel != "removeHardware" {
					return nil, invalid
				}
			case snippetDoc:
				if !strings.HasPrefix(channel, "snippets:") {
					return nil, invalid
				}
			case systemDoc:
				if channel != "detectHost" {
					return nil, invalid
				}
			case fidoDoc:
				if channel != "removeHardware" {
					return nil, invalid
				}
			default:
				return nil, invalid
			}
			changes[name] = json.RawMessage(value)
		}
		if err = s.writeRaw(changes); err != nil {
			return nil, err
		}
		if _, ok := changes[vaultDoc]; ok {
			s.notifyVaultChanged(w)
		}
		if _, ok := changes[systemDoc]; ok {
			s.refreshSystems()
		}
	}
	return outcome.Value, nil
}
func (s *service) notifyVaultChanged(owner int) {
	for w := range s.windows {
		if w != owner {
			s.emit(w, "vault:changed")
		}
	}
}
func (s *service) refreshSystems() {
	s.systemRevision++
	snapshot, err := s.workspace("host-systems:list", nil)
	if err == nil {
		s.broadcast("host-systems:changed", snapshot)
	}
}
func (s *service) credentials(w int, h, in object) (object, error) {
	if in == nil {
		return nil, invalid
	}
	for _, k := range []string{"password", "passphrase", "keyToken"} {
		if v, exists := in[k]; exists {
			if _, ok := v.(string); !ok || len([]rune(str(v))) > 8192 {
				return nil, invalid
			}
		}
	}
	for _, k := range []string{"remember", "useSaved"} {
		if v, exists := in[k]; exists {
			if _, ok := v.(bool); !ok {
				return nil, invalid
			}
		}
	}
	raw, err := s.runStore(w, "resolveLogin", params{encode(h), encode(in)})
	if err != nil {
		return nil, err
	}
	defer clear(raw)
	var result object
	if json.Unmarshal(raw, &result) != nil || result == nil {
		return nil, invalid
	}
	if result["hardware"] != nil {
		var devices []any
		for _, v := range append([]any{result["hardware"]}, list(result["backups"])...) {
			if str(obj(v)["handle"]) != "" {
				devices = append(devices, v)
			}
		}
		if len(devices) == 0 {
			return nil, errors.New("请在密钥管理中点击「读取钥匙」，然后重新连接")
		}
		result = object{"device": devices[0], "backups": devices[1:]}
	}
	return result, nil
}
func (s *service) records(w int, ch string, p params) (any, error) {
	id := param(p, 0)
	switch ch {
	case "vault:remove", "vault:unbind":
		v, err := s.vault()
		if err != nil {
			return nil, err
		}
		if ch == "vault:unbind" {
			b := entry(list(v["bindings"]), "hostId", id)
			if b == nil || !s.confirm(w, "解除已移除主机的凭据引用？", str(b["name"])+" · "+str(b["address"])) {
				return nil, nil
			}
			p = params{encode(id), encode(b["credential"])}
		} else {
			e := entry(list(v["entries"]), "id", id)
			if e == nil {
				return nil, nil
			}
			title := str(e["name"])
			if title == "" {
				title = str(e["username"])
			}
			if title == "" {
				title = "未命名凭据"
			}
			if !s.confirmButton(w, "删除这条加密凭据？", title+"\n\n删除不可撤销；本地保存的引用会同时移除，下次连接需要重新输入凭据。不影响当前 SSH 连接，也不会修改服务器。", "删除") {
				return nil, nil
			}
			if len(p) < 2 || len(p[1]) == 0 || bytes.Equal(p[1], encode(nil)) {
				p = params{encode(id), encode(number(e["revision"]))}
			}
		}
	case "vault:export-credential", "vault:reveal-root":
		db := s.db
		password := ""
		if ch == "vault:reveal-root" {
			if db.mode() != "yubikey" {
				return nil, errors.New("请先在安全设置中配对 YubiKey 并启用硬件解锁，再导出 root 密码")
			}
			workspace, err := s.read(document, nil)
			if err != nil {
				return nil, err
			}
			host := entry(list(workspace["hosts"]), "id", id)
			if host == nil || host["protocol"] == "rdp" || host["protocol"] == "serial" {
				return nil, invalid
			}
			ch = "rootApproved"
			p = params{encode(id)}
		} else {
			var revision int
			if len(p) != 3 || json.Unmarshal(p[1], &revision) != nil || revision < 0 || bytes.Equal(p[1], encode(nil)) || json.Unmarshal(p[2], &password) != nil || bytes.Equal(p[2], encode(nil)) {
				return nil, invalid
			}
			p = p[:2]
			ch = "exportApproved"
		}
		key, err := s.authorize(w, db, password)
		clear(key)
		if err != nil {
			return nil, err
		}
		if s.db != db {
			return nil, errors.New("工作区已更改，请重新确认")
		}
	}
	return s.runStore(w, ch, p)
}
