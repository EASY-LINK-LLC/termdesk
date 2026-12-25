package main

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"time"
)

var effectiveRevision = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9.:~_+-]{0,95}$")
var recoveryEvidence = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")

// This authorization is restricted to clearing an unresolved task after
// on-site recovery. The host verifies both independent signers, the current
// safety state and the exact same evidence again before releasing the block.
func (q request) reviewHostRecovery(m record, now, expiry time.Time) (rows, error) {
	fields := []string{"version", "purpose", "instance_id", "org_id", "asset_id", "task_id", "challenge", "expires_at",
		"asset_revision", "policy_version", "safety_version", "safety_blocked", "restriction_digest", "plan_digest", "previous_state", "previous_rollback"}
	if len(q.Payload) > 15*1024 || q.Role != "" || !policyID.MatchString(q.Org) || !policyID.MatchString(q.Actor) ||
		!instancePattern.MatchString(q.Instance) || m.text("instance_id") != q.Instance || m.text("purpose") != "host.recover" ||
		!m.exactly(append(fields, "evidence")...) || !policyTarget.MatchString(m.text("asset_id")) ||
		!instancePattern.MatchString(m.text("task_id")) || expiry.After(now.Add(10*time.Minute)) {
		return nil, invalid
	}
	for _, k := range []string{"challenge", "restriction_digest", "plan_digest"} {
		if !digestPattern.MatchString(m.text(k)) {
			return nil, invalid
		}
	}
	for _, k := range []string{"asset_revision", "policy_version", "safety_version"} {
		if v := m.number(k); v < 1 || v > 9007199254740991 {
			return nil, invalid
		}
	}
	for _, k := range []string{"previous_state", "previous_rollback"} {
		if s := m.text(k); s != "unknown" && s != "failed" {
			return nil, invalid
		}
	}
	evidence := object(m["evidence"])
	details := []string{"effective_revision", "evidence_id", "verified_at"}
	verified, ok := utc(evidence.text("verified_at"))
	if !evidence.exactly(details...) || !effectiveRevision.MatchString(evidence.text("effective_revision")) ||
		!recoveryEvidence.MatchString(evidence.text("evidence_id")) || !ok || verified.After(now) ||
		verified.Before(expiry.Add(-10*time.Minute)) || now.Sub(verified) >= 5*time.Minute {
		return nil, invalid
	}
	view, err := m.display(fields...)
	if err != nil {
		return nil, err
	}
	proof, err := evidence.display(details...)
	if err != nil {
		return nil, err
	}
	full := sha256.Sum256(q.Payload)
	return append(append(view, proof...), [2]string{"recovery_digest", hex.EncodeToString(full[:])}), nil
}
