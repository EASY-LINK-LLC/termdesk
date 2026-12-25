package main

import (
	"strings"
	"testing"
	"time"
)

const grantExample = `{"version":1,"purpose":"grant.issue","org_id":"org1","user_id":"ops1","grant_id":"grant1","asset_id":"asset1","asset_revision":1,"action":"ssh.connect","account_id":"account1","site_id":"","address":"web-01","port":22,"host_key":"SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","gateway_id":"gw1","username":"deployer","credential_ref":"ssh-ref","approval_id":"","request_purpose":"","revision":1,"expires_at":"2026-12-24T00:00:00Z"}`
const memberExample = `{"version":1,"purpose":"member.create","org_id":"org1","user_id":"ops1","role":"ops","name":"Operator","expires_at":"2026-12-24T00:00:00Z","nonce":"nonce1234567890abc","instance_id":"cccccccccccccccccccccccccccccccc","require_piv":true}`

func TestSignedBytes(t *testing.T) {
	now := time.Date(2026, 12, 23, 23, 56, 0, 0, time.UTC)
	ng := strings.NewReplacer("ssh.connect", "nginx.site.publish", "account1", "", "deployer", "", "ssh-ref", "", `"site_id":""`, `"site_id":"site1"`).Replace(grantExample)
	approval := strings.NewReplacer("grant.issue", "access.approve", `"approval_id":""`, `"approval_id":"approval1"`, `"request_purpose":""`, `"request_purpose":"检查服务","ssh_key":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="`).Replace(grantExample)
	for _, input := range []string{grantExample, strings.Replace(grantExample, "grant.issue", "grant.revoke", 1), ng} {
		if _, err := review([]byte(input), "org1", "security1", now); err == nil {
			t.Fatal("asset grant accepted for signing")
		}
	}
	site := strings.NewReplacer("grant.issue", "access.approve", `"approval_id":""`, `"approval_id":"approval1"`, `"request_purpose":""`, `"request_purpose":"检查站点"`).Replace(ng)
	for _, input := range []string{approval, site} {
		rows, err := (request{Payload: []byte(input), Org: "org1", Actor: "security1", Role: "security", Instance: instance}).review(now)
		if err != nil || len(rows) < 8 {
			t.Fatal("valid operation rejected", err)
		}
		fields := map[string]string{}
		for _, row := range rows {
			fields[row[0]] = row[1]
		}
		if fields["org_id"] != "org1" || fields["user_id"] != "ops1" {
			t.Error("target omitted from review")
		}
	}
}

func TestRejectBeforeCardAccess(t *testing.T) {
	now := time.Date(2026, 12, 23, 23, 56, 0, 0, time.UTC)
	for _, pair := range [][2]string{
		{`"version":1`, `"version":2`}, {`"version":1`, `"version":"1"`},
		{`"version":1`, `"Version":1`}, {`"revision":1`, `"revision":1,"revision":1`},
		{`"revision":1`, `"revision":1,"r\u0065vision":1`}, {`"username":"deployer"`, `"username":"deployer","unsafe":true`},
		{`"port":22`, `"port":2.2e1`}, {`"site_id":""`, `"site_id":null`}, {`"site_id":"",`, ""},
		{"org1", "org2"}, {"ops1", "security1"}, {"deployer", `abc\u202edef`}, {"deployer", `abc\u0000def`},
		{"access.approve", "task.execute"}, {"ssh.connect", "nginx.site.publish"}, {"2026-12-24", "2026-12-22"},
		{"2026-12-24", "2027-12-24"}, {"}", "}{}"},
	} {
		approval := strings.NewReplacer("grant.issue", "access.approve", `"approval_id":""`, `"approval_id":"approval1"`, `"request_purpose":""`, `"request_purpose":"检查服务","ssh_key":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="`).Replace(grantExample)
		payload := strings.Replace(approval, pair[0], pair[1], 1)
		if _, err := review([]byte(payload), "org1", "security1", now); err == nil {
			t.Errorf("accepted %s", pair[1])
		}
	}
}
