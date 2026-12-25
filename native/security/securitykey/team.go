package securitykey

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/x509"
	"errors"

	"github.com/go-piv/piv-go/v2/piv"
)

// AttestedTeamKey never selects the workspace slot or generates/replaces a key.
func AttestedTeamKey(card *piv.YubiKey) (*ecdsa.PublicKey, *x509.Certificate, *x509.Certificate, error) {
	slot, err := card.Attest(piv.SlotSignature)
	if err != nil {
		return nil, nil, nil, errors.New("需要 YubiKey 专用签名槽 9C")
	}
	device, err := card.AttestationCertificate()
	if err != nil {
		return nil, nil, nil, errors.New("无法读取设备证明")
	}
	att, err := verifyAttestation(device, slot)
	pub, ok := slot.PublicKey.(*ecdsa.PublicKey)
	if err != nil || !ok || pub.Curve != elliptic.P256() || !validTeamSlot(att) {
		return nil, nil, nil, errors.New("需要通过硬件证明的 YubiKey 5 卡内 9C P-256 签名密钥")
	}
	if !teamPresence(att) {
		return nil, nil, nil, errors.New("团队签署要求 9C 每次验证 PIN 或每次触摸。请使用符合要求的独立钥匙，不要覆盖现有密钥")
	}
	return pub, device, slot, nil
}

// Identity verification and the operation's user-presence policy are independent.
func teamPresence(att *piv.Attestation) bool {
	return att != nil && (att.PINPolicy == piv.PINPolicyAlways || att.TouchPolicy == piv.TouchPolicyAlways)
}

func validTeamSlot(att *piv.Attestation) bool {
	return att != nil && att.Serial != 0 && att.Version.Major == 5 && att.Slot == piv.SlotSignature
}
