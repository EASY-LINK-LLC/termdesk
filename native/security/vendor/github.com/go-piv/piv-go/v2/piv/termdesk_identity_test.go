package piv

import (
	"bytes"
	"encoding/hex"
	"errors"
	"slices"
	"testing"
)

type identityCard struct {
	t       *testing.T
	data    map[byte][]byte
	writes  []byte
	fail    byte
	corrupt bool
}

func (c *identityCard) Transmit(a apdu) ([]byte, error) {
	if a.param1 != 0x3f || a.param2 != 0xff || len(a.data) < 5 || !bytes.Equal(a.data[:4], []byte{0x5c, 3, 0x5f, 0xc1}) || (a.data[4] != 2 && a.data[4] != 7) {
		c.t.Fatal("command outside CHUID/CCC")
	}
	tag := a.data[4]
	switch a.instruction {
	case 0xcb:
		if len(a.data) != 5 {
			c.t.Fatal("invalid GET DATA")
		}
		if data, ok := c.data[tag]; ok {
			return data, nil
		}
		return nil, &apduErr{0x6a, 0x82}
	case 0xdb:
		if _, ok := c.data[tag]; ok {
			c.t.Fatal("attempt to overwrite existing object")
		}
		if tag == c.fail {
			return nil, errors.New("interrupted")
		}
		c.writes = append(c.writes, tag)
		c.data[tag] = slices.Clone(a.data[5:])
		if c.corrupt {
			c.data[tag][2] ^= 1
		}
		return nil, nil
	default:
		c.t.Fatal("unexpected instruction")
		return nil, nil
	}
}

func TestIdentityPreservesExistingAndOnlyFillsMissing(t *testing.T) {
	for mask := 0; mask < 4; mask++ {
		c := &identityCard{t: t, data: map[byte][]byte{5: {0x53, 1, 9}}}
		var want []string
		for i, tag := range []byte{2, 7} {
			if mask&(1<<i) != 0 {
				c.data[tag] = []byte{0x53, 1, tag}
			} else {
				want = append(want, []string{"CHUID", "CCC"}[i])
			}
		}
		if list, err := checkIdentity(c, nil); err != nil || !slices.Equal(list, want) || len(c.writes) != 0 {
			t.Fatal("inspection", list, err)
		}
		count := 0
		auth := func() error { count++; return nil }
		if list, err := checkIdentity(c, auth); err != nil || !slices.Equal(list, want) {
			t.Fatal(list, err)
		}
		if list, err := checkIdentity(c, auth); err != nil || len(list) != 0 || count != len(want) || len(c.writes) != count {
			t.Fatal("not idempotent", list, err)
		}
	}
}

func TestIdentityFailureStopsBeforeNextWrite(t *testing.T) {
	auth := func() error { return nil }
	for _, invalid := range [][]byte{nil, {0x53, 0}, {0x53, 2, 0}, {0x53, 1, 0, 1}, {0x73, 1, 0}, {0x52, 1, 0}} {
		c := &identityCard{t: t, data: map[byte][]byte{7: invalid}}
		if _, err := checkIdentity(c, auth); err == nil || len(c.writes) > 0 {
			t.Fatal("malformed second object must stop both writes")
		}
	}
	c := &identityCard{t: t, data: map[byte][]byte{}, fail: 7}
	if _, err := checkIdentity(c, func() error { return errors.New("denied") }); err == nil || len(c.writes) > 0 {
		t.Fatal("management authentication required")
	}
	if _, err := checkIdentity(c, auth); err == nil || !bytes.Equal(c.writes, []byte{2}) {
		t.Fatal("partial write")
	}
	c.fail = 0
	if list, err := checkIdentity(c, auth); err != nil || !slices.Equal(list, []string{"CCC"}) || !bytes.Equal(c.writes, []byte{2, 7}) {
		t.Fatal("resume", list, err)
	}
	c = &identityCard{t: t, data: map[byte][]byte{}, corrupt: true}
	if _, err := checkIdentity(c, auth); err == nil || !bytes.Equal(c.writes, []byte{2}) {
		t.Fatal("readback mismatch")
	}
}

type failingIdentityTx struct{ err error }

func (c failingIdentityTx) Transmit(apdu) ([]byte, error) { return nil, c.err }
func TestIdentityRequiresExplicitAbsence(t *testing.T) {
	for _, e := range []error{&apduErr{0x6a, 0x88}, &apduErr{0x69, 0x82}, ErrNotFound, errors.New("disconnected")} {
		if _, err := checkIdentity(failingIdentityTx{e}, func() error { t.Fatal("unexpected authentication"); return nil }); err == nil {
			t.Fatal(e)
		}
	}
}

func TestIdentityProfiles(t *testing.T) {
	chuid, ccc := newCHUID(), newCCC()
	if bytes.Equal(chuid, newCHUID()) || bytes.Equal(ccc, newCCC()) || chuid[35]>>4 != 4 || chuid[37]>>6 != 2 {
		t.Fatal("random IDs or UUID version")
	}
	clear(chuid[29:45])
	clear(ccc[9:23])
	if hex.EncodeToString(chuid) != "3019d4e739da739ced39ce739d836858210842108421c84210c3eb341000000000000000000000000000000000350832303330303130313e00fe00" ||
		hex.EncodeToString(ccc) != "f015a000000116ff020000000000000000000000000000f10121f20121f300f40100f50110f600f700fa00fb00fc00fd00fe00" {
		t.Fatalf("unexpected profiles %x %x", chuid, ccc)
	}
}
