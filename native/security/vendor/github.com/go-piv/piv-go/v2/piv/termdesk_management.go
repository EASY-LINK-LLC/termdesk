// TermDesk local extension. Keep with termdesk_identity.go when refreshing vendor.
package piv

import (
	"bytes"
	"encoding/asn1"
	"errors"
)

// Yubico PivmanData and PivmanProtectedData:
// https://developers.yubico.com/yubikey-manager/API_Documentation/_modules/ykman/piv.html
var (
	adminSelector   = []byte{0x5c, 3, 0x5f, 0xff, 0x00}
	printedSelector = []byte{0x5c, 3, 0x5f, 0xc1, 0x09}
)

// Preserve unrelated flags and fields, including the last PIN change time.
// Never convert an existing PIN-derived or PIN-protected configuration.
func protectedAdminData(raw []byte) ([]byte, error) {
	invalid := errors.New("已有管理密钥保护设置或管理数据格式未知，未更改密钥")
	var fields []byte
	if raw != nil {
		body, rest, err := unmarshalASN1(raw, 2, 0)
		if err != nil || len(rest) != 0 || raw[0] != 0x80 {
			return nil, invalid
		}
		fields = body
	}
	var other []byte
	flags := byte(0x02)
	seen := false
	for len(fields) > 0 {
		var field asn1.RawValue
		rest, err := asn1.Unmarshal(fields, &field)
		if err != nil {
			return nil, invalid
		}
		switch field.FullBytes[0] {
		case 0x81:
			if seen || len(field.Bytes) != 1 || field.Bytes[0]&0x02 != 0 {
				return nil, invalid
			}
			seen = true
			flags |= field.Bytes[0]
		case 0x82:
			return nil, invalid
		default:
			other = append(other, field.FullBytes...)
		}
		fields = rest
	}
	return marshalASN1(0x80, append([]byte{0x81, 1, flags}, other...)), nil
}

type managementDevice interface {
	VerifyPIN(string) error
	SetManagementKey([]byte, []byte) error
	authManagementKey([]byte) error
}

// InitializeManagementKey is only for factory keys on an empty card. A nonempty
// PIN requests protected storage. All operations share Open's PC/SC transaction.
func (yk *YubiKey) InitializeManagementKey(old, next []byte, pin string) error {
	return initializeManagementKey(yk.tx, yk, old, next, pin)
}

func initializeManagementKey(tx identityTx, card managementDevice, old, next []byte, pin string) error {
	if !bytes.Equal(old, DefaultManagementKey) || len(next) != 32 {
		return errors.New("请核对出厂管理密钥和新的 AES-256 密钥")
	}
	raw, err := readCardObject(tx, adminSelector)
	if err != nil {
		return errors.New("无法核对管理密钥保护状态，未更改密钥")
	}
	admin, err := protectedAdminData(raw)
	if err != nil {
		return err
	}
	if pin != "" {
		if card.VerifyPIN(pin) != nil {
			return errors.New("PIV PIN 验证失败，未更改管理密钥。请核对后再试")
		}
		existing, err := readCardObject(tx, printedSelector)
		defer clear(existing)
		if err != nil || existing != nil && !bytes.Equal(existing, []byte{0x88, 0}) {
			return errors.New("卡内保护区已有数据或无法读取，未更改管理密钥")
		}
	}
	if card.SetManagementKey(old, next) != nil || card.authManagementKey(next) != nil {
		return errors.New("管理密钥更改结果未确认，请保留新密钥并核对卡片状态，勿重复更改")
	}
	if pin == "" {
		return nil
	}

	// Metadata.marshal in piv-go v2.6.0 hardcodes a 24-byte key. Encode
	// the actual AES key length and publish the flag only after readback.
	keyField := marshalASN1(0x89, next)
	defer clear(keyField)
	protected := marshalASN1(0x88, keyField)
	defer clear(protected)
	if !writeManagementObject(tx, printedSelector, protected) {
		return errors.New("管理密钥已更改，PIN 保护写入未确认。请保留新密钥并手动输入，勿重复更改")
	}
	if !writeManagementObject(tx, adminSelector, admin) {
		return errors.New("管理密钥已更改并存入卡内，PIN 保护标记未确认。请保留新密钥并核对卡片状态")
	}
	return nil
}

func writeManagementObject(tx identityTx, selector, value []byte) bool {
	data := append(bytes.Clone(selector), 0x53)
	data = append(data, marshalASN1Length(uint64(len(value)))...)
	data = append(data, value...)
	defer clear(data)
	if _, err := tx.Transmit(apdu{instruction: insPutData, param1: 0x3f, param2: 0xff, data: data}); err != nil {
		return false
	}
	got, err := readCardObject(tx, selector)
	defer clear(got)
	return err == nil && bytes.Equal(got, value)
}
