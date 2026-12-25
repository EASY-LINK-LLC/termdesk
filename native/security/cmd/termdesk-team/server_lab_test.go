//go:build opsdesk_lab

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSavedOriginals(t *testing.T) {
	dir := os.Getenv("OPSDESK_SAVED_ORIGINALS")
	if dir == "" {
		t.Skip("run OPSDESK_DESKTOP_EVIDENCE=1 npm test -- tests/team-original.test.ts")
	}
	for _, action := range []string{"component.update", "kernel.upgrade", "os.upgrade", "host.reboot", "host.shutdown"} {
		raw, err := os.ReadFile(filepath.Join(dir, action+".json"))
		if err != nil {
			t.Fatal("missing isolated original")
		}
		h := sha256.Sum256(raw)
		q := request{Org: "org", Actor: "provider", Role: "ops", Flow: "operation", PlanID: strings.Repeat("a", 32), Digest: hex.EncodeToString(h[:]), Payload: raw}
		for _, role := range []string{"ops", "security"} {
			if role == "security" {
				q.Role, q.Actor = role, "reviewer"
			}
			fields, err := q.review(time.Now())
			if err != nil || len(fields) != len(planFields)+len(targetFields)+3 {
				t.Fatal("saved original does not match native review", action, role)
			}
		}
		q.Payload = append(raw, '\n')
		if _, err := q.review(time.Now()); err == nil {
			t.Fatal("appending LF must invalidate the old digest")
		}
	}
}

// The optional cross-project test exercises only the production parser. It
// cannot access a card or produce signatures.
func TestDesktopServerManifest(t *testing.T) {
	path := os.Getenv("OPSDESK_TERM_PLAN")
	if path == "" {
		t.Skip("run tests/integration/team-server.mjs with --plans")
	}
	var plan struct {
		Payload []byte
		ID      string `json:"plan_id"`
	}
	raw, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(raw, &plan) != nil {
		t.Fatal("missing isolated Server payload")
	}
	h := sha256.Sum256(plan.Payload)
	q := request{Actor: "deploy", Org: "lab", Role: "ops", Flow: "operation", PlanID: plan.ID, Digest: hex.EncodeToString(h[:]), Payload: plan.Payload}
	rows, err := q.review(time.Now())
	if err != nil || len(rows) != len(planFields)+len(targetFields)+3 {
		t.Fatal("Server manifest does not match trusted preview")
	}
	q.Role, q.Actor = "security", "review"
	if _, err := q.review(time.Now()); err != nil {
		t.Fatal("independent reviewer cannot verify the same bytes")
	}
	q.Actor = "deploy"
	if _, err := q.review(time.Now()); err == nil {
		t.Fatal("self-review accepted")
	}
}
