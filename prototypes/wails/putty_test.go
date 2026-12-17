package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/dsa"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/pem"
	"fmt"
	"math/big"
	"os"
	"os/exec"
	"strings"
	"testing"

	"golang.org/x/crypto/ssh"
)

// Build disposable fixtures independently of the importer's wire parser.
// Exercise the actual Electron parser too when running service integration.
func ppkFixture(t *testing.T, pub ssh.PublicKey, fields []*big.Int, pass string) string {
	blob := func(data []byte) []byte {
		return append(binary.BigEndian.AppendUint32(nil, uint32(len(data))), data...)
	}
	var priv []byte
	for _, n := range fields {
		b := n.Bytes()
		if b[0]&128 != 0 {
			b = append([]byte{0}, b...)
		}
		priv = append(priv, blob(b)...)
	}
	mode := "none"
	if pass != "" {
		mode = "aes256-cbc"
		priv = append(priv, randomBytes((16-len(priv)%16)%16)...)
	}
	comment := "临时测试"
	secret := sha1.Sum([]byte("putty-private-key-file-mac-key" + pass))
	hash := hmac.New(sha1.New, secret[:])
	for _, field := range [][]byte{[]byte(pub.Type()), []byte(mode), []byte(comment), pub.Marshal(), priv} {
		hash.Write(blob(field))
	}
	if pass != "" {
		a := sha1.Sum([]byte("\x00\x00\x00\x00" + pass))
		b := sha1.Sum([]byte("\x00\x00\x00\x01" + pass))
		block, err := aes.NewCipher(append(a[:], b[:12]...))
		if err != nil {
			t.Fatal("cipher fixture")
		}
		cipher.NewCBCEncrypter(block, make([]byte, 16)).CryptBlocks(priv, priv)
	}
	lines := func(b []byte) string {
		text := base64.StdEncoding.EncodeToString(b)
		lines := []string{}
		for len(text) > 0 {
			part := min(len(text), 64)
			lines = append(lines, text[:part])
			text = text[part:]
		}
		return fmt.Sprintf("%d\r\n%s", len(lines), strings.Join(lines, "\r\n"))
	}
	return fmt.Sprintf("PuTTY-User-Key-File-2: %s\r\nEncryption: %s\r\nComment: %s\r\nPublic-Lines: %s\r\nPrivate-Lines: %s\r\nPrivate-MAC: %x\r\n", pub.Type(), mode, comment, lines(pub.Marshal()), lines(priv), hash.Sum(nil))
}
func checkKey(t *testing.T, raw, pass string, expected ssh.PublicKey) {
	t.Helper()
	key, err := signer(raw, pass)
	if err != nil || !bytes.Equal(key.PublicKey().Marshal(), expected.Marshal()) {
		t.Fatal("import or public key mismatch")
	}
	message := randomBytes(56)
	sig, err := key.Sign(rand.Reader, message)
	if err != nil || expected.Verify(message, sig) != nil {
		t.Fatal("signature mismatch")
	}
	if os.Getenv("TERMDESK_WAILS_SERVICE_TEST") == "1" {
		check := exec.Command("node", "-e", `
   const [key,pass,publicKey]=JSON.parse(require('node:fs').readFileSync(0,'utf8'))
   const parsed=require('ssh2').utils.parseKey(key,pass)
   if(parsed instanceof Error||!parsed.getPrivatePEM()||parsed.getPublicSSH().toString('base64')!==publicKey)process.exit(1)
  `)
		check.Stdin = bytes.NewReader(encode([]string{raw, pass, base64.StdEncoding.EncodeToString(expected.Marshal())}))
		if check.Run() != nil {
			t.Fatal("Electron parser rejected fixture")
		}
	}
}
func TestKeyCompatibility(t *testing.T) {
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal("RSA fixture")
	}
	pub, err := ssh.NewPublicKey(&rsaKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	fields := []*big.Int{rsaKey.D, rsaKey.Primes[0], rsaKey.Primes[1], rsaKey.Precomputed.Qinv}
	testPPK := func(t *testing.T) {
		for _, pass := range []string{"", "测试-" + uniqueID()} {
			raw := ppkFixture(t, pub, fields, pass)
			checkKey(t, raw, pass, pub)
			for _, bad := range []string{strings.Replace(raw, "临时测试", "changed", 1), strings.Replace(raw, "Private-Lines: ", "Private-Lines: -", 1), raw[:len(raw)-5]} {
				if _, err := signer(bad, pass); err == nil {
					t.Error("malformed key accepted")
				}
			}
			if pass != "" {
				if _, err := signer(raw, ""); err == nil {
					t.Error("missing passphrase accepted")
				}
				if _, err := signer(raw, uniqueID()); err == nil {
					t.Error("wrong passphrase accepted")
				}
			}
		}
	}
	t.Run("PPK-RSA", testPPK)
	t.Run("PEM-RSA", func(t *testing.T) {
		text := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(rsaKey)})
		checkKey(t, string(text), "", pub)
		checkKey(t, string(text), uniqueID(), pub)
	})
	for _, curve := range []elliptic.Curve{elliptic.P256(), elliptic.P384(), elliptic.P521()} {
		t.Run(curve.Params().Name, func(t *testing.T) {
			ec, err := ecdsa.GenerateKey(curve, rand.Reader)
			if err != nil {
				t.Fatal("EC fixture")
			}
			expected, err := ssh.NewPublicKey(&ec.PublicKey)
			if err != nil {
				t.Fatal(err)
			}
			bytes, err := x509.MarshalECPrivateKey(ec)
			if err != nil {
				t.Fatal(err)
			}
			checkKey(t, string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: bytes})), "", expected)
		})
	}
	t.Run("OpenSSH-Ed25519", func(t *testing.T) {
		p, k, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		pass := uniqueID()
		block, err := ssh.MarshalPrivateKeyWithPassphrase(k, "", []byte(pass))
		if err != nil {
			t.Fatal(err)
		}
		expected, err := ssh.NewPublicKey(p)
		if err != nil {
			t.Fatal(err)
		}
		checkKey(t, string(pem.EncodeToMemory(block)), pass, expected)
	})
	var dsaKey dsa.PrivateKey
	if dsa.GenerateParameters(&dsaKey.Parameters, rand.Reader, dsa.L1024N160) != nil || dsa.GenerateKey(&dsaKey, rand.Reader) != nil {
		t.Fatal("DSA fixture")
	}
	pub, err = ssh.NewPublicKey(&dsaKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	fields = []*big.Int{dsaKey.X}
	t.Run("PPK-DSA", testPPK)
}
