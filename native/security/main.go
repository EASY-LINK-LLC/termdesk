package main

import (
	"bytes"
	"crypto/ecdh"
	"encoding/json"
	"errors"
	"io"
	"os"

	"termdesk.local/security/securitykey"
	"termdesk.local/security/seedcipher"
)

type identity struct {
	Serial uint32 `json:"serial"`
	Public []byte `json:"public"`
}

const maxWorkspaceKeys = 9

type request struct {
	Card          *securitykey.CardRequest `json:"card,omitempty"`
	PreviousCount int                      `json:"previousCount,omitempty"`
	Target        *identity                `json:"target,omitempty"`
	Action        string                   `json:"action"`
	Keys          []identity               `json:"keys"`
	AAD           []byte                   `json:"aad"`
	Data          []byte                   `json:"data"`
}

func validateKeys(req request) ([]*ecdh.PublicKey, error) {
	if len(req.Keys) < 1 || len(req.Keys) > seedcipher.MaxRecipients {
		return nil, errors.New("YubiKey 配对数量无效")
	}
	// Legacy workspaces may rotate or remove recipients without losing access.
	if req.Action == "seal" && len(req.Keys) > maxWorkspaceKeys && len(req.Keys) > req.PreviousCount {
		return nil, errors.New("最多登记 9 把钥匙")
	}
	keys := make([]*ecdh.PublicKey, len(req.Keys))
	serials := make(map[uint32]bool)
	publicKeys := make(map[string]bool)
	for i, id := range req.Keys {
		key, err := ecdh.P256().NewPublicKey(id.Public)
		if err != nil || id.Serial == 0 {
			return nil, errors.New("YubiKey 配对信息无效")
		}
		if serials[id.Serial] || publicKeys[string(id.Public)] {
			return nil, errors.New("YubiKey 序列号或公钥重复")
		}
		serials[id.Serial], publicKeys[string(id.Public)] = true, true
		keys[i] = key
	}
	return keys, nil
}

func execute(req request, reader securitykey.Device, touchReady func()) (any, error) {
	var keys []*ecdh.PublicKey
	if req.Action != "pair" {
		var err error
		keys, err = validateKeys(req)
		if err != nil {
			return nil, err
		}
	}
	if req.Action == "pair" || req.Action == "pair-new" {
		id, err := reader.Identify()
		if err != nil {
			return nil, err
		}
		if req.Action == "pair-new" {
			for _, old := range req.Keys {
				if old.Serial == id.Serial || bytes.Equal(old.Public, id.Public.Bytes()) {
					return nil, errors.New("请插入尚未与当前工作区配对的新 YubiKey")
				}
			}
		}
		err = reader.WithKey(func(card ecdh.KeyExchanger) error {
			if !card.PublicKey().Equal(id.Public) {
				return errors.New("请保持当前 YubiKey 插入")
			}
			touchReady()
			return securitykey.ConfirmTouch(card)
		})
		return identity{id.Serial, id.Public.Bytes()}, err
	}
	box := seedcipher.Envelope{Keys: keys, Device: reader}
	switch req.Action {
	case "replace-primary", "replace-backup":
		if len(keys) != 2 {
			return nil, errors.New("此操作需要保留一把原配对钥匙")
		}
		retained := 0
		if req.Action == "replace-primary" {
			retained = 1
		}
		id, err := reader.Identify()
		if err != nil {
			return nil, err
		}
		if id.Serial != req.Keys[retained].Serial || !id.Public.Equal(keys[retained]) {
			return nil, errors.New("请插入保留的原配对 YubiKey")
		}
		var rotated []byte
		err = reader.WithKey(func(card ecdh.KeyExchanger) error {
			if !card.PublicKey().Equal(keys[retained]) {
				return errors.New("请插入保留的原配对 YubiKey")
			}
			touchReady()
			if len(req.Data) == 0 && len(req.AAD) == 0 {
				return securitykey.ConfirmTouch(card)
			}
			rotated, err = box.ReplaceRecipient(card, retained, req.Data, req.AAD)
			return err
		})
		return rotated, err
	case "seal":
		value, err := box.EncryptBytes(req.Data, req.AAD)
		return []byte(value), err
	case "open", "touch":
		id, err := reader.Identify()
		if err != nil {
			return nil, err
		}
		for i, key := range keys {
			if id.Serial == req.Keys[i].Serial && key.Equal(id.Public) {
				if req.Action == "touch" {
					return true, reader.WithKey(func(card ecdh.KeyExchanger) error {
						if !card.PublicKey().Equal(key) {
							return errors.New("请保持当前 YubiKey 插入")
						}
						touchReady()
						return securitykey.ConfirmTouch(card)
					})
				}
				return box.Decrypt(req.Data, req.AAD, touchReady)
			}
		}
		return nil, errors.New("请插入已配对的 YubiKey")
	}
	return nil, errors.New("无效的 YubiKey 操作")
}

type discover func() ([]securitykey.Device, error)

// Only the public-key sealing operation is independent of attached devices.
func dispatch(req request, scan discover, touchReady func()) (any, error) {
	if req.Action == "piv-card" && req.Card != nil {
		return securitykey.ManageCard(*req.Card, func(phase string) {
			_, _ = io.WriteString(os.Stderr, "piv-touch-"+phase+"\n")
		})
	}
	if req.Action == "seal" {
		return execute(req, nil, nil)
	}
	devices, err := scan()
	if err != nil {
		return nil, err
	}
	ids := make([]identity, 0, len(devices))
	var selected securitykey.Device
	for _, device := range devices {
		id, err := device.Identify()
		if err != nil {
			return nil, err
		}
		entry := identity{id.Serial, id.Public.Bytes()}
		for _, previous := range ids {
			if previous.Serial == entry.Serial || bytes.Equal(previous.Public, entry.Public) {
				return nil, errors.New("检测到重复的 YubiKey 设备标识，请检查连接")
			}
		}
		ids = append(ids, entry)
		if req.Target != nil && req.Target.Serial == entry.Serial && bytes.Equal(req.Target.Public, entry.Public) {
			selected = device
		}
	}
	if req.Action == "list" {
		return ids, nil
	}
	if selected == nil {
		return nil, errors.New("未找到所选 YubiKey，请检查连接后重试")
	}
	return execute(req, selected, touchReady)
}

func serve(scan discover, input io.Reader, output io.Writer) error {
	var req request
	dec := json.NewDecoder(io.LimitReader(input, 64*1024))
	if err := dec.Decode(&req); err != nil {
		return err
	}
	// Keep the request pipe open for the operation. A vanished signer must not
	// leave a hardware request waiting for touch in a detached process.
	go func() {
		_, _ = io.Copy(io.Discard, input)
		os.Exit(1)
	}()
	defer clear(req.Data)
	value, err := dispatch(req, scan, func() { _, _ = io.WriteString(os.Stderr, "pair-touch-ready\n") })
	encoder := json.NewEncoder(output)
	if err != nil {
		return encoder.Encode(map[string]string{"error": err.Error()})
	}
	if data, ok := value.([]byte); ok {
		defer clear(data)
	}
	return encoder.Encode(map[string]any{"result": value})
}

func main() {
	if len(os.Args) == 3 {
		if database(os.Args[1], os.Args[2]) != nil {
			os.Exit(1)
		}
		return
	}
	if serve(securitykey.Devices, os.Stdin, os.Stdout) != nil {
		os.Exit(1)
	}
}
