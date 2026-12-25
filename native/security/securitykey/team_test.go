package securitykey

import (
	"testing"

	"github.com/go-piv/piv-go/v2/piv"
)

func TestTeamKeyPolicies(t *testing.T) {
	proof := piv.Attestation{Serial: 1, Version: piv.Version{Major: 5}, Slot: piv.SlotSignature}
	for _, pin := range pinPolicies {
		for _, touch := range touchPolicies {
			proof.PINPolicy, proof.TouchPolicy = pin, touch
			if !validTeamSlot(&proof) {
				t.Errorf("9C rejected for PIN %d touch %d", pin, touch)
			}
			if teamPresence(&proof) != (pin == piv.PINPolicyAlways || touch == piv.TouchPolicyAlways) {
				t.Errorf("unexpected 9C presence policy for PIN %d touch %d", pin, touch)
			}
		}
	}
	proof.PINPolicy, proof.TouchPolicy = 0, 0
	if !validTeamSlot(&proof) {
		t.Fatal("9C identity depends on policy metadata")
	}
	if teamPresence(&proof) || teamPresence(nil) {
		t.Fatal("missing policy evidence must not authorize signing")
	}
	proof.Slot = piv.SlotAuthentication
	if validTeamSlot(&proof) {
		t.Fatal("9A accepted for team signing")
	}
	proof.Slot, proof.Serial = piv.SlotSignature, 0
	if validTeamSlot(&proof) {
		t.Fatal("missing device identity accepted")
	}
}
