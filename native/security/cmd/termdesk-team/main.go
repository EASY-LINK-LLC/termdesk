// Command termdesk-team validates, displays via the trusted desktop window,
// and signs one immutable authorization. Channel mode handles desktop PIV login separately.
package main

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/go-piv/piv-go/v2/piv"
	"termdesk.local/security/securitykey"
)

type request struct {
	Payload                              []byte
	Org, Actor                           string
	Role, Flow, Instance, PlanID, Digest string
}

func run() error {
	export := len(os.Args) == 2 && os.Args[1] == "export"
	var req request
	var rows [][2]string
	var err error
	in := json.NewDecoder(io.LimitReader(os.Stdin, 65536))
	in.DisallowUnknownFields()
	out := json.NewEncoder(os.Stdout)
	if !export {
		if len(os.Args) != 1 || in.Decode(&req) != nil {
			return invalid
		}
		rows, err = req.review(time.Now())
		if err != nil {
			return err
		}
	}
	names, err := piv.Cards()
	if err != nil || len(names) != 1 {
		return errors.New("请仅插入一把专用签署 YubiKey")
	}
	card, err := piv.Open(names[0])
	if err != nil {
		return errors.New("无法读取签署 YubiKey")
	}
	defer card.Close()
	pub, device, slot, err := securitykey.AttestedTeamKey(card)
	if err != nil {
		return err
	}
	spki, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return invalid
	}
	hash := sha256.Sum256(spki)
	keyID := hex.EncodeToString(hash[:])
	if export {
		return out.Encode(map[string]any{"public_key": spki, "key_id": keyID, "device_cert": device.Raw, "slot_cert": slot.Raw})
	}
	present, err := guardReader(names[0])
	if err != nil {
		return errors.New("无法持续核对签署钥匙在场，未开始签署")
	}
	defer present()
	if e := out.Encode(map[string]any{"rows": rows, "key_id": keyID}); e != nil {
		return invalid
	}
	var approval struct{ Confirm bool }
	if in.Decode(&approval) != nil || !approval.Confirm {
		return errors.New("未确认本次签署")
	}
	// Monitor the parent pipe even when a touch is the only interaction.
	// Only the PIV library can request a PIN, once per signing operation.
	pinReply := make(chan string)
	go func() {
		var reply struct{ PIN string }
		if in.Decode(&reply) == nil {
			pinReply <- reply.PIN
			_, _ = io.Copy(io.Discard, os.Stdin)
		}
		os.Exit(1)
	}()
	auth := piv.KeyAuth{PINPrompt: func() (string, error) {
		if err := out.Encode(map[string]bool{"request_pin": true}); err != nil {
			return "", err
		}
		pin := <-pinReply
		if len(pin) < 6 || len(pin) > 8 {
			return "", errors.New("请输入 6 至 8 字节的 PIV PIN")
		}
		if _, err := req.review(time.Now()); err != nil {
			return "", err
		}
		return pin, nil
	}}
	if _, err = req.review(time.Now()); err != nil {
		return err
	}
	key, err := card.PrivateKey(piv.SlotSignature, pub, auth)
	signer, ok := key.(crypto.Signer)
	if err != nil || !ok {
		return errors.New("无法使用签名槽 9C")
	}
	digest := sha256.Sum256(req.Payload)
	signature, err := signer.Sign(rand.Reader, digest[:], crypto.SHA256)
	if err != nil || !ecdsa.VerifyASN1(pub, digest[:], signature) {
		return errors.New("签署失败，请检查 YubiKey。若 PIN 有误，请勿反复重试以免锁定")
	}
	if !present() {
		return errors.New("签署钥匙已移除，未返回签名")
	}
	if _, err = req.review(time.Now()); err != nil {
		return err
	}
	return out.Encode(map[string]any{"key_id": keyID, "payload": req.Payload, "signature": signature})
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "discover" {
		if discover() != nil {
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "watch" {
		if watch() != nil {
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "channel" {
		if err := runChannel(); err != nil {
			_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"error": err.Error()})
			os.Exit(1)
		}
		return
	}
	if err := run(); err != nil {
		if len(os.Args) > 1 {
			fmt.Fprintln(os.Stderr, err)
		} else {
			_ = json.NewEncoder(os.Stdout).Encode(map[string]string{"error": err.Error()})
		}
		os.Exit(1)
	}
}
