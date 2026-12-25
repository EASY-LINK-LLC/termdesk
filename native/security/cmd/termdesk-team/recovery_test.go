package main

import (
	"strings"
	"testing"
	"time"
)

func TestHostRecovery(t *testing.T) {
	evidence := map[string]any{"effective_revision": "3:1.2.3~abc+1", "evidence_id": "local-backup.001", "verified_at": "2026-12-23T23:55:30Z"}
	data := map[string]any{
		"version": 1, "purpose": "host.recover", "instance_id": instance, "org_id": "org", "asset_id": "app-1",
		"task_id": strings.Repeat("d", 32), "challenge": digest, "expires_at": until, "asset_revision": 1,
		"policy_version": 10, "safety_version": 2, "safety_blocked": false, "restriction_digest": strings.Repeat("2", 64), "plan_digest": strings.Repeat("3", 64),
		"previous_state": "unknown", "previous_rollback": "failed", "evidence": evidence,
	}
	q := envelope(request{Org: "org", Actor: "op", Instance: instance, Flow: "host"}, data)
	seen := map[string]string{}
	for _, item := range success(t, q) {
		seen[item[0]] = item[1]
	}
	if len(seen) != 20 || seen["safety_blocked"] != "false" || seen["recovery_digest"] != q.Digest || seen["evidence_id"] != evidence["evidence_id"] || seen["previous_rollback"] != "failed" {
		t.Fatal("incomplete recovery consent")
	}
	data["safety_blocked"] = true
	for _, item := range success(t, envelope(q, data)) {
		seen[item[0]] = item[1]
	}
	if seen["safety_blocked"] != "true" || seen["recovery_digest"] == q.Digest {
		t.Fatal("blocked recovery not shown separately")
	}
	delete(data, "safety_blocked")
	refused(t, envelope(q, data))
	for _, change := range [][2]string{
		{"host.recover", "safety.recover"}, {"org\"", "other\""}, {"app-1", ".host"}, {"unknown", "active"}, {"failed", "succeeded"},
		{"23:55:30", "23:56:01"}, {"23:55:30", "23:51:00"}, {"23:55:30", "23:55:30.5"},
		{"00:00:00", "00:06:01"}, {"00:00:00", "00:06:00"}, {"3:1.2.3~abc+1", "/tmp"}, {"local-backup.001", "_invalid"},
		{"\"evidence_id\"", "\"evidence_id\":\"old\",\"evidence_id\""}, {"\"plan_digest\"", "\"extra\":1,\"plan_digest\""},
		{"\"safety_version\":2", "\"safety_version\":0"}, {"\"asset_revision\":1", "\"asset_revision\":9007199254740992"},
		{"\"safety_blocked\":false", "\"safety_blocked\":0"}, {"\"safety_blocked\":false", "\"safety_blocked\":\"false\""},
		{digest, "invalid"}, {instance, strings.Repeat("a", 32)},
	} {
		refused(t, envelope(q, strings.Replace(string(q.Payload), change[0], change[1], 1)))
	}
	for _, flow := range []string{"", "signer", "bootstrap", "emergency", "recovery", "operation"} {
		other := q
		other.Flow = flow
		refused(t, other)
	}
	if _, err := q.review(testNow.Add(5 * time.Minute)); err == nil {
		t.Fatal("recovery authorization did not expire")
	}
}
