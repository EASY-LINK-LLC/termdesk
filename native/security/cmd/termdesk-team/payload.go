package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

var invalid = errors.New("签署内容、用途、目标或有效期无效")
var identifier = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,128}$`)
var fingerprint = regexp.MustCompile(`^SHA256:[A-Za-z0-9+/]{43}$`)
var common = []string{"version", "purpose", "org_id", "user_id", "expires_at"}
var grant = []string{"grant_id", "asset_id", "asset_revision", "action", "account_id", "site_id", "address", "port", "host_key", "gateway_id", "username", "credential_ref", "approval_id", "request_purpose", "revision"}

// Signed access approvals are flat. Decode each field once without
// case folding, null coercion, replacement characters or numeric rounding.
func review(payload []byte, org, actor string, now time.Time) ([][2]string, error) {
	if len(payload) > 16384 || !utf8.Valid(payload) || !identifier.MatchString(actor) {
		return nil, invalid
	}
	d := json.NewDecoder(bytes.NewReader(payload))
	d.UseNumber()
	if token, e := d.Token(); e != nil || token != json.Delim('{') {
		return nil, invalid
	}
	fields := map[string]string{}
	for d.More() {
		token, e := d.Token()
		key, ok := token.(string)
		if e != nil || !ok {
			return nil, invalid
		}
		if _, found := fields[key]; found {
			return nil, invalid
		}
		v, e := d.Token()
		if e != nil {
			return nil, invalid
		}
		switch key {
		case "version", "asset_revision", "port", "revision":
			n, ok := v.(json.Number)
			if !ok {
				return nil, invalid
			}
			value, e := strconv.ParseUint(n.String(), 10, 53)
			if e != nil || value < 1 || key == "port" && value > 65535 {
				return nil, invalid
			}
			fields[key] = n.String()
		default:
			s, ok := v.(string)
			if !ok || len(s) > 1024 || strings.TrimSpace(s) != s {
				return nil, invalid
			}
			for _, r := range s {
				if r == utf8.RuneError || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Zl, r) || unicode.Is(unicode.Zp, r) {
					return nil, invalid
				}
			}
			fields[key] = s
		}
	}
	if token, e := d.Token(); e != nil || token != json.Delim('}') {
		return nil, invalid
	}
	if _, e := d.Token(); e != io.EOF {
		return nil, invalid
	}
	if fields["version"] != "1" || fields["org_id"] != org || fields["user_id"] == actor {
		return nil, invalid
	}
	purpose := fields["purpose"]
	var keys []string
	maxTTL := 30 * 24 * time.Hour
	switch purpose {
	case "access.approve":
		keys = grant
		if fields["address"] == "" || !fingerprint.MatchString(fields["host_key"]) || fields["gateway_id"] == "" || fields["asset_id"] == "" || fields["grant_id"] == "" {
			return nil, invalid
		}
		maxTTL = 15 * time.Minute
		if fields["request_purpose"] == "" || fields["approval_id"] == "" {
			return nil, invalid
		}
		switch fields["action"] {
		case "ssh.connect", "ssh.exec", "sftp.list", "sftp.download", "sftp.upload", "sftp.rename", "sftp.delete", "rdp.connect":
			if fields["action"] == "ssh.exec" {
				switch fields["command_id"] {
				case "uptime", "disk_usage", "memory", "kernel", "failed_services":
				default:
					return nil, invalid
				}
				keys = append(keys, "command_id")
			}
			raw, err := base64.StdEncoding.Strict().DecodeString(fields["ssh_key"])
			if err != nil || len(raw) != 32 || base64.StdEncoding.EncodeToString(raw) != fields["ssh_key"] {
				return nil, invalid
			}
			keys = append(keys, "ssh_key")
			if fields["account_id"] == "" || fields["username"] == "" || fields["credential_ref"] == "" || fields["site_id"] != "" {
				return nil, invalid
			}
		case "nginx.site.publish", "metrics.read":
			if fields["account_id"] != "" || fields["username"] != "" || fields["credential_ref"] != "" || (fields["site_id"] != "") != (fields["action"] == "nginx.site.publish") {
				return nil, invalid
			}
		default:
			return nil, invalid
		}
	default:
		return nil, invalid
	}
	expiry, e := time.Parse(time.RFC3339, fields["expires_at"])
	if e != nil || !strings.HasSuffix(fields["expires_at"], "Z") || !expiry.After(now) || expiry.After(now.Add(maxTTL)) {
		return nil, invalid
	}
	rows := [][2]string{}
	for _, group := range [][]string{common, keys} {
		for _, key := range group {
			v, ok := fields[key]
			if !ok || strings.HasSuffix(key, "_id") && v != "" && !identifier.MatchString(v) {
				return nil, invalid
			}
			rows = append(rows, [2]string{key, v})
		}
	}
	if len(fields) != len(rows) || org == "" || fields["user_id"] == "" {
		return nil, invalid
	}
	return rows, nil
}
