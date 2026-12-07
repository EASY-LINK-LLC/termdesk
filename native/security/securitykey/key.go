package securitykey

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"errors"
	"github.com/go-piv/piv-go/v2/piv"
)

type Identity struct {
	Serial uint32
	Public *ecdh.PublicKey
}
type Device interface {
	Identify() (Identity, error)
	WithKey(func(ecdh.KeyExchanger) error) error
}
type Reader struct{}
type cardKey struct {
	public *ecdh.PublicKey
	handle *piv.ECDSAPrivateKey
}

func (k cardKey) PublicKey() *ecdh.PublicKey                { return k.public }
func (k cardKey) Curve() ecdh.Curve                         { return k.public.Curve() }
func (k cardKey) ECDH(peer *ecdh.PublicKey) ([]byte, error) { return k.handle.ECDH(peer) }

func visit(use func(*piv.YubiKey, Identity, *ecdsa.PublicKey) error) error {
	readers, err := piv.Cards()
	if err != nil {
		return errors.New("无法访问系统智能卡服务，请重新插入 YubiKey 后重试")
	}
	if len(readers) == 0 {
		return errors.New("未检测到智能卡读卡器，请插入 YubiKey")
	}
	if len(readers) > 1 {
		return errors.New("请只连接本次使用的一把 YubiKey，再重试")
	}
	card, err := piv.Open(readers[0])
	if err != nil {
		return errors.New("无法连接到 YubiKey，请确认钥匙已插好后重试")
	}
	defer card.Close()
	cert, err := card.Attest(slot84)
	if err != nil {
		return errors.New("请先在 YubiKey 的 PIV 84 槽生成配对密钥")
	}
	deviceCert, err := card.AttestationCertificate()
	if err != nil {
		return err
	}
	att, err := verifyAttestation(deviceCert, cert)
	if err != nil || att.Serial == 0 || att.Version.Major != 5 || att.Slot != slot84 || att.TouchPolicy != piv.TouchPolicyAlways || att.PINPolicy != piv.PINPolicyNever {
		return errors.New("设备证明或 PIV 策略不匹配，需要设备生成的每次触摸密钥")
	}
	pub, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok {
		return errors.New("配对需要 P-256 公钥")
	}
	key, err := pub.ECDH()
	if err != nil || key.Curve() != ecdh.P256() {
		return errors.New("配对需要 P-256 公钥")
	}
	return use(card, Identity{att.Serial, key}, pub)
}
func (Reader) Identify() (id Identity, err error) {
	err = visit(func(_ *piv.YubiKey, i Identity, _ *ecdsa.PublicKey) error { id = i; return nil })
	return
}
func (Reader) WithKey(use func(ecdh.KeyExchanger) error) error {
	return visit(func(card *piv.YubiKey, id Identity, pub *ecdsa.PublicKey) error {
		key, err := card.PrivateKey(slot84, pub, piv.KeyAuth{})
		if err != nil {
			return err
		}
		handle, ok := key.(*piv.ECDSAPrivateKey)
		if !ok {
			return errors.New("设备未提供 P-256 密钥协商")
		}
		return use(cardKey{id.Public, handle})
	})
}

var slot84, _ = piv.RetiredKeyManagementSlot(0x84)
