package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/dsa"
	"crypto/hmac"
	"crypto/rsa"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"math/big"
	"strconv"
	"strings"

	"golang.org/x/crypto/ssh"
)

// The Electron ssh2 reader accepts PuTTY v2 RSA and DSA. SHA-1 and CBC
// here are part of that existing file format, never new key generation or
// a choice of transport algorithms. Only import authenticated key data.
type ppkReader struct{ text string }

func (r *ppkReader) field(name string) (string, bool) {
	line, tail, _ := strings.Cut(r.text, "\n")
	r.text = tail
	return strings.CutPrefix(strings.TrimSuffix(line, "\r"), name+": ")
}
func (r *ppkReader) blob(name string) ([]byte, bool) {
	count, ok := r.field(name)
	n, err := strconv.Atoi(count)
	if !ok || err != nil || n < 1 || n > 1024 {
		return nil, false
	}
	var data strings.Builder
	for range n {
		line, tail, found := strings.Cut(r.text, "\n")
		line = strings.TrimSuffix(line, "\r")
		if !found || line == "" || data.Len()+len(line) > 32768 {
			return nil, false
		}
		data.WriteString(line)
		r.text = tail
	}
	blob, err := base64.StdEncoding.Strict().DecodeString(data.String())
	return blob, err == nil && len(blob) > 0
}
func readPPK(text, passphrase string) (ssh.Signer, error) {
	r := ppkReader{text}
	kind, ok := r.field("PuTTY-User-Key-File-2")
	if !ok || kind != "ssh-rsa" && kind != "ssh-dss" {
		return nil, invalid
	}
	encryption, ok := r.field("Encryption")
	if !ok || encryption != "none" && encryption != "aes256-cbc" {
		return nil, invalid
	}
	comment, ok := r.field("Comment")
	if !ok {
		return nil, invalid
	}
	pub, ok := r.blob("Public-Lines")
	if !ok {
		return nil, invalid
	}
	priv, ok := r.blob("Private-Lines")
	defer clear(priv)
	if !ok {
		return nil, invalid
	}
	tag, ok := r.field("Private-MAC")
	if !ok || len(tag) != sha1.Size*2 || r.text != "" {
		return nil, invalid
	}
	mac, err := hex.DecodeString(tag)
	if err != nil {
		return nil, invalid
	}
	pass := []byte(passphrase)
	defer clear(pass)
	if encryption != "none" {
		if len(pass) == 0 || len(priv)%aes.BlockSize != 0 {
			return nil, invalid
		}
		var material [2 * sha1.Size]byte
		defer clear(material[:])
		for i := range 2 {
			h := sha1.New()
			h.Write([]byte{0, 0, 0, byte(i)})
			h.Write(pass)
			h.Sum(material[i*sha1.Size : i*sha1.Size])
		}
		block, err := aes.NewCipher(material[:32])
		if err != nil {
			return nil, invalid
		}
		cipher.NewCBCDecrypter(block, make([]byte, aes.BlockSize)).CryptBlocks(priv, priv)
	}
	digest := sha1.New()
	digest.Write([]byte("putty-private-key-file-mac-key"))
	digest.Write(pass)
	macKey := digest.Sum(nil)
	defer clear(macKey)
	check := hmac.New(sha1.New, macKey)
	input := ssh.Marshal(struct {
		Kind, Encryption, Comment string
		Public, Private           []byte
	}{kind, encryption, comment, pub, priv})
	check.Write(input)
	clear(input)
	if !hmac.Equal(check.Sum(nil), mac) {
		return nil, invalid
	}
	parsed, err := ssh.ParsePublicKey(pub)
	if err != nil || parsed.Type() != kind {
		return nil, invalid
	}
	public, ok := parsed.(ssh.CryptoPublicKey)
	if !ok {
		return nil, invalid
	}
	padding := func(tail []byte) bool { return len(tail) == 0 || encryption != "none" && len(tail) < aes.BlockSize }
	switch k := public.CryptoPublicKey().(type) {
	case *rsa.PublicKey:
		var key struct {
			D, P, Q, IQMP *big.Int
			Pad           []byte `ssh:"rest"`
		}
		if ssh.Unmarshal(priv, &key) != nil || !padding(key.Pad) || k.N.BitLen() > 16384 || key.D.Sign() <= 0 || key.D.Cmp(k.N) >= 0 ||
			key.P.Sign() <= 0 || key.Q.Sign() <= 0 || key.P.BitLen() > k.N.BitLen() || key.Q.BitLen() > k.N.BitLen() || key.IQMP.Sign() <= 0 || key.IQMP.Cmp(key.P) >= 0 {
			return nil, invalid
		}
		raw := &rsa.PrivateKey{PublicKey: *k, D: key.D, Primes: []*big.Int{key.P, key.Q}}
		if raw.Validate() != nil {
			return nil, invalid
		}
		raw.Precompute()
		if raw.Precomputed.Qinv == nil || key.IQMP.Cmp(raw.Precomputed.Qinv) != 0 {
			return nil, invalid
		}
		return ssh.NewSignerFromKey(raw)
	case *dsa.PublicKey:
		var key struct {
			X   *big.Int
			Pad []byte `ssh:"rest"`
		}
		if ssh.Unmarshal(priv, &key) != nil || !padding(key.Pad) || key.X.Sign() <= 0 || key.X.Cmp(k.Q) >= 0 ||
			k.P.Sign() <= 0 || k.Y.Sign() <= 0 || k.Y.Cmp(k.P) >= 0 || !k.P.ProbablyPrime(24) || !k.Q.ProbablyPrime(24) ||
			new(big.Int).Exp(k.G, key.X, k.P).Cmp(k.Y) != 0 {
			return nil, invalid
		}
		return ssh.NewSignerFromKey(&dsa.PrivateKey{PublicKey: *k, X: key.X})
	}
	return nil, invalid
}
