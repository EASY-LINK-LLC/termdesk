package seedcipher

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hpke"
	"crypto/rand"
	"errors"
	"termdesk.local/security/securitykey"
)

type Envelope struct {
	Keys   []*ecdh.PublicKey
	Device securitykey.Device
}

// A wrap contains a 65-byte encapsulated P-256 point and a sealed 32-byte key with its tag.
const wrapSize = 65 + 32 + 16

// MaxRecipients is the v5 wire format bound, including legacy backups.
const MaxRecipients = 100

// Keep the single and dual formats byte-compatible. v5 adds a one-byte
// recipient count before the ordered wraps, checked before requesting touch.
func (e Envelope) prefix() []byte {
	switch len(e.Keys) {
	case 1:
		return []byte("v4:")
	case 2:
		return []byte("v3:")
	default:
		return append([]byte("v5:"), byte(len(e.Keys)))
	}
}

func (e Envelope) payloadOffset() int { return len(e.prefix()) + len(e.Keys)*wrapSize }

func sealWrap(pub *ecdh.PublicKey, aad, dek []byte) ([]byte, error) {
	key, err := hpke.NewDHKEMPublicKey(pub)
	if err != nil {
		return nil, err
	}
	return hpke.Seal(key, hpke.HKDFSHA256(), hpke.AES256GCM(), aad, dek)
}

func (e Envelope) openWrap(card ecdh.KeyExchanger, slot int, data, aad []byte) ([]byte, error) {
	key, err := hpke.NewDHKEMPrivateKey(card)
	if err != nil {
		return nil, err
	}
	off := len(e.prefix()) + slot*wrapSize
	dek, err := hpke.Open(key, hpke.HKDFSHA256(), hpke.AES256GCM(), aad, data[off:off+wrapSize])
	if err != nil {
		return nil, errors.New("解封失败，请检查配对 Key 并触摸授权")
	}
	return dek, nil
}

func (e Envelope) validEnvelope(data []byte) bool {
	payloadOffset := e.payloadOffset()
	return len(e.Keys) >= 1 && len(e.Keys) <= MaxRecipients && len(data) > payloadOffset+28 && len(data) <= payloadOffset+28+8192 &&
		bytes.HasPrefix(data, e.prefix())
}

func payloadAEAD(key []byte) (cipher.AEAD, error) {
	b, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(b)
}
func (e Envelope) EncryptBytes(secret, aad []byte) (string, error) {
	if len(e.Keys) < 1 || len(e.Keys) > MaxRecipients {
		return "", errors.New("工作区钥匙数量无效")
	}
	if len(secret) == 0 || len(secret) > 8192 {
		return "", errors.New("无效的工作区密钥长度")
	}
	dek := make([]byte, 32)
	defer clear(dek)
	if _, err := rand.Read(dek); err != nil {
		return "", err
	}
	out := e.prefix()
	for _, pub := range e.Keys {
		wrap, err := sealWrap(pub, aad, dek)
		if err != nil {
			return "", err
		}
		out = append(out, wrap...)
	}
	a, err := payloadAEAD(dek)
	if err != nil {
		return "", err
	}
	return string(a.Seal(out, nil, secret, aad)), nil
}

// ReplaceRecipient verifies the existing material with the retained key, then seals
// a fresh envelope for both recipients. Plaintext stays inside this helper.
func (e Envelope) ReplaceRecipient(card ecdh.KeyExchanger, retained int, data, aad []byte) ([]byte, error) {
	if !e.validEnvelope(data) || retained < 0 || retained >= len(e.Keys) || !card.PublicKey().Equal(e.Keys[retained]) {
		return nil, errors.New("工作区密文或保留的 Key 无效")
	}
	plain, err := e.decryptWithKey(card, retained, data, aad)
	if err != nil {
		return nil, err
	}
	defer clear(plain)
	value, err := e.EncryptBytes(plain, aad)
	return []byte(value), err
}

func (e Envelope) decryptWithKey(card ecdh.KeyExchanger, slot int, data, aad []byte) ([]byte, error) {
	dek, err := e.openWrap(card, slot, data, aad)
	if err != nil {
		return nil, err
	}
	defer clear(dek)
	a, err := payloadAEAD(dek)
	if err != nil {
		return nil, err
	}
	payloadOffset := e.payloadOffset()
	buffer := make([]byte, 0, len(data)-payloadOffset-28)
	plain, err := a.Open(buffer, nil, data[payloadOffset:], aad)
	if err != nil {
		clear(buffer[:cap(buffer)])
		return nil, errors.New("工作区密文认证失败")
	}
	return plain, nil
}

// Decrypt returns an owned plaintext buffer. The caller must clear it after use.
func (e Envelope) Decrypt(data, aad []byte, touchReady func()) ([]byte, error) {
	if !e.validEnvelope(data) {
		return nil, errors.New("工作区密文格式无效")
	}
	var secret []byte
	err := e.Device.WithKey(func(card ecdh.KeyExchanger) error {
		for i, pub := range e.Keys {
			if !pub.Equal(card.PublicKey()) {
				continue
			}
			if touchReady != nil {
				touchReady()
			}
			var err error
			secret, err = e.decryptWithKey(card, i, data, aad)
			return err
		}
		return errors.New("请插入已配对的 YubiKey")
	})
	if err != nil {
		clear(secret)
		return nil, err
	}
	return secret, nil
}
