package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var operationID = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$`)
var planFields = []string{"version", "purpose", "org_id", "user_id", "plan_id", "action", "mode", "reason", "not_before", "expires_at", "batch_size", "stop_on_failure", "dual"}
var targetFields = []string{"asset_id", "asset_revision", "policy_version", "task_id", "challenge", "authorization_id", "batch", "resource_id", "version", "digest", "base_revision", "target", "impact", "preflight"}

func minimumMode(action string) int {
	switch action {
	case "mode.open", "service.start", "service.stop", "service.restart", "website.publish":
		return 1
	case "package.install", "package.upgrade", "package.remove", "component.update", "certificate.renew",
		"container.start", "container.stop", "container.restart", "container.create", "database.create", "database.alter", "database.grant",
		"database.rotate", "database.disable", "backup.run", "backup.restore", "backup.overwrite", "os.patch":
		return 2
	case "container.host.create", "os.upgrade", "kernel.upgrade", "host.reboot", "host.shutdown":
		return 3
	}
	return 4
}

func (q request) reviewOperation(p record, now, expiry time.Time) (rows, error) {
	if len(q.Payload) > 15*1024 || !p.exactly(append(planFields, "targets")...) ||
		!operationID.MatchString(q.Org) || !operationID.MatchString(p.text("user_id")) ||
		!instancePattern.MatchString(q.PlanID) || p.text("plan_id") != q.PlanID {
		return nil, invalid
	}
	hash := sha256.Sum256(q.Payload)
	if q.Digest != hex.EncodeToString(hash[:]) {
		return nil, invalid
	}
	dual := string(p["dual"]) == "true"
	if !(q.Role == "ops" && p.text("user_id") == q.Actor || q.Role == "security" && p.text("user_id") != q.Actor && dual) {
		return nil, invalid
	}
	start, ok := utc(p.text("not_before"))
	if !ok || start.After(now.Add(5*time.Minute)) || !expiry.After(start) || expiry.Sub(start) > 30*time.Minute ||
		expiry.After(now.Add(35*time.Minute)) || p.text("reason") == "" || len(p.text("reason")) > 256 ||
		string(p["stop_on_failure"]) != "true" {
		return nil, invalid
	}
	action, purpose := p.text("action"), p.text("purpose")
	level := map[string]int{"operations": 1, "management": 2, "full": 3}[p.text("mode")]
	if level < minimumMode(action) || (purpose != "mode.open" && purpose != "operation.execute") || (action == "mode.open") != (purpose == "mode.open") {
		return nil, invalid
	}
	var targets []json.RawMessage
	batch := p.number("batch_size")
	if json.Unmarshal(p["targets"], &targets) != nil || len(targets) < 1 || len(targets) > 8 || batch < 1 || batch > uint64(len(targets)) ||
		(purpose == "mode.open" && len(targets) != 1) ||
		(!dual && (purpose == "mode.open" || level == 3 || action == "backup.overwrite" || len(targets) > 1)) {
		return nil, invalid
	}
	result, err := p.display(planFields...)
	if err != nil {
		return nil, err
	}
	result = append(result, [2]string{"plan_digest", q.Digest}, [2]string{"target_count", strconv.Itoa(len(targets))})
	assets, tasks, challenges := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for i, raw := range targets {
		target := object(raw)
		b := 0
		if i > 0 {
			b = 1 + (i-1)/int(batch)
		}
		a, id, ch := target.text("asset_id"), target.text("task_id"), target.text("challenge")
		if !target.exactly(targetFields...) || !operationID.MatchString(a) || !instancePattern.MatchString(id) ||
			!digestPattern.MatchString(ch) || !instancePattern.MatchString(target.text("authorization_id")) ||
			assets[a] || tasks[id] || challenges[ch] || string(target["batch"]) != strconv.Itoa(b) ||
			target.text("target") == "" || len(target.text("target")) > 256 || len(target.text("impact")) > 512 ||
			len(target.text("preflight")) > 512 || len(target.text("version")) > 128 || len(target.text("base_revision")) > 128 {
			return nil, invalid
		}
		assets[a], tasks[id], challenges[ch] = true, true, true
		if purpose == "mode.open" {
			if target.text("authorization_id") != id {
				return nil, invalid
			}
			for _, field := range []string{"resource_id", "version", "digest", "base_revision", "impact", "preflight"} {
				if string(target[field]) != `""` {
					return nil, invalid
				}
			}
		} else {
			digest, found := strings.CutPrefix(target.text("digest"), "sha256:")
			if !found || !digestPattern.MatchString(digest) || !operationID.MatchString(target.text("resource_id")) || target.text("authorization_id") == id {
				return nil, invalid
			}
		}
		// "version" is numeric in the top-level object but a string on targets.
		target["target_version"] = target["version"]
		fields := append([]string(nil), targetFields...)
		fields[8] = "target_version"
		r, err := target.display(fields...)
		if err != nil {
			return nil, err
		}
		result = append(result, [2]string{"target_index", strconv.Itoa(i + 1)})
		result = append(result, r...)
	}
	return result, nil
}
