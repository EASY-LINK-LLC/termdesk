// TermDesk local extension. Keep this file and its tests when refreshing vendor.
// No caller-supplied object identifiers or data are accepted.
package piv

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
)

// Match Yubico's generate_chuid and generate_ccc profiles:
// https://developers.yubico.com/yubikey-manager/API_Documentation/_modules/ykman/piv.html
func newCHUID() []byte {
	// Non-federal FASC-N, UUID v4, profile date, empty signature and LRC.
	data := []byte{
		0x30, 0x19, 0xd4, 0xe7, 0x39, 0xda, 0x73, 0x9c, 0xed, 0x39, 0xce,
		0x73, 0x9d, 0x83, 0x68, 0x58, 0x21, 0x08, 0x42, 0x10, 0x84, 0x21,
		0xc8, 0x42, 0x10, 0xc3, 0xeb,
	}
	id := make([]byte, 16)
	rand.Read(id)
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	data = append(data, marshalASN1(0x34, id)...)
	data = append(data, marshalASN1(0x35, []byte("20300101"))...)
	return append(data, 0x3e, 0, 0xfe, 0)
}

func newCCC() []byte {
	id := make([]byte, 21)
	copy(id, []byte{0xa0, 0, 0, 1, 0x16, 0xff, 2})
	rand.Read(id[7:])
	return append(marshalASN1(0xf0, id),
		0xf1, 1, 0x21, 0xf2, 1, 0x21, 0xf3, 0, 0xf4, 1, 0, 0xf5, 1, 0x10,
		0xf6, 0, 0xf7, 0, 0xfa, 0, 0xfb, 0, 0xfc, 0, 0xfd, 0, 0xfe, 0)
}

type identityObject struct {
	name     string
	tag      byte
	generate func() []byte
}

var identityObjects = [...]identityObject{{"CHUID", 0x02, newCHUID}, {"CCC", 0x07, newCCC}}

type identityTx interface {
	Transmit(apdu) ([]byte, error)
}

func (o identityObject) selector() []byte {
	return []byte{0x5c, 3, 0x5f, 0xc1, o.tag}
}

// Only GET DATA's FILE_NOT_FOUND means absent. ErrNotFound also matches
// 6A88, so neither that sentinel nor an empty response is sufficient.
func (o identityObject) read(tx identityTx) ([]byte, error) {
	return readCardObject(tx, o.selector())
}

func readCardObject(tx identityTx, selector []byte) ([]byte, error) {
	resp, err := tx.Transmit(apdu{instruction: insGetData, param1: 0x3f, param2: 0xff, data: selector})
	if err != nil {
		var sw *apduErr
		if errors.As(err, &sw) && sw.Status() == 0x6a82 {
			return nil, nil
		}
		return nil, err
	}
	obj, rest, err := unmarshalASN1(resp, 1, 0x13)
	if err != nil || len(rest) != 0 || len(obj) == 0 || resp[0] != 0x53 {
		return nil, errors.New("invalid PIV data object response")
	}
	return obj, nil
}

// Check both objects before making any changes. Open holds a PC/SC transaction
// through the final readback. A nil authenticate function means inspect only.
func checkIdentity(tx identityTx, authenticate func() error) ([]string, error) {
	var missing []identityObject
	for _, o := range identityObjects {
		data, err := o.read(tx)
		if err != nil {
			return nil, fmt.Errorf("读取 %s 失败", o.name)
		}
		if data == nil {
			missing = append(missing, o)
		}
	}
	var names []string
	for _, o := range missing {
		if authenticate != nil {
			if data, err := o.read(tx); err != nil || data != nil {
				return nil, fmt.Errorf("无法确认 %s 仍然缺失", o.name)
			}
			if err := authenticate(); err != nil {
				return nil, fmt.Errorf("写入 %s 前管理密钥验证失败", o.name)
			}
			value := o.generate()
			cmd := apdu{instruction: insPutData, param1: 0x3f, param2: 0xff, data: append(o.selector(), marshalASN1(0x53, value)...)}
			if _, err := tx.Transmit(cmd); err != nil {
				return nil, fmt.Errorf("未确认 %s 写入结果", o.name)
			}
			if got, err := o.read(tx); err != nil || !bytes.Equal(got, value) {
				return nil, fmt.Errorf("%s 回读校验失败", o.name)
			}
		}
		names = append(names, o.name)
	}
	return names, nil
}

// MissingCardObjects inspects shared PIV objects without authenticating or writing.
func (yk *YubiKey) MissingCardObjects() ([]string, error) {
	return checkIdentity(yk.tx, nil)
}

// EnsureCardObjects creates only missing CHUID/CCC objects and reports verified writes.
func (yk *YubiKey) EnsureCardObjects(key []byte) ([]string, error) {
	return checkIdentity(yk.tx, func() error { return yk.authManagementKey(key) })
}
