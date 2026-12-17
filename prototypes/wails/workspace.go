package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"golang.org/x/crypto/scrypt"
	"unicode/utf8"
)

// Match the password-mode envelope in src/main/workspaceDatabase.ts. Never
// reserialise the auth/documents objects before checking their ordered MAC.
type sealed struct {
	IV         []byte `json:"iv"`
	Tag        []byte `json:"tag"`
	Ciphertext []byte `json:"ciphertext"`
}
type passwordAuth struct {
	Mode string `json:"mode"`
	Salt []byte `json:"salt"`
	Key  sealed `json:"key"`
}
type snapshot struct {
	Version   int             `json:"version"`
	ID        string          `json:"id"`
	Auth      json.RawMessage `json:"auth"`
	Minutes   int             `json:"lockMinutes"`
	Documents json.RawMessage `json:"documents"`
	MAC       []byte          `json:"mac"`
}

const document = "workspace-v1.json"

var invalid = errors.New("工作区验证失败")

func randomBytes(n int) []byte { v := make([]byte, n); rand.Read(v); return v }
func uniqueID() string {
	b := randomBytes(16)
	b[6] = b[6]&15 | 64
	b[8] = b[8]&63 | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}
func derive(password string, salt []byte) ([]byte, error) {
	if n := utf8.RuneCountInString(password); n < 8 || n > 1024 || len(salt) != 16 {
		return nil, invalid
	}
	return scrypt.Key([]byte(password), salt, 32768, 8, 3, 32)
}
func gcm(key []byte) (cipher.AEAD, error) {
	if len(key) != 32 {
		return nil, invalid
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}
func (s *snapshot) aad(label string) []byte {
	return []byte("termdesk/workspace/v1/" + s.ID + "/" + label)
}
func (s *snapshot) seal(key, plain []byte, label string) (sealed, error) {
	a, err := gcm(key)
	if err != nil {
		return sealed{}, err
	}
	iv := randomBytes(a.NonceSize())
	data := a.Seal(nil, iv, plain, s.aad(label))
	n := len(data) - a.Overhead()
	return sealed{iv, data[n:], data[:n:n]}, nil
}
func (s *snapshot) open(key []byte, v sealed, label string) ([]byte, error) {
	a, err := gcm(key)
	if err != nil || len(v.IV) != a.NonceSize() || len(v.Tag) != a.Overhead() {
		return nil, invalid
	}
	return a.Open(nil, v.IV, append(v.Ciphertext[:len(v.Ciphertext):len(v.Ciphertext)], v.Tag...), s.aad(label))
}
func (s *snapshot) sign(key []byte) []byte {
	h := hmac.New(sha256.New, key)
	fmt.Fprintf(h, "[%d,%q,%s,%d,%s]", s.Version, s.ID, s.Auth, s.Minutes, s.Documents)
	return h.Sum(nil)
}
func (s *snapshot) unlock(password string) ([]byte, error) {
	var auth passwordAuth
	if s.Version != 1 || len(s.ID) != 36 || json.Unmarshal(s.Auth, &auth) != nil || auth.Mode != "password" {
		return nil, invalid
	}
	wrap, err := derive(password, auth.Salt)
	if err != nil {
		return nil, invalid
	}
	defer clear(wrap)
	key, err := s.open(wrap, auth.Key, "password")
	if err != nil || len(key) != 32 || !hmac.Equal(s.sign(key), s.MAC) {
		clear(key)
		return nil, invalid
	}
	return key, nil
}
func (s *snapshot) read(key []byte) (json.RawMessage, error) {
	var docs map[string]sealed
	if len(key) != 32 || !hmac.Equal(s.sign(key), s.MAC) || json.Unmarshal(s.Documents, &docs) != nil {
		return nil, invalid
	}
	data, err := s.open(key, docs[document], document)
	if err != nil || !json.Valid(data) {
		return nil, invalid
	}
	return data, nil
}

// Only used for the isolated terminal smoke test.
func (s *snapshot) save(key []byte, data json.RawMessage) error {
	if !json.Valid(data) || len(data) > 16_000_000 {
		return invalid
	}
	item, err := s.seal(key, data, document)
	if err != nil {
		return err
	}
	docs, err := json.Marshal(map[string]sealed{document: item})
	if err != nil {
		return err
	}
	s.Documents = docs
	s.MAC = s.sign(key)
	return nil
}
func emptySnapshot(password string, minutes int) (*snapshot, []byte, error) {
	auth := passwordAuth{Mode: "password", Salt: randomBytes(16)}
	wrap, err := derive(password, auth.Salt)
	if err != nil {
		return nil, nil, err
	}
	defer clear(wrap)
	s := &snapshot{Version: 1, ID: uniqueID(), Minutes: minutes}
	key := randomBytes(32)
	auth.Key, err = s.seal(wrap, key, "password")
	if err != nil {
		return nil, nil, err
	}
	s.Auth, err = json.Marshal(auth)
	if err != nil {
		return nil, nil, err
	}
	s.Documents = encode(object{})
	s.MAC = s.sign(key)
	return s, key, nil
}
func setup(password string, minutes int) (*snapshot, []byte, error) {
	s, key, err := emptySnapshot(password, minutes)
	if err != nil {
		return nil, nil, err
	}
	err = s.save(key, json.RawMessage(`{"version":1,"theme":"dark","demo":false,"groups":[],"hosts":[{"id":"lab","name":"SSH 本机回显测试","address":"lab.invalid","port":22,"username":"lab","group":"","tags":[],"favorite":false,"auth":"password","note":"隔离测试，使用测试口令 lab，不访问外部主机。"}]}`))
	return s, key, err
}
