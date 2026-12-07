package securitykey

import (
	"crypto/ecdh"
	"crypto/rand"
)

// ConfirmTouch asks the connected hardware to perform a fresh key agreement.
func ConfirmTouch(card ecdh.KeyExchanger) error {
	challenge, err := card.Curve().GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	secret, err := card.ECDH(challenge.PublicKey())
	clear(secret)
	return err
}
