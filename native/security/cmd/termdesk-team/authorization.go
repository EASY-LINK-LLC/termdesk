package main

import (
	"bytes"
	"encoding/json"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

var digestPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var instancePattern = regexp.MustCompile(`^[a-f0-9]{32}$`)
var noncePattern = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{15,63}$`)

func validID(id string) bool {
	return id != "." && id != ".." && identifier.MatchString(id)
}

// Decode object members exactly once. Struct matching would accept case
// aliases and decoding straight into a map would hide duplicate keys.
type record map[string]json.RawMessage
type rows [][2]string

func object(raw []byte) record {
	d := json.NewDecoder(bytes.NewReader(raw))
	if t, e := d.Token(); e != nil || t != json.Delim('{') {
		return nil
	}
	out := record{}
	for d.More() {
		t, e := d.Token()
		name, ok := t.(string)
		if e != nil || !ok || out[name] != nil || !identifier.MatchString(name) {
			return nil
		}
		var data json.RawMessage
		if d.Decode(&data) != nil || bytes.Equal(data, []byte("null")) {
			return nil
		}
		out[name] = data
	}
	if t, e := d.Token(); e != nil || t != json.Delim('}') {
		return nil
	}
	if _, e := d.Token(); e != io.EOF {
		return nil
	}
	return out
}

func (r record) exactly(names ...string) bool {
	if len(r) != len(names) {
		return false
	}
	for _, key := range names {
		if r[key] == nil {
			return false
		}
	}
	return true
}

func plain(s string, limit int) bool {
	if len(s) > limit || strings.TrimSpace(s) != s {
		return false
	}
	for _, c := range s {
		if c == utf8.RuneError || unicode.IsControl(c) || unicode.Is(unicode.Cf, c) || unicode.Is(unicode.Zl, c) || unicode.Is(unicode.Zp, c) {
			return false
		}
	}
	return true
}

func (r record) text(name string) string {
	var s string
	if json.Unmarshal(r[name], &s) != nil || !plain(s, 1024) {
		return ""
	}
	return s
}

func (r record) number(name string) uint64 {
	v, e := strconv.ParseUint(string(r[name]), 10, 64)
	if e != nil {
		return 0
	}
	return v
}

func (r record) display(keys ...string) (rows, error) {
	list := rows{}
	for _, k := range keys {
		var value string
		switch k {
		case "version", "revision", "policy_version", "asset_revision", "batch_size", "safety_version":
			if r.number(k) == 0 {
				return nil, invalid
			}
			value = string(r[k])
		case "batch":
			if r.number(k) == 0 && string(r[k]) != "0" {
				return nil, invalid
			}
			value = string(r[k])
		case "dual", "stop_on_failure", "safety_blocked", "require_piv":
			value = string(r[k])
			if value != "true" && value != "false" {
				return nil, invalid
			}
		case "denied_users", "denied_devices", "denied_keys", "denied_actions":
			var ids []string
			if json.Unmarshal(r[k], &ids) != nil || ids == nil || len(ids) > 64 {
				return nil, invalid
			}
			seen := map[string]bool{}
			for _, id := range ids {
				if !validPolicyValue(k, id) || seen[id] {
					return nil, invalid
				}
				seen[id] = true
			}
			value = strings.Join(ids, "\n")
			if value == "" {
				value = "无"
			}
		default:
			value = r.text(k)
			if value == "" && string(r[k]) != `""` {
				return nil, invalid
			}
		}
		list = append(list, [2]string{k, value})
	}
	return list, nil
}

func utc(s string) (time.Time, bool) {
	t, err := time.Parse(time.RFC3339, s)
	return t, err == nil && t.UTC().Format(time.RFC3339) == s
}

// A dedicated offline confirmation can never sign a grant or online mode.
func (q request) review(now time.Time) (rows, error) {
	if len(q.Payload) > 40960 || !utf8.Valid(q.Payload) {
		return nil, invalid
	}
	m := object(q.Payload)
	if string(m["version"]) != "1" || !validID(m.text("org_id")) {
		return nil, invalid
	}
	expiry, ok := utc(m.text("expires_at"))
	if !ok || !expiry.After(now) {
		return nil, invalid
	}
	if q.Flow == "emergency" {
		if q.Org != "" || q.Actor != "" || q.Role != "" || expiry.After(now.Add(5*time.Minute)) {
			return nil, invalid
		}
		return reviewSafety(m)
	}
	if m.text("org_id") != q.Org || !validID(q.Actor) {
		return nil, invalid
	}
	if q.Flow == "host" {
		return q.reviewHostRecovery(m, now, expiry)
	}
	if q.Flow == "recovery" || q.Flow == "signer" {
		if q.Role != "" || !policyID.MatchString(q.Actor) || !policyID.MatchString(q.Org) ||
			!policyID.MatchString(m.text("user_id")) || !noncePattern.MatchString(m.text("nonce")) ||
			expiry.After(now.Add(5*time.Minute)) || len(q.Payload) > 15*1024 {
			return nil, invalid
		}
		if q.Flow == "signer" {
			return q.reviewSigner(m, expiry)
		}
		if m.text("purpose") != "identity.recover" {
			return nil, invalid
		}
		return q.reviewIdentity(m, expiry)
	}
	if q.Flow == "operation" {
		return q.reviewOperation(m, now, expiry)
	}
	if q.Flow != "" || q.Role != "security" {
		return nil, invalid
	}
	switch m.text("purpose") {
	case "identity.recover", "identity.replace", "identity.revoke", "identity.lost", "identity.backup", "security.policy":
		if expiry.After(now.Add(5*time.Minute)) || len(q.Payload) > 15*1024 {
			return nil, invalid
		}
		return q.reviewIdentity(m, expiry)
	default:
		return review(q.Payload, q.Org, q.Actor, now)
	}
}
