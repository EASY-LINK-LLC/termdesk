package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

var testNow = time.Date(2026, 12, 23, 23, 56, 0, 0, time.UTC)
var until = "2026-12-24T00:00:00Z"
var instance = strings.Repeat("c", 32)
var digest = strings.Repeat("0", 64)

func envelope(q request, p any) request {
	q.Payload, _ = json.Marshal(p)
	if raw, ok := p.(string); ok {
		q.Payload = []byte(raw)
	}
	h := sha256.Sum256(q.Payload)
	q.Digest = hex.EncodeToString(h[:])
	return q
}
func success(t *testing.T, q request) rows {
	t.Helper()
	r, err := q.review(testNow)
	if err != nil {
		t.Fatal(err)
	}
	return r
}
func refused(t *testing.T, q request) {
	t.Helper()
	if _, err := q.review(testNow); err == nil {
		t.Fatal("accepted an invalid authorization")
	}
}

func TestReaderMonitor(t *testing.T) {
	for _, ok := range []bool{false, true} {
		released := false
		removed := make(chan struct{})
		finish := monitorReader(func(wait uint32) bool {
			if wait != 0 {
				time.Sleep(time.Millisecond)
			}
			return ok
		}, func() { released = true }, func() { close(removed) })
		if !ok {
			select {
			case <-removed:
			case <-time.After(time.Second):
				t.Fatal("key loss ignored")
			}
		}
		if finish() != ok || finish() != ok || !released {
			t.Fatal("reader status or cleanup")
		}
	}
	if monitorReader(func(wait uint32) bool { return wait != 0 }, func() {}, func() {})() {
		t.Fatal("lost the final reader status change")
	}
}

func TestOperationApproval(t *testing.T) {
	asset := map[string]any{"asset_id": "host1", "asset_revision": 1, "policy_version": 1, "task_id": strings.Repeat("a", 32), "authorization_id": strings.Repeat("b", 32), "batch": 0, "challenge": digest, "resource_id": "web", "version": "v2", "base_revision": "v1", "digest": "sha256:" + digest, "target": "www.example.test", "impact": "更新配置", "preflight": "passed"}
	p := map[string]any{"version": 1, "purpose": "operation.execute", "org_id": "org", "user_id": "op", "plan_id": instance, "action": "website.publish", "mode": "operations", "reason": "维护测试", "not_before": "2026-12-23T23:57:00Z", "expires_at": until, "batch_size": 1, "stop_on_failure": true, "dual": true, "targets": []any{asset}}
	q := envelope(request{Org: "org", Actor: "op", Role: "ops", Flow: "operation", PlanID: instance}, p)
	rows := success(t, q)
	if len(rows) != len(planFields)+len(targetFields)+3 {
		t.Fatal("incomplete trusted preview")
	}
	for _, change := range [][2]string{
		{`"version":1`, `"version":1,"v\u0065rsion":1`}, {`"asset_revision":1`, `"asset_revision":1,"asset_revision":1`},
		{`"version":"v2"`, `"version":null`}, {`"batch":0`, `"batch":false`}, {`"batch":0`, `"batch":1`}, {`"batch_size":1`, `"batch_size":2`},
		{"website.publish", "mode.open"}, {"website.publish", "host.reboot"}, {"website.publish", "script"}, {"org_id", "Org_id"},
		{"operation.execute", "safety.stop"}, {"更新配置", `更新\u202e配置`}, {"2026-12-23T23:57:00Z", "2026-12-23T23:20:00Z"},
		{"sha256:", "unknown:"}, {`"target"`, `"unknown":true,"target"`}, {`"stop_on_failure":true`, `"stop_on_failure":false`},
	} {
		refused(t, envelope(q, strings.Replace(string(q.Payload), change[0], change[1], 1)))
	}
	other := q
	other.Digest = digest
	refused(t, other)
	q.Role = "security"
	refused(t, q)
	q.Actor = "reviewer"
	success(t, q)
	p["dual"] = false
	refused(t, envelope(q, p))
	p["dual"] = true
	p["targets"] = []any{asset, asset}
	refused(t, envelope(q, p))
	p["purpose"] = "mode.open"
	p["action"] = "mode.open"
	p["targets"] = []any{asset}
	refused(t, envelope(q, p))
	for _, k := range []string{"version", "base_revision", "digest", "resource_id", "impact", "preflight"} {
		asset[k] = ""
	}
	asset["authorization_id"] = asset["task_id"]
	for _, mode := range []string{"operations", "management", "full"} {
		p["mode"] = mode
		success(t, envelope(q, p))
	}
	p["dual"] = false
	q.Role = "ops"
	q.Actor = "op"
	refused(t, envelope(q, p))
}

