package securitykey

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"github.com/go-piv/piv-go/v2/piv"
	"math/big"
	"testing"
	"time"
)

func TestInspectionPublicMetadata(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	info := piv.KeyInfo{Algorithm: piv.AlgorithmEC384, Origin: piv.OriginImported, PINPolicy: piv.PINPolicyOnce, TouchPolicy: piv.TouchPolicyCached, PublicKey: &key.PublicKey}
	d := slotDetails(info, nil, nil, piv.ErrNotFound)
	if d == nil || d.Algorithm != "P-384" || d.Origin != "外部导入" || d.PIN != "首次验证 PIN" || d.Touch != "触摸可缓存" || len(d.PublicHash) != 64 || d.CertStatus != "未写入证书" {
		t.Fatal("missing public key metadata")
	}
	cert := &x509.Certificate{Subject: pkix.Name{CommonName: "test"}, Issuer: pkix.Name{CommonName: "CA"}, SerialNumber: big.NewInt(255), NotBefore: time.Unix(0, 0), NotAfter: time.Unix(3600, 0)}
	d = slotDetails(info, piv.ErrNotFound, cert, nil)
	if d == nil || d.Algorithm != "" || d.PublicHash != "" || d.Subject != "CN=test" || d.Issuer != "CN=CA" || d.SerialHex != "FF" || d.ValidUntil != "1970-01-01T01:00:00Z" {
		t.Fatal("certificate must remain visible without assuming a matching key")
	}
	if slotDetails(info, piv.ErrNotFound, nil, piv.ErrNotFound) != nil {
		t.Fatal("empty slot reported occupied")
	}
}

func TestInspectionRetainsOnlyDeviceAndMetadataOnSlotError(t *testing.T) {
	err := errors.New("槽位校验失败")
	for _, details := range []*SlotDetails{nil, {Algorithm: "P-384"}} {
		s := CardStatus{Serial: 1234, Slot: "9D", Details: details, Key: "partial", Previous: "old", Attestation: "partial"}
		got, e := inspectionResult(s, err)
		want := CardStatus{Serial: 1234, Slot: "9D", Details: details, SlotError: err.Error()}
		if e != nil || got != want {
			t.Fatal("expected only current device and slot status")
		}
		if got, e = inspectionResult(s, nil); e != nil || got != s {
			t.Fatal("valid slot details lost")
		}
	}
	if got, e := inspectionResult(CardStatus{Slot: "9D"}, err); e != err || got != (CardStatus{}) {
		t.Fatal("unidentified device must fail")
	}
}

func TestCardImportProfile(t *testing.T) {
	key := func() *ecdsa.PrivateKey {
		k, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if e != nil {
			t.Fatal(e)
		}
		return k
	}
	signing, k := key(), key()
	now := time.Now()
	ca := &x509.Certificate{IsCA: true, BasicConstraintsValid: true, Subject: pkix.Name{CommonName: "test"}, SerialNumber: big.NewInt(1), KeyUsage: x509.KeyUsageCertSign, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour)}
	issue := func(template *x509.Certificate, priv *ecdsa.PrivateKey) *x509.Certificate {
		b, e := x509.CreateCertificate(rand.Reader, template, ca, priv.Public(), signing)
		if e != nil {
			t.Fatal(e)
		}
		pemCert := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: b}))
		if _, e = readCert(pemCert + pemCert); e == nil {
			t.Fatal("ambiguous PEM")
		}
		c, e := readCert(pemCert)
		if e != nil {
			t.Fatal(e)
		}
		return c
	}
	ca = issue(ca, signing)
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}, NotBefore: now.Add(-time.Minute * 5), NotAfter: now.Add(time.Minute * 5)}
	old := issue(leaf, k)
	if validateCardCert(piv.SlotAuthentication, &k.PublicKey, nil, old, ca) != nil {
		t.Fatal("initial import")
	}
	leaf.NotBefore = now.Add(-time.Minute)
	leaf.NotAfter = now.Add(time.Minute * 10)
	fresh := issue(leaf, k)
	if validateCardCert(piv.SlotAuthentication, &k.PublicKey, old, fresh, ca) != nil {
		t.Fatal("renewal")
	}
	if validateCardCert(piv.SlotAuthentication, &k.PublicKey, fresh, old, ca) == nil || validateCardCert(piv.SlotAuthentication, &key().PublicKey, nil, fresh, ca) == nil {
		t.Fatal("rollback or wrong public key")
	}
	leaf.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
	if validateCardCert(piv.SlotAuthentication, &k.PublicKey, nil, issue(leaf, k), ca) == nil {
		t.Fatal("wrong usage")
	}
	leaf.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}
	leaf.NotAfter = now.Add(-time.Second)
	if validateCardCert(piv.SlotAuthentication, &k.PublicKey, nil, issue(leaf, k), ca) == nil {
		t.Fatal("expired")
	}
}

