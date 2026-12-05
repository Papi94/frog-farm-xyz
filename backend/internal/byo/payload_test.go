package byo

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestPayloadFixtures runs every schemas/examples/byo fixture through ValidatePayload: valid ones pass, invalid ones
// fail. It keeps the Go checker in agreement with the JSON Schemas.
func TestPayloadFixtures(t *testing.T) {
	for _, kind := range []string{KindPermitGrant, KindPermitChange, KindPermitRevoke, KindAdapterEnable} {
		for _, verdict := range []string{"valid", "invalid"} {
			dir := filepath.Join(schemasDir, "examples", "byo", "proposal."+kind+".v1", verdict)
			entries, err := os.ReadDir(dir)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) == 0 {
				t.Fatalf("%s: no fixtures", dir)
			}
			for _, e := range entries {
				b, err := os.ReadFile(filepath.Join(dir, e.Name()))
				if err != nil {
					t.Fatal(err)
				}
				_, err = ValidatePayload(kind, b)
				if verdict == "valid" && err != nil {
					t.Errorf("%s/%s/%s rejected: %v", kind, verdict, e.Name(), err)
				}
				if verdict == "invalid" && err == nil {
					t.Errorf("%s/%s/%s accepted", kind, verdict, e.Name())
				}
			}
		}
	}
}

// TestPayloadRulesBeyondSchema covers what FrogVault would reject at grant time but a schema cannot state.
func TestPayloadRulesBeyondSchema(t *testing.T) {
	base, err := os.ReadFile(filepath.Join(schemasDir, "examples", "byo", "proposal.permit.grant.v1", "valid", "careful-preset.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ValidatePayload(KindPermitGrant, base); err != nil {
		t.Fatal(err)
	}
	for name, edit := range map[string][2]string{
		"same-token":     {`"tokenOut": "0x9a65000000000000000000000000000000000002"`, `"tokenOut": "0x600d000000000000000000000000000000000001"`},
		"cap-over-total": {`"maxAmountPerTrade": "10000000"`, `"maxAmountPerTrade": "30000001"`},
		"zero-adapter":   {`"adapter": "0x0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"`, `"adapter": "0x0000000000000000000000000000000000000000"`},
		"bad-checksum":   {`"adapter": "0x0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"`, `"adapter": "0x0A0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"`},
		"kind-mismatch":  {`"kind": "permit.grant"`, `"kind": "permit.change"`},
		"repeated-name":  {`"schemaVersion": "1",`, `"schemaVersion": "1", "schemaVersion": "1",`},
	} {
		b := strings.Replace(string(base), edit[0], edit[1], 1)
		if b == string(base) {
			t.Fatalf("%s: edit did not apply", name)
		}
		if _, err := ValidatePayload(KindPermitGrant, []byte(b)); CodeOf(err) != CodePayloadInvalid {
			t.Errorf("%s: got %v, want payload-invalid", name, err)
		}
	}
	reason := `{"schemaVersion":"1","kind":"permit.revoke","grantIds":["3"],"reason":{"code":"byo-goal-reached","fields":[` +
		`{"key":"asset","kind":"symbol","value":"tWBTC"},{"key":"asset","kind":"symbol","value":"tUSDC"}]}}`
	if _, err := ValidatePayload(KindPermitRevoke, []byte(reason)); CodeOf(err) != CodePayloadInvalid {
		t.Errorf("repeated reason key: got %v, want payload-invalid", err)
	}
	if _, err := ValidatePayload("owner.calls", base); CodeOf(err) != CodeUnknownKind {
		t.Errorf("unknown kind: got %v", err)
	}
	big := `{"schemaVersion":"1","kind":"permit.revoke","grantIds":["3"],"pad":"` + strings.Repeat("a", MaxPayloadBytes) + `"}`
	if _, err := ValidatePayload(KindPermitRevoke, []byte(big)); CodeOf(err) != CodePayloadTooLarge {
		t.Errorf("oversized payload: got %v", err)
	}
}