func TestIndependentSafety(t *testing.T) {
	q := request{Flow: "emergency"}
	p := map[string]any{"version": 1, "purpose": "safety.stop", "org_id": "org", "instance_id": instance, "scope": "global", "scope_id": "org", "targets": "a,b", "safety_version": 1, "evidence_digest": digest, "identity_digest": digest, "nonce": digest, "expires_at": until}
	success(t, envelope(q, p))
	p["purpose"] = "safety.recover"
	success(t, envelope(q, p))
	for _, ids := range []string{"a,a", "a,..", "a,", "b,a", "", ",", "a, b"} {
		p["targets"] = ids
		refused(t, envelope(q, p))
	}
	p["targets"] = "a"
	p["scope"] = "asset"
	refused(t, envelope(q, p))
	p["scope_id"] = "a"
	success(t, envelope(q, p))
	q.Actor = "ops"
	refused(t, envelope(q, p))
	q.Actor = ""
	refused(t, envelope(q, grantExample))
}

func TestPolicyScope(t *testing.T) {
	q := request{Org: "org", Actor: "reviewer", Role: "security", Instance: instance}
	p := map[string]any{"version": 1, "purpose": "security.policy", "org_id": "org", "nonce": "abc-123456789012", "expires_at": until,
		"instance_id": instance, "revision": 1, "previous_digest": strings.Repeat("0", 64), "target_type": "helper", "target_id": "a1", "denied_users": []string{"alice"},
		"denied_devices": []string{}, "denied_keys": []string{digest}, "denied_actions": []string{"ssh.connect"}, "valid_until": "2026-12-24T12:00:00Z"}
	success(t, envelope(q, p))
	for key, bad := range map[string]any{"previous_digest": strings.Repeat("2", 64), "target_type": "asset", "target_id": ".env", "denied_actions": []string{"ssh.*"}, "denied_keys": []string{"k"}, "revision": 1 << 53, "valid_until": until} {
		valid := p[key]
		p[key] = bad
		refused(t, envelope(q, p))
		p[key] = valid
	}
	p["denied_users"] = []string{"alice", "alice"}
	refused(t, envelope(q, p))
	p = map[string]any{"version": 1, "purpose": "identity.replace", "org_id": "org", "nonce": "abc-123456789012", "expires_at": until,
		"instance_id": instance, "user_id": "user", "device_id": digest, "replacement_id": strings.Repeat("1", 64), "certificate_hash": digest}
	success(t, envelope(q, p))
	q.Instance = strings.Repeat("e", 32)
	refused(t, envelope(q, p))
	q.Instance = instance
	q.Actor = "user"
	refused(t, envelope(q, p))
}

func TestOfflineIdentityPurposes(t *testing.T) {
	q := request{Org: "org", Actor: "second", Flow: "bootstrap", Instance: instance}
	p := map[string]any{"version": 1, "purpose": "member.create", "org_id": "org", "nonce": "abc-123456789012", "expires_at": until,
		"name": "First", "role": "security", "user_id": "first", "instance_id": instance, "require_piv": true}
	refused(t, envelope(q, p))
	q.Flow = "recovery"
	q.Instance = instance
	refused(t, envelope(q, p))
	p = map[string]any{"version": 1, "purpose": "identity.recover", "org_id": "org", "nonce": "abc-123456789012", "expires_at": until,
		"instance_id": instance, "user_id": "first", "device_id": digest, "certificate_hash": digest}
	success(t, envelope(q, p))
	for k, bad := range map[string]any{"user_id": "second", "purpose": "identity.revoke", "instance_id": strings.Repeat("f", 32), "device_id": "unknown", "certificate_hash": ""} {
		original := p[k]
		p[k] = bad
		refused(t, envelope(q, p))
		p[k] = original
	}
	q.Flow = "bootstrap"
	refused(t, envelope(q, p))
	q = request{Org: "org", Actor: "second", Role: "security", Instance: instance}
	for _, purpose := range []string{"member.disable", "member.remove"} {
		p := map[string]any{"version": 1, "purpose": purpose, "org_id": "org", "nonce": "abc-123456789012", "expires_at": until,
			"name": "First", "role": "ops", "user_id": "first", "revision": 4, "instance_id": instance}
		refused(t, envelope(q, p))
		p["revision"] = 0
		refused(t, envelope(q, p))
	}
}