func TestCardSlots(t *testing.T) {
	allowed := 0
	for id := 0; id <= 255; id++ {
		name := fmt.Sprintf("%02X", id)
		slot, ok := cardSlot(name)
		want := id >= 0x82 && id <= 0x95 || id == 0x9A || id == 0x9C || id == 0x9D || id == 0x9E
		if ok != want {
			t.Fatalf("slot %s", name)
		}
		if !ok {
			continue
		}
		allowed++
		if slot.Key != uint32(id) {
			t.Fatal(name)
		}
		for pin, pp := range map[string]piv.PINPolicy{"once": piv.PINPolicyOnce, "always": piv.PINPolicyAlways, "never": piv.PINPolicyNever} {
			for touch, tp := range map[string]piv.TouchPolicy{"always": piv.TouchPolicyAlways, "cached": piv.TouchPolicyCached, "never": piv.TouchPolicyNever} {
				p, err := (CardRequest{Slot: name, Operation: "generate", PINPolicy: pin, TouchPolicy: touch}).generationPolicy()
				if err != nil || p.Algorithm != piv.AlgorithmEC256 || p.PINPolicy != pp || p.TouchPolicy != tp || policyName(pinPolicies, pp) != pin || policyName(touchPolicies, tp) != touch {
					t.Fatalf("policy %s %s %s", name, pin, touch)
				}
			}
		}
		auth := &x509.Certificate{KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}
		sig := &x509.Certificate{KeyUsage: x509.KeyUsageDigitalSignature}
		agree := &x509.Certificate{KeyUsage: x509.KeyUsageKeyAgreement}
		if matchesUsage(slot, auth) != (id == 0x9A) || matchesUsage(slot, sig) != (id == 0x9C || id == 0x9E) || matchesUsage(slot, agree) != (id != 0x9A && id != 0x9C && id != 0x9E) {
			t.Fatal(name)
		}
	}
	if allowed != 24 {
		t.Fatal(allowed)
	}
}

func TestRejectInvalidCardPolicies(t *testing.T) {
	for _, r := range []CardRequest{
		{Operation: "generate"},
		{Operation: "generate", PINPolicy: "cached", TouchPolicy: "always"},
		{Operation: "generate", PINPolicy: "once", TouchPolicy: "once"},
		{Operation: "csr", PINPolicy: "never"},
		{Operation: "import", TouchPolicy: "never"},
	} {
		if _, err := r.generationPolicy(); err == nil {
			t.Fatal("accepted invalid policy")
		}
	}
}

type fakeIdentityWriter struct {
	verified, ensured int
	rejectPIN         bool
	key               []byte
}

func (c *fakeIdentityWriter) VerifyPIN(string) error {
	c.verified++
	if c.rejectPIN {
		return errors.New("denied")
	}
	return nil
}
func (c *fakeIdentityWriter) Metadata(string) (*piv.Metadata, error) {
	c.key = make([]byte, 32)
	c.key[0] = 1
	return &piv.Metadata{ManagementKey: &c.key}, nil
}
func (c *fakeIdentityWriter) EnsureCardObjects(key []byte) ([]string, error) {
	c.ensured++
	if len(key) != 32 || key[0] != 1 {
		return nil, errors.New("wrong key")
	}
	return []string{"CCC"}, nil
}

func TestRepairOnlyChangesIdentityStatus(t *testing.T) {
	r := CardRequest{Operation: "repair", Serial: 317, Confirm: true, PIN: "testpin"}
	s := CardStatus{Serial: r.Serial, Slot: "9A", Key: "public-key", Previous: "certificate", SelfSigned: true, PINPolicy: "once", TouchPolicy: "always", MissingObjects: "CCC"}
	for _, blocked := range []bool{false, true} {
		if blocked {
			s.Key = ""
			s.Previous = ""
			s.SlotError = "read-only"
			s.Details = &SlotDetails{Subject: "test"}
		}
		c := &fakeIdentityWriter{}
		got, err := r.repair(c, s)
		want := s
		want.MissingObjects = ""
		want.AddedObjects = "CCC"
		if err != nil || got != want || c.verified != 1 || c.ensured != 1 || c.key[0] != 0 {
			t.Fatal("repair changed slot or retained management key", err)
		}
		if _, err := r.repair(c, got); err != nil || c.verified != 1 || c.ensured != 1 {
			t.Fatal("duplicate repair")
		}
	}
	for _, alter := range []func(*CardRequest, *CardStatus){
		func(r *CardRequest, s *CardStatus) { r.Serial++ },
		func(r *CardRequest, s *CardStatus) { r.Confirm = false },
		func(r *CardRequest, s *CardStatus) { r.PIN = piv.DefaultPIN },
		func(r *CardRequest, s *CardStatus) { s.ObjectReadError = true },
	} {
		req, state := r, s
		alter(&req, &state)
		c := &fakeIdentityWriter{}
		if _, err := req.repair(c, state); err == nil || c.verified != 0 || c.ensured != 0 {
			t.Fatal("invalid repair reached device")
		}
	}
	c := &fakeIdentityWriter{rejectPIN: true}
	if _, err := r.repair(c, s); err == nil || c.verified != 1 || c.ensured != 0 {
		t.Fatal("PIN failure should stop repair")
	}
}
