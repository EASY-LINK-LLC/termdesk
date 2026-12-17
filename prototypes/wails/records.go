package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

func endpoint(h object) string {
	fields := []any{strings.ToLower(str(h["address"])), h["port"], h["username"], h["auth"]}
	if h["protocol"] == "rdp" {
		fields = append([]any{"rdp"}, fields...)
		fields = append(fields, str(h["domain"]))
	}
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	e.Encode(fields)
	sum := sha256.Sum256(bytes.TrimSpace(b.Bytes()))
	return hex.EncodeToString(sum[:])
}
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
func (s *service) takeKey(w int, token string) string {
	files := s.windows[w].keyFiles
	raw := files[token]
	delete(files, token)
	defer clear(raw)
	return string(raw)
}
func signer(key, phrase string) (ssh.Signer, error) {
	raw := []byte(key)
	defer clear(raw)
	if phrase == "" {
		return ssh.ParsePrivateKey(raw)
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
func without(items []any, field, id string) []any {
	out := []any{}
	for _, x := range items {
		if obj(x)[field] != id {
			out = append(out, x)
		}
	}
	return out
}
func (s *service) vault() (object, error) {
	return s.read(vaultDoc, object{"version": 1, "entries": []any{}, "bindings": []any{}})
}
func (s *service) lookup(v object, id string) object {
	if !strings.HasPrefix(id, "fido:") {
		return entry(list(v["entries"]), "id", id)
	}
	doc, _ := s.read(fidoDoc, nil)
	e := entry(list(doc["entries"]), "id", strings.TrimPrefix(id, "fido:"))
	if e == nil {
		return nil
	}
	fields := strings.Fields(str(e["publicKey"]))
	if len(fields) < 2 || !strings.HasPrefix(fields[0], "sk-") {
		return nil
	}
	return object{"id": id, "name": e["name"], "username": e["username"], "algorithm": fields[0], "publicKey": e["publicKey"], "kind": "key", "created": 0, "device": e}
}
func metadata(e object, bindings []any) object {
	if e == nil {
		return nil
	}
	out := object{"hasPassphrase": str(e["passphrase"]) != "", "revision": number(e["revision"])}
	for _, k := range []string{"id", "kind", "name", "username", "algorithm", "created", "fingerprint"} {
		if x, ok := e[k]; ok {
			out[k] = x
		}
	}
	hosts := []any{}
	for _, x := range bindings {
		b := obj(x)
		isMain := b["credential"] == e["id"]
		match := isMain
		for _, id := range list(b["alternates"]) {
			if id == e["id"] {
				match = true
			}
		}
		if match {
			hosts = append(hosts, object{"id": b["hostId"], "name": b["name"], "address": b["address"], "primary": isMain})
		}
	}
	out["hosts"] = hosts
	return out
}
func validBinding(v, h object) object {
	b := entry(list(v["bindings"]), "hostId", str(h["id"]))
	if b["endpoint"] != endpoint(h) {
		return nil
	}
	return b
}
func (s *service) credentials(w int, h, in object) (object, error) {
	if in == nil {
		return nil, invalid
	}
	v, err := s.vault()
	if err != nil {
		return nil, err
	}
	id := str(in["credentialId"])
	if flag(in["useSaved"]) {
		id = str(validBinding(v, h)["credential"])
		if id == "" {
			return nil, errors.New("此主机没有可用的已保存凭据")
		}
	}
	if id != "" {
		e := s.lookup(v, id)
		bound := validBinding(v, h)["credential"] == id
		if e == nil || e["kind"] != h["auth"] || !bound && (str(e["username"]) == "" || e["username"] != h["username"]) {
			return nil, errors.New("凭据与登录方式或账号不匹配")
		}
		if flag(in["useSaved"]) && e["device"] != nil {
			for _, alt := range list(validBinding(v, h)["alternates"]) {
				if other := s.lookup(v, str(alt)); other["device"] != nil && other["username"] == h["username"] {
					e["backups"] = append(list(e["backups"]), other["device"])
				}
			}
		}
		return e, nil
	}
	e := object{"username": h["username"], "name": h["name"], "kind": h["auth"]}
	if h["auth"] == "key" {
		e["privateKey"] = s.takeKey(w, str(in["keyToken"]))
		if e["privateKey"] == "" {
			return nil, errors.New("请重新选择私钥")
		}
		if str(in["passphrase"]) != "" {
			e["passphrase"] = in["passphrase"]
		}
	} else {
		e["password"] = str(in["password"])
	}
	if flag(in["remember"]) {
		if err := s.saveEntry(v, e, h); err != nil {
			return nil, err
		}
	}
	return e, nil
}
func bind(v, h object, id string, alts []any) {
	bindings := without(list(v["bindings"]), "hostId", str(h["id"]))
	if id != "" {
		b := object{"hostId": h["id"], "endpoint": endpoint(h), "credential": id, "name": h["name"], "address": h["address"]}
		if len(alts) > 0 {
			b["alternates"] = alts
		}
		bindings = append(bindings, b)
	}
	v["bindings"] = bindings
}
func (s *service) saveEntry(v, e, h object) error {
	if strings.TrimSpace(str(e["name"])) == "" || len([]rune(str(e["name"]))) > 120 || str(e["username"]) == "" || len(str(e["username"])) > 256 || len(str(e["password"])) > 8192 || len(str(e["passphrase"])) > 8192 {
		return invalid
	}
	if e["kind"] == "key" {
		if len(str(e["privateKey"])) > 1<<20 {
			return invalid
		}
		k, err := signer(str(e["privateKey"]), str(e["passphrase"]))
		if err != nil {
			return errors.New("私钥或私钥口令无效")
		}
		pub := k.PublicKey()
		e["publicKey"] = strings.TrimSpace(string(ssh.MarshalAuthorizedKey(pub)))
		e["algorithm"] = pub.Type()
		e["fingerprint"] = ssh.FingerprintSHA256(pub)
	} else if e["kind"] != "password" || str(e["password"]) == "" {
		return invalid
	}
	if e["id"] == nil {
		if len(list(v["entries"])) >= 256 {
			return invalid
		}
		e["id"] = uniqueID()
		e["created"] = time.Now().UnixMilli()
		v["entries"] = append(list(v["entries"]), e)
	}
	if h != nil {
		bind(v, h, str(e["id"]), nil)
	}
	if err := s.write(vaultDoc, v); err != nil {
		return err
	}
	s.broadcast("vault:changed")
	return nil
}
func (s *service) records(w int, ch string, p params) (any, error) {
	id := param(p, 0)
	if strings.HasPrefix(ch, "snippets:") {
		doc, err := s.read(snippetDoc, object{"version": 1, "entries": []any{}})
		if err != nil {
			return nil, err
		}
		items := list(doc["entries"])
		if ch == "snippets:list" {
			return items, nil
		}
		in := arg[object](p, 0)
		var value any
		if ch == "snippets:save" {
			name, cmd := strings.TrimSpace(str(in["name"])), strings.ReplaceAll(str(in["command"]), "\r\n", "\n")
			if name == "" || len(name) > 128 || strings.TrimSpace(cmd) == "" || len(cmd) > 8192 {
				return nil, invalid
			}
			id = str(in["id"])
			if old := entry(items, "command", cmd); old != nil && old["id"] != id {
				if id == "" {
					return old, nil
				}
				return nil, invalid
			}
			now := time.Now().UnixMilli()
			row := entry(items, "id", id)
			if id == "" {
				if len(items) >= 1000 {
					return nil, invalid
				}
				row = object{"id": uniqueID(), "createdAt": now}
				items = append(items, row)
			}
			if row == nil || in["expectedUpdatedAt"] != nil && row["updatedAt"] != in["expectedUpdatedAt"] {
				return nil, invalid
			}
			row["updatedAt"] = now
			row["name"] = name
			row["command"] = cmd
			value = row
		} else if ch == "snippets:remove" {
			if len(p) > 1 && string(p[1]) != "null" && number(entry(items, "id", id)["updatedAt"]) != arg[int](p, 1) {
				return nil, invalid
			}
			items = without(items, "id", id)
		} else {
			return nil, unsupported
		}
		doc["entries"] = items
		return value, s.write(snippetDoc, doc)
	}
	v, err := s.vault()
	if err != nil {
		return nil, err
	}
	items, bindings := list(v["entries"]), list(v["bindings"])
	e := s.lookup(v, id)
	switch ch {
	case "vault:list", "vault:yubikey-hosts":
		result := []any{}
		if ch == "vault:yubikey-hosts" {
			for _, x := range bindings {
				if strings.HasPrefix(str(obj(x)["credential"]), "fido:") {
					result = append(result, obj(x)["hostId"])
				}
			}
			return result, nil
		}
		for _, x := range items {
			result = append(result, metadata(obj(x), bindings))
		}
		if arg[bool](p, 0) {
			d, _ := s.read(fidoDoc, nil)
			for _, x := range list(d["entries"]) {
				if f := s.lookup(v, "fido:"+str(obj(x)["id"])); f != nil {
					result = append(result, metadata(f, bindings))
				}
			}
		}
		return result, nil
	case "vault:host":
		b := validBinding(v, arg[object](p, 0))
		m := metadata(s.lookup(v, str(b["credential"])), bindings)
		if m != nil && m["username"] != nil {
			m["username"] = arg[object](p, 0)["username"]
		}
		if m != nil && b["alternates"] != nil {
			m["alternates"] = b["alternates"]
		}
		return m, nil
	case "vault:public":
		if e == nil || e["kind"] != "key" {
			return nil, invalid
		}
		return e["publicKey"], nil
	case "vault:reveal-root":
		db := s.db
		if db.mode() != "yubikey" {
			return nil, errors.New("需要使用 YubiKey 验证")
		}
		key, err := s.authorize(w, db, "")
		if err != nil || s.db != db {
			clear(key)
			return nil, invalid
		}
		defer clear(key)
		data, err := db.contents(key)
		if err != nil {
			return nil, err
		}
		var workspace object
		if json.Unmarshal([]byte(data[document]), &workspace) != nil {
			return nil, invalid
		}
		h := entry(list(workspace["hosts"]), "id", id)
		if h == nil || h["protocol"] == "rdp" || h["protocol"] == "serial" {
			return nil, invalid
		}
		var records []object
		json.Unmarshal([]byte(data["host-root-passwords-v1.json"]), &records)
		for _, item := range records {
			if item["hostId"] == id && strings.EqualFold(str(item["address"]), str(h["address"])) && item["port"] == h["port"] {
				return item["password"], nil
			}
		}
		if h["username"] == "root" && h["auth"] == "password" {
			b := validBinding(v, h)
			if selected := s.lookup(v, str(b["credential"])); selected["kind"] == "password" {
				return selected["password"], nil
			}
		}
		return nil, errors.New("该主机没有保存的 root 密码")
	case "vault:export-credential":
		if e == nil || e["device"] != nil || number(e["revision"]) != arg[int](p, 1) {
			return nil, invalid
		}
		db := s.db
		key, err := s.authorize(w, db, param(p, 2))
		clear(key)
		if err != nil || s.db != db {
			return nil, invalid
		}
		if e["kind"] == "key" {
			return e["privateKey"], nil
		}
		return e["password"], nil
	case "vault:bind":
		h := arg[object](p, 0)
		id = param(p, 1)
		alts := arg[[]any](p, 3)
		current := entry(bindings, "hostId", str(h["id"]))
		if len(p) > 2 && len(p[2]) > 0 {
			old := arg[any](p, 2)
			if expected, ok := old.([]any); ok {
				actual := []any{}
				if current != nil {
					actual = append(actual, current["credential"])
					actual = append(actual, list(current["alternates"])...)
				}
				if !bytes.Equal(encode(expected), encode(actual)) {
					return nil, errors.New("主机凭据关联已变化，请刷新后重试")
				}
			} else if old != current["credential"] && current["credential"] != id {
				return nil, invalid
			}
		}
		if (len(p) < 4 || len(p[3]) == 0) && current["credential"] == id {
			alts = list(current["alternates"])
		}
		if str(h["id"]) == "" {
			return nil, invalid
		}
		if id != "" {
			seen := map[string]bool{}
			for _, a := range append([]any{id}, alts...) {
				k := s.lookup(v, str(a))
				if k == nil || seen[str(a)] || k["kind"] != h["auth"] || k["username"] != h["username"] || len(alts) > 0 && k["device"] == nil {
					return nil, invalid
				}
				seen[str(a)] = true
			}
		}
		bind(v, h, id, alts)
	case "vault:unbind":
		v["bindings"] = without(bindings, "hostId", id)
	case "vault:remove":
		if e == nil || e["device"] != nil || len(p) > 1 && string(p[1]) != "null" && arg[int](p, 1) != number(e["revision"]) {
			return nil, invalid
		}
		v["entries"] = without(items, "id", id)
		v["bindings"] = without(bindings, "credential", id)
	case "vault:rename":
		if e == nil || e["device"] != nil || len(param(p, 1)) > 120 {
			return nil, invalid
		}
		e["name"] = param(p, 1)
		e["revision"] = number(e["revision"]) + 1
	case "vault:generate", "vault:save", "vault:update":
		in := arg[object](p, 0)
		if ch == "vault:update" {
			in = arg[object](p, 1)
			if e == nil || e["device"] != nil || number(in["expectedRevision"]) != number(e["revision"]) {
				return nil, invalid
			}
			if in["username"] != nil && in["username"] != e["username"] {
				v["bindings"] = without(bindings, "credential", id)
			}
			e["revision"] = number(e["revision"]) + 1
		} else {
			e = object{"kind": in["kind"]}
		}
		if ch == "vault:generate" {
			_, key, err := ed25519.GenerateKey(rand.Reader)
			if err != nil {
				return nil, err
			}
			defer clear(key)
			var block *pem.Block
			pass := param(p, 1)
			if pass != "" {
				block, err = ssh.MarshalPrivateKeyWithPassphrase(key, "", []byte(pass))
			} else {
				block, err = ssh.MarshalPrivateKey(key, "")
			}
			if err != nil {
				return nil, invalid
			}
			in = object{"name": id, "username": param(p, 2), "passphrase": pass, "privateKey": string(pem.EncodeToMemory(block))}
			e["kind"] = "key"
		}
		for _, k := range []string{"name", "username", "password", "passphrase", "privateKey"} {
			if in[k] != nil {
				e[k] = in[k]
			}
		}
		if token := str(in["keyToken"]); token != "" {
			e["privateKey"] = s.takeKey(w, token)
		}
		if err = s.saveEntry(v, e, nil); err != nil {
			return nil, err
		}
		return metadata(e, bindings), nil
	default:
		return nil, unsupported
	}
	if err = s.write(vaultDoc, v); err != nil {
		return nil, err
	}
	s.broadcast("vault:changed")
	return nil, nil
}