func TestRemovedOrganizationActions(t *testing.T) {
	q := request{Org: "lab", Actor: "first", Role: "security", Instance: instance}
	p := map[string]any{"version": 1, "purpose": "organization.create", "instance_id": instance, "org_id": q.Org,
		"user_id": "member", "name": "Other", "organization_id": "other", "expires_at": until, "nonce": "abc-123456789012"}
	refused(t, envelope(q, p))
}

func TestRejectMembershipSigning(t *testing.T) {
	q := request{Org: "org1", Actor: "security1", Role: "security", Instance: instance, Payload: []byte(memberExample)}
	refused(t, q)
}

func TestOfflineSignerRoster(t *testing.T) {
	q := request{Org: "org", Actor: "second", Flow: "signer", Instance: instance}
	p := map[string]any{"version": 1, "purpose": "signer.lost", "org_id": "org", "nonce": "abc-123456789012", "expires_at": until,
		"role": "ops", "user_id": "first", "instance_id": instance, "previous_digest": strings.Repeat("b", 64), "revision": 1, "device_id": strings.Repeat("c", 64)}
	success(t, envelope(q, p))
	p["replacement_id"] = strings.Repeat("d", 64)
	p["certificate_hash"] = strings.Repeat("e", 64)
	p["valid_until"] = "2027-01-01T00:00:00Z"
	refused(t, envelope(q, p))
	for _, purpose := range []string{"signer.replace", "signer.backup", "signer.recover"} {
		p["purpose"] = purpose
		success(t, envelope(q, p))
	}
	for k, bad := range map[string]any{"role": "system", "purpose": "identity.recover", "user_id": "second", "instance_id": strings.Repeat("f", 32), "previous_digest": digest, "valid_until": until, "revision": 1 << 53, "certificate_hash": "bad", "replacement_id": p["device_id"]} {
		original := p[k]
		p[k] = bad
		refused(t, envelope(q, p))
		p[k] = original
	}
	p["purpose"] = "signer.enroll"
	refused(t, envelope(q, p))
	p["device_id"] = digest
	success(t, envelope(q, p))
	p["organization_id"] = "new-org"
	refused(t, envelope(q, p))
	p["role"] = "security"
	refused(t, envelope(q, p))
	p["organization_id"] = q.Org
	refused(t, envelope(q, p))
	p["organization_id"] = "new-org"
	p["purpose"] = "signer.backup"
	refused(t, envelope(q, p))
	p["device_id"] = strings.Repeat("c", 64)
	refused(t, envelope(q, p))
	delete(p, "organization_id")
	success(t, envelope(q, p))
	q.Flow = "recovery"
	refused(t, envelope(q, p))
}

func TestGatewayPurposes(t *testing.T) {
	q := request{Org: "org1", Actor: "review", Role: "security"}
	for _, action := range []string{"sftp.list", "sftp.download", "sftp.upload", "sftp.rename", "sftp.delete", "rdp.connect", "ssh.exec"} {
		raw := strings.Replace(grantExample, "ssh.connect", action, 1)
		if action == "ssh.exec" {
			refused(t, envelope(q, raw))
			raw = strings.Replace(raw, `"account_id":`, `"command_id":"memory","account_id":`, 1)
		}
		success(t, envelope(q, raw))
		raw = strings.NewReplacer("grant.issue", "access.approve", `"approval_id":""`, `"approval_id":"a1"`, `"request_purpose":""`, `"request_purpose":"检查","ssh_key":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="`).Replace(raw)
		success(t, envelope(q, raw))
	}
	refused(t, envelope(q, strings.Replace(grantExample, "ssh.connect", "sftp.other", 1)))
}

func TestReaderPresence(t *testing.T) {
	const present = 0x20
	if !unchanged(0, present) || !unchanged(0x10020, 0x10120) {
		t.Fatal("unexpected loss")
	}
	for _, flags := range []uint32{0x10000, 0x20020, 0x10021, 0x10024, 0x10028, 0x10030, 0x10220, 0x10420} {
		if unchanged(0x10020, flags) {
			t.Fatal("accepted unknown or changed card")
		}
	}
}
