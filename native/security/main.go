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
type request struct {
	Action string     `json:"action"`
	Keys   []identity `json:"keys"`
	AAD    []byte     `json:"aad"`
	Data   []byte     `json:"data"`
}

func execute(req request, reader securitykey.Device, touchReady func()) (any, error) {
	if req.Action == "pair" || req.Action == "pair-new" {
		id, err := reader.Identify()
		if err != nil {
			return nil, err
		}
		if req.Action == "pair-new" {
			if len(req.Keys) != 2 {
				return nil, errors.New("当前主备配对无效")
			}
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
	if len(req.Keys) != 2 || req.Keys[0].Serial == 0 || req.Keys[1].Serial == 0 || req.Keys[0].Serial == req.Keys[1].Serial {
		return nil, errors.New("主备 YubiKey 配对无效")
	}
	var keys [2]*ecdh.PublicKey
	for i := range keys {
		key, err := ecdh.P256().NewPublicKey(req.Keys[i].Public)
		if err != nil {
			return nil, errors.New("主备 YubiKey 公钥无效")
		}
		keys[i] = key
	}
	if keys[0].Equal(keys[1]) {
		return nil, errors.New("主备 YubiKey 须使用不同密钥")
	}
	box := seedcipher.Envelope{Keys: keys, Device: reader}
	switch req.Action {
	case "replace-primary", "replace-backup":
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
	case "touch":
		return true, reader.WithKey(func(card ecdh.KeyExchanger) error {
			if !card.PublicKey().Equal(keys[0]) && !card.PublicKey().Equal(keys[1]) {
				return errors.New("请插入已配对的主 YubiKey 或备用 YubiKey")
			}
			touchReady()
			return securitykey.ConfirmTouch(card)
		})
	case "seal":
		value, err := box.EncryptBytes(req.Data, req.AAD)
		return []byte(value), err
	case "open":
		return box.Decrypt(req.Data, req.AAD, touchReady)
	}
	return nil, errors.New("无效的 YubiKey 操作")
}

func serve(reader securitykey.Device, input io.Reader, output io.Writer) error {
	var req request
	dec := json.NewDecoder(io.LimitReader(input, 32768))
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
	value, err := execute(req, reader, func() { _, _ = io.WriteString(os.Stderr, "pair-touch-ready\n") })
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
	if serve(securitykey.Reader{}, os.Stdin, os.Stdout) != nil {
		os.Exit(1)
	}
}
