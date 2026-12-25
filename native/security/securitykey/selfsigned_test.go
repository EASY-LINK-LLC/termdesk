package securitykey

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/asn1"
	"encoding/pem"
	"errors"
	"github.com/go-piv/piv-go/v2/piv"
	"io"
	"strings"
	"testing"
	"time"
)

type failedCardSign struct{ crypto.Signer }

func (failedCardSign) Sign(io.Reader, []byte, crypto.SignerOpts) ([]byte, error) {
	return nil, errors.New("cancelled")
}

func TestCardTouchProgress(t *testing.T) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	for _, tc := range []struct {
		policy, want string
		fail         bool
	}{
		{"always", "always,done", false}, {"always", "always,done", true}, {"cached", "cached,done", false}, {"never", "", false},
	} {
		var events []string
		key := cardSigner{priv, tc.policy, func(phase string) { events = append(events, phase) }}
		if tc.fail {
			key.Signer = failedCardSign{priv}
		}
		state := CardStatus{Key: fingerprint(raw), TouchPolicy: tc.policy}
		_, err := selfSignedCertificate(key, piv.SlotSignature, state, nil, 1, time.Now())
		if (err != nil) != tc.fail || strings.Join(events, ",") != tc.want {
			t.Fatalf("self sign %s: %v %v", tc.policy, events, err)
		}
		events = nil
		_, err = x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{}, key)
		if (err != nil) != tc.fail || strings.Join(events, ",") != tc.want {
			t.Fatalf("CSR %s: %v %v", tc.policy, events, err)
		}
		events = nil
		if _, err = selfSignedCertificate(key, piv.SlotAuthentication, state, nil, 1, time.Now()); err == nil || len(events) != 0 {
			t.Fatal("prompt before validation")
		}
	}
}

func TestSelfSign(t *testing.T) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	s := CardStatus{Key: fingerprint(raw)}
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := selfSignedCertificate(priv, piv.SlotAuthentication, s, nil, 1, now); err == nil {
		t.Fatal("missing attestation")
	}
	for _, b := range [][]byte{[]byte("slot"), []byte("device")} {
		s.Attestation += string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: b}))
	}
	for _, slot := range []piv.Slot{piv.SlotAuthentication, piv.SlotSignature, piv.SlotKeyManagement, piv.SlotCardAuthentication, slot84} {
		for _, years := range []int{1, 3, 5, 10} {
			leaf, err := selfSignedCertificate(priv, slot, s, nil, years, now)
			if err != nil || !leaf.NotAfter.Equal(now.AddDate(years, 0, 0)) || !matchesUsage(slot, leaf) || !isSelfSigned(leaf) {
				t.Fatal(slot, err)
			}
			found := false
			for _, ext := range leaf.Extensions {
				if ext.Id.Equal(proofOID) {
					var evidence [][]byte
					rest, e := asn1.Unmarshal(ext.Value, &evidence)
					if e != nil || len(rest) != 0 || len(evidence) != 2 || string(evidence[0]) != "slot" || string(evidence[1]) != "device" {
						t.Fatal("proof encoding")
					}
					found = true
				}
			}
			if found != (slot == piv.SlotAuthentication) {
				t.Fatal("proof scope")
			}
			if _, err := selfSignedCertificate(priv, slot, s, leaf, years, now); err == nil {
				t.Fatal("rollback")
			}
			next, err := selfSignedCertificate(priv, slot, s, leaf, years, now.Add(time.Hour))
			if err != nil || !next.NotAfter.After(leaf.NotAfter) || next.SerialNumber.Cmp(leaf.SerialNumber) == 0 {
				t.Fatal("renewal", err)
			}
			leaf.Signature[0] ^= 1
			if _, err := selfSignedCertificate(priv, slot, s, leaf, years, now.Add(time.Hour)); err == nil {
				t.Fatal("external overwrite")
			}
		}
	}
	for _, r := range []CardRequest{{Operation: "selfsign"}, {Operation: "generate", Years: -1}, {Operation: "selfsign", Years: 11}, {Operation: "import", Years: 1}} {
		if r.validateSelfSign() == nil {
			t.Fatal("invalid term")
		}
	}
}
