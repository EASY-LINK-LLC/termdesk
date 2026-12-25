package securitykey

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"time"

	"github.com/go-piv/piv-go/v2/piv"
)

// OpsDesk PIV v1. Only 9A includes the slot and F9 device certificates.
// DER SEQUENCE OF OCTET STRING keeps both original signed certificates intact.
var proofOID = asn1.ObjectIdentifier{2, 25, 1380408521, 1}

func isSelfSigned(c *x509.Certificate) bool {
	return c != nil && bytes.Equal(c.RawIssuer, c.RawSubject) && !c.IsCA &&
		c.SignatureAlgorithm == x509.ECDSAWithSHA256 && c.CheckSignature(c.SignatureAlgorithm, c.RawTBSCertificate, c.Signature) == nil
}

func (r CardRequest) validateSelfSign() error {
	if r.Years == 0 && r.Operation != "selfsign" {
		return nil
	}
	if (r.Operation != "generate" && r.Operation != "selfsign") || (r.Years != 1 && r.Years != 3 && r.Years != 5 && r.Years != 10) {
		return errors.New("请选择有效的自签证书期限")
	}
	return nil
}

func selfSignedCertificate(signer crypto.Signer, slot piv.Slot, state CardStatus, old *x509.Certificate, years int, now time.Time) (*x509.Certificate, error) {
	if old != nil && !isSelfSigned(old) {
		return nil, errors.New("不能通过自签覆盖外部证书")
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, err
	}
	serial.Add(serial, big.NewInt(1))
	now = now.UTC().Truncate(time.Second)
	c := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: fmt.Sprintf("PIV-%02X-%s", slot.Key, state.Key[:16])},
		NotBefore: now.Add(-time.Minute), NotAfter: now.AddDate(years, 0, 0), BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageDigitalSignature, SignatureAlgorithm: x509.ECDSAWithSHA256}
	if old != nil && (!c.NotBefore.After(old.NotBefore) || !c.NotAfter.After(old.NotAfter)) {
		return nil, errors.New("续期后的有效期须晚于原证书，请选择更长的期限或稍后续期")
	}
	switch slot {
	case piv.SlotAuthentication:
		c.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}
		statement, rest := pem.Decode([]byte(state.Attestation))
		device, rest := pem.Decode(rest)
		if statement == nil || device == nil || len(rest) != 0 {
			return nil, errors.New("缺少 9A 硬件证明")
		}
		proof, err := asn1.Marshal([][]byte{statement.Bytes, device.Bytes})
		if err != nil {
			return nil, err
		}
		c.ExtraExtensions = []pkix.Extension{{Id: proofOID, Value: proof}}
	case piv.SlotSignature, piv.SlotCardAuthentication:
	default:
		c.KeyUsage = x509.KeyUsageKeyAgreement
	}
	raw, err := x509.CreateCertificate(rand.Reader, c, c, signer.Public(), signer)
	if err != nil {
		if state.TouchPolicy == "always" || state.TouchPolicy == "cached" {
			return nil, errors.New("自签未完成。重试时请在指示灯闪烁期间触摸 YubiKey。")
		}
		return nil, errors.New("自签未完成，请检查钥匙连接及 PIN 设置。")
	}
	if len(raw) > 3052 {
		return nil, errors.New("证书超过槽位容量，请保留密钥并使用外部签发流程")
	}
	leaf, err := x509.ParseCertificate(raw)
	if err != nil || !isSelfSigned(leaf) || !matchesUsage(slot, leaf) || fingerprint(leaf.RawSubjectPublicKeyInfo) != state.Key {
		return nil, errors.New("自签证书校验失败，未写入")
	}
	return leaf, nil
}

func (r CardRequest) writeSelfSigned(card *piv.YubiKey, slot piv.Slot, state CardStatus, pub *ecdsa.PublicKey, old *x509.Certificate, management []byte, progress func(string)) (CardStatus, error) {
	var empty CardStatus
	priv, err := card.PrivateKey(slot, pub, piv.KeyAuth{PIN: r.PIN, PINPolicy: pinPolicies[state.PINPolicy]})
	signer, ok := priv.(crypto.Signer)
	if err != nil || !ok {
		return empty, errors.New("无法使用槽位私钥自签")
	}
	leaf, err := selfSignedCertificate(cardSigner{signer, state.TouchPolicy, progress}, slot, state, old, r.Years, time.Now())
	if err != nil {
		return empty, err
	}
	if card.SetCertificate(management, slot, leaf) != nil {
		return empty, errors.New("证书写入未确认，请重新读取")
	}
	next, _, _, err := cardStatus(card, slot)
	if err != nil || next.Serial != state.Serial || next.Key != state.Key || next.Previous != fingerprint(leaf.Raw) || !next.SelfSigned {
		return empty, errors.New("写入后未能复核证书，请重新读取")
	}
	return next, nil
}
