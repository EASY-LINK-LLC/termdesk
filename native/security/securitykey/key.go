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
type reader struct {
	name string
	id   Identity
}
type cardKey struct {
	public *ecdh.PublicKey
	handle *piv.ECDSAPrivateKey
}

func (k cardKey) PublicKey() *ecdh.PublicKey                { return k.public }
func (k cardKey) Curve() ecdh.Curve                         { return k.public.Curve() }
func (k cardKey) ECDH(peer *ecdh.PublicKey) ([]byte, error) { return k.handle.ECDH(peer) }

// Devices acquires and releases each PC/SC transaction independently. No
// private key operation is performed while building the selection list.
func Devices() ([]Device, error) {
	names, err := piv.Cards()
	if err != nil {
		return nil, errors.New("无法访问系统智能卡服务，请重新插入 YubiKey 后重试")
	}
	var devices []Device
	var lastErr error
	for _, name := range names {
		err := visit(name, func(_ *piv.YubiKey, id Identity, _ *ecdsa.PublicKey) error {
			devices = append(devices, reader{name: name, id: id})
			return nil
		})
		if err != nil {
			lastErr = err
		}
	}
	if len(devices) == 0 && lastErr != nil {
		return nil, lastErr
	}
	return devices, nil
}

func visit(name string, use func(*piv.YubiKey, Identity, *ecdsa.PublicKey) error) error {
	card, err := piv.Open(name)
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
		return errors.New("无法读取 YubiKey 设备证明")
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
func (r reader) Identify() (Identity, error) { return r.id, nil }

func (r reader) WithKey(use func(ecdh.KeyExchanger) error) error {
	return visit(r.name, func(card *piv.YubiKey, id Identity, pub *ecdsa.PublicKey) error {
		// Re-attest on the same handle used for ECDH. A reader name can be
		// reused by another device after an unplug or a change of port.
		if id.Serial != r.id.Serial || !id.Public.Equal(r.id.Public) {
			return errors.New("所选 YubiKey 已更改，请重新选择")
		}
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
