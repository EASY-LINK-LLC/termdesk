package piv

import (
	"bytes"
	"errors"
	"strings"
	"testing"
)

type managementFixture struct {
	t              *testing.T
	admin, printed []byte
	steps, fail    string
}

func (c *managementFixture) VerifyPIN(string) error {
	c.steps += "P"
	if c.fail == "pin" {
		return errors.New("denied")
	}
	return nil
}
func (c *managementFixture) SetManagementKey(old, next []byte) error {
	c.steps += "K"
	if c.fail == "change" {
		return errors.New("failed")
	}
	return nil
}
func (c *managementFixture) authManagementKey(next []byte) error {
	c.steps += "V"
	if c.fail == "auth" {
		return errors.New("denied")
	}
	return nil
}
func (c *managementFixture) Transmit(a apdu) ([]byte, error) {
	if len(a.data) < 5 || a.param1 != 0x3f || a.param2 != 0xff {
		c.t.Fatal("invalid command")
	}
	var obj *[]byte
	var step string
	switch string(a.data[:5]) {
	case "\x5c\x03\x5f\xff\x00":
		obj = &c.admin
		step = "A"
	case "\x5c\x03\x5f\xc1\x09":
		obj = &c.printed
		step = "S"
	default:
		c.t.Fatal("unexpected selector")
	}
	switch a.instruction {
	case insGetData:
		if c.fail == "read"+step {
			return nil, &apduErr{0x6a, 0x88}
		}
		if *obj == nil {
			return nil, &apduErr{0x6a, 0x82}
		}
		return bytes.Clone(*obj), nil
	case insPutData:
		c.steps += step
		if c.fail == step {
			return nil, errors.New("disconnected")
		}
		*obj = bytes.Clone(a.data[5:])
		if c.fail == "corrupt"+step {
			(*obj)[len(*obj)-1] ^= 1
		}
		return nil, nil
	default:
		c.t.Fatal("unexpected command")
	}
	return nil, nil
}

func TestManagementProtectedRoundtrip(t *testing.T) {
	next := bytes.Repeat([]byte{0xab}, 32)
	for _, withAdmin := range []bool{true, false} {
		c := &managementFixture{t: t}
		want := []byte{0x53, 5, 0x80, 3, 0x81, 1, 2}
		if withAdmin {
			c.admin = []byte{0x53, 8, 0x80, 6, 0x81, 1, 1, 0x83, 1, 4}
			want = []byte{0x53, 8, 0x80, 6, 0x81, 1, 3, 0x83, 1, 4}
		}
		if err := initializeManagementKey(c, c, DefaultManagementKey, next, "876543"); err != nil {
			t.Fatal(err)
		}
		if c.steps != "PKVSA" || !bytes.Equal(c.admin, want) || !bytes.Equal(c.printed, append([]byte{0x53, 36, 0x88, 34, 0x89, 32}, next...)) {
			t.Fatal("wrong write sequence or encoding")
		}
		var m Metadata
		if err := m.unmarshal(c.printed[2:]); err != nil || m.ManagementKey == nil || !bytes.Equal(*m.ManagementKey, next) {
			t.Fatal("stored AES-256 key not readable via Metadata")
		}
	}
	c := &managementFixture{t: t, fail: "readS"}
	if err := initializeManagementKey(c, c, DefaultManagementKey, next, ""); err != nil || c.steps != "KV" || c.printed != nil || c.admin != nil {
		t.Fatal("unprotected operation touched metadata or PIN")
	}
}
func TestManagementStopsOnFailure(t *testing.T) {
	for failure, steps := range map[string]string{"readA": "", "readS": "P", "pin": "P", "change": "PK", "auth": "PKV", "S": "PKVS", "corruptS": "PKVS", "A": "PKVSA", "corruptA": "PKVSA", "occupied": "P", "protected": "", "derived": "", "malformed": ""} {
		c := &managementFixture{t: t, fail: failure}
		switch failure {
		case "occupied":
			c.printed = []byte{0x53, 3, 0x88, 1, 1}
		case "protected":
			c.admin = []byte{0x53, 5, 0x80, 3, 0x81, 1, 2}
		case "derived":
			c.admin = []byte{0x53, 4, 0x80, 2, 0x82, 0}
		case "malformed":
			c.admin = []byte{0x53, 2, 0x80, 1}
		}
		err := initializeManagementKey(c, c, DefaultManagementKey, make([]byte, 32), "876543")
		if err == nil || c.steps != steps || strings.Contains(steps, "S") && !strings.Contains(err.Error(), "已更改") {
			t.Errorf("%s: %s %v", failure, c.steps, err)
		}
	}
}
