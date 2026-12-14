package securitykey

import (
	"crypto/ecdh"
	"crypto/rand"
	"crypto/subtle"
	"errors"
)

// ConfirmTouch asks the connected hardware to perform a fresh key agreement.
func ConfirmTouch(card ecdh.KeyExchanger) error {
	challenge, err := card.Curve().GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	// Check both halves of the fresh agreement against the attested public key
	// before relying on this recipient to unlock the workspace.
	expected, err := challenge.ECDH(card.PublicKey())
	if err != nil {
		return err
	}
	defer clear(expected)
	secret, err := card.ECDH(challenge.PublicKey())
	defer clear(secret)
	if err != nil {
		return err
	}
	if subtle.ConstantTimeCompare(secret, expected) != 1 {
		return errors.New("YubiKey 密钥验证失败，请检查配对设备")
	}
	return nil
}
