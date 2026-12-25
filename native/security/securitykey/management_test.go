package securitykey

import (
	"bytes"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/go-piv/piv-go/v2/piv"
)

func TestManagementRequest(t *testing.T) {
	on, off := true, false
	valid := CardRequest{Operation: "management", Management: hex.EncodeToString(piv.DefaultManagementKey), NewValue: strings.Repeat("ac", 32), PIN: "876543", ProtectManagement: &on}
	for _, test := range []struct {
		name   string
		mutate func(*CardRequest)
		ok     bool
	}{
		{"protected", func(*CardRequest) {}, true},
		{"manual", func(r *CardRequest) { r.PIN = ""; r.ProtectManagement = &off }, true},
		{"no flag", func(r *CardRequest) { r.ProtectManagement = nil }, false},
		{"unexpected PIN", func(r *CardRequest) { r.ProtectManagement = &off }, false},
		{"no PIN", func(r *CardRequest) { r.PIN = "" }, false},
		{"factory PIN", func(r *CardRequest) { r.PIN = piv.DefaultPIN }, false},
		{"old key", func(r *CardRequest) { r.Management = strings.Repeat("00", 24) }, false},
		{"short key", func(r *CardRequest) { r.NewValue = r.NewValue[:48] }, false},
		{"invalid hex", func(r *CardRequest) { r.NewValue = strings.Repeat("zz", 32) }, false},
	} {
		r := valid
		test.mutate(&r)
		calls := 0
		var saved []byte
		err := r.initializeManagement(piv.Version{Major: 5, Minor: 4, Patch: 2}, func(old, next []byte, pin string) error {
			calls++
			if !bytes.Equal(old, piv.DefaultManagementKey) || len(next) != 32 || pin != r.PIN {
				t.Fatal("incorrect request")
			}
			saved = next
			return nil
		})
		if (err == nil) != test.ok || calls > 1 || (calls == 1) != test.ok || !bytes.Equal(saved, make([]byte, len(saved))) {
			t.Error(test.name, err)
		}
	}
	if valid.initializeManagement(piv.Version{Major: 5, Minor: 4, Patch: 1}, nil) == nil {
		t.Fatal("unsupported firmware")
	}
	for _, r := range []CardRequest{{Operation: "management", Slot: "9A"}, {Operation: "inspect", Slot: "9A", ProtectManagement: &on}} {
		if _, err := ManageCard(r, nil); err == nil || !strings.Contains(err.Error(), "PIN 保护设置") {
			t.Fatal("invalid mode reached reader")
		}
	}
}
