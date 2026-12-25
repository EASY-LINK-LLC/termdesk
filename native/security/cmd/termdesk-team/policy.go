package main

import (
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var policyID = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$`)
var policyTarget = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$`)
var policyAction = regexp.MustCompile(`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,4}$`)

func validPolicyValue(field, id string) bool {
	switch field {
	case "denied_users":
		return policyID.MatchString(id)
	case "denied_devices", "denied_keys":
		return digestPattern.MatchString(id)
	case "denied_actions":
		return len(id) <= 128 && policyAction.MatchString(id)
	}
	return false
}

func (q request) reviewIdentity(m record, expiry time.Time) (rows, error) {
	keys := []string{"version", "purpose", "org_id", "instance_id", "expires_at", "nonce"}
	if !instancePattern.MatchString(q.Instance) || m.text("instance_id") != q.Instance ||
		!policyID.MatchString(q.Org) || !noncePattern.MatchString(m.text("nonce")) || m.number("revision") > 9007199254740991 {
		return nil, invalid
	}
	if m.text("purpose") != "security.policy" {
		if !policyID.MatchString(m.text("user_id")) || m.text("user_id") == q.Actor {
			return nil, invalid
		}
		keys = append(keys, "user_id")
	}
	switch m.text("purpose") {
	case "identity.recover", "identity.replace", "identity.revoke", "identity.lost", "identity.backup":
		keys = append(keys, "device_id")
		if !digestPattern.MatchString(m.text("device_id")) {
			return nil, invalid
		}
		if m.text("purpose") != "identity.revoke" && m.text("purpose") != "identity.lost" {
			if !digestPattern.MatchString(m.text("certificate_hash")) {
				return nil, invalid
			}
			keys = append(keys, "certificate_hash")
		}
		if m.text("purpose") == "identity.replace" || m.text("purpose") == "identity.backup" {
			if !digestPattern.MatchString(m.text("replacement_id")) || m.text("device_id") == m.text("replacement_id") {
				return nil, invalid
			}
			keys = append(keys, "replacement_id")
		}
	case "security.policy":
		keys = append(keys, "revision", "previous_digest", "target_type", "target_id", "denied_users", "denied_devices", "denied_keys", "denied_actions", "valid_until")
		until, ok := utc(m.text("valid_until"))
		switch m.text("target_type") {
		case "gateway", "credential", "independent", "helper":
		default:
			return nil, invalid
		}
		if !ok || !until.After(expiry) || until.Sub(expiry) > 30*24*time.Hour || !policyTarget.MatchString(m.text("target_id")) ||
			!digestPattern.MatchString(m.text("previous_digest")) || (m.number("revision") == 1) != (m.text("previous_digest") == strings.Repeat("0", 64)) {
			return nil, invalid
		}
	default:
		return nil, invalid
	}
	if !m.exactly(keys...) {
		return nil, invalid
	}
	return m.display(keys...)
}

func (q request) reviewSigner(m record, expiry time.Time) (rows, error) {
	keys := []string{"version", "purpose", "org_id"}
	enroll := m.text("purpose") == "signer.enroll"
	keys = append(keys, "user_id", "role", "instance_id", "nonce", "expires_at", "previous_digest", "revision", "device_id")
	if !instancePattern.MatchString(q.Instance) || m.text("instance_id") != q.Instance || m.text("user_id") == q.Actor ||
		(m.text("role") != "security" && m.text("role") != "ops") || !digestPattern.MatchString(m.text("device_id")) ||
		enroll != (m.text("device_id") == strings.Repeat("0", 64)) ||
		!digestPattern.MatchString(m.text("previous_digest")) || m.text("previous_digest") == strings.Repeat("0", 64) ||
		m.number("revision") < 1 || m.number("revision") > 9007199254740991 {
		return nil, invalid
	}
	switch m.text("purpose") {
	case "signer.lost":
	case "signer.enroll", "signer.backup", "signer.replace", "signer.recover":
		keys = append(keys, "replacement_id", "certificate_hash", "valid_until")
		until, ok := utc(m.text("valid_until"))
		if !ok || !until.After(expiry) || !digestPattern.MatchString(m.text("replacement_id")) || m.text("replacement_id") == strings.Repeat("0", 64) ||
			m.text("replacement_id") == m.text("device_id") || !digestPattern.MatchString(m.text("certificate_hash")) {
			return nil, invalid
		}
	default:
		return nil, invalid
	}
	if !m.exactly(keys...) {
		return nil, invalid
	}
	return m.display(keys...)
}

func reviewSafety(m record) (rows, error) {
	keys := []string{"version", "purpose", "org_id", "instance_id", "scope", "scope_id", "safety_version", "evidence_digest", "identity_digest", "nonce", "expires_at"}
	if !m.exactly(append(keys, "targets")...) ||
		(m.text("purpose") != "safety.stop" && m.text("purpose") != "safety.recover") ||
		!instancePattern.MatchString(m.text("instance_id")) || !validID(m.text("scope_id")) {
		return nil, invalid
	}
	for _, field := range []string{"evidence_digest", "identity_digest", "nonce"} {
		if !digestPattern.MatchString(m.text(field)) {
			return nil, invalid
		}
	}
	var text string
	if json.Unmarshal(m["targets"], &text) != nil {
		return nil, invalid
	}
	targets := strings.Split(text, ",")
	if len(targets) > 128 {
		return nil, invalid
	}
	for i, id := range targets {
		if !validID(id) || i > 0 && targets[i-1] >= id {
			return nil, invalid
		}
	}
	switch m.text("scope") {
	case "global":
		if m.text("scope_id") != m.text("org_id") {
			return nil, invalid
		}
	case "asset":
		if len(targets) != 1 || m.text("scope_id") != targets[0] {
			return nil, invalid
		}
	case "region":
	default:
		return nil, invalid
	}
	view, err := m.display(keys...)
	if err != nil {
		return nil, err
	}
	return append(view, [2]string{"target_count", strconv.Itoa(len(targets))}, [2]string{"targets", strings.Join(targets, "\n")}), nil
}
