package report

import (
	"encoding/json"
	"strings"
	"testing"
)

const holdOK = `{"schemaVersion":"1","strategy":{"name":"stock-trader","version":"1.0.0"},"reasonCode":"market-hours","checks":[{"name":"market-hours","ok":false}]}`

func TestValidatePayload(t *testing.T) {
	if err := ValidatePayload(KindHold, []byte(holdOK)); err != nil {
		t.Fatal(err)
	}
	cases := map[string]struct {
		kind, payload, code string
	}{
		"unknown kind":      {"trade", holdOK, CodeMalformed},
		"wrong kind schema": {KindDecision, holdOK, CodePayloadInvalid},
		"null strategy":     {KindHold, strings.Replace(holdOK, `{"name":"stock-trader","version":"1.0.0"}`, `null`, 1), CodePayloadInvalid},
		"null checks":       {KindHold, strings.Replace(holdOK, `[{"name":"market-hours","ok":false}]`, `null`, 1), CodePayloadInvalid},
		"string bool":       {KindHold, strings.Replace(holdOK, `"ok":false`, `"ok":"false"`, 1), CodePayloadInvalid},
		"repeated member":   {KindHold, strings.Replace(holdOK, `"reasonCode":"market-hours"`, `"reasonCode":"market-hours","reasonCode":"x"`, 1), CodePayloadInvalid},
		"differently cased": {KindHold, strings.Replace(holdOK, `"reasonCode"`, `"ReasonCode"`, 1), CodePayloadInvalid},
		"escaped dot":       {KindHold, strings.Replace(holdOK, `"checks"`, `"summary":"rpc.example","checks"`, 1), CodePayloadInvalid},
		"redacted marker":   {KindHold, strings.Replace(holdOK, `"market-hours","checks"`, `"[redacted]","checks"`, 1), CodePayloadInvalid},
		"rate limit float":  {KindHold, strings.Replace(holdOK, `"checks"`, `"rateLimitedUntil":1.5,"checks"`, 1), CodePayloadInvalid},
		"rate limit huge":   {KindHold, strings.Replace(holdOK, `"checks"`, `"rateLimitedUntil":1099511627776,"checks"`, 1), CodePayloadInvalid},
		"top-level array":   {KindHold, `[` + holdOK + `]`, CodePayloadInvalid},
	}
	for name, c := range cases {
		err := ValidatePayload(c.kind, []byte(c.payload))
		if CodeOf(err) != c.code {
			t.Errorf("%s: got %v, want %s", name, err, c.code)
		}
	}
	// JSON Schema counts 1.0 and 1e3 as integers.
	ok := strings.Replace(holdOK, `"checks"`, `"rateLimitedUntil":1e3,"checks"`, 1)
	if err := ValidatePayload(KindHold, []byte(ok)); err != nil {
		t.Errorf("integer-valued exponent rejected: %v", err)
	}
	// Errors never quote payload content.
	err := ValidatePayload(KindHold, []byte(strings.Replace(holdOK, `"checks"`, `"rpcUrl":"x","checks"`, 1)))
	if err == nil || strings.Contains(err.Error(), "rpcUrl") {
		t.Errorf("unknown member: %v", err)
	}
}

func TestSafeTextHelpers(t *testing.T) {
	for _, s := range []string{"market closed (outside the configured session)", "provider chose hold"} {
		if !IsSafeText(s) {
			t.Errorf("%q rejected", s)
		}
	}
	for _, s := range []string{"", "see https://x", "10.0.0.1", "/etc/passwd", "a@b", strings.Repeat("a", 25), "line\nbreak"} {
		if IsSafeText(s) {
			t.Errorf("%q accepted", s)
		}
	}
	if !IsCode("rate-limit") || IsCode("Rate-limit") || IsCode(strings.Repeat("a", 49)) {
		t.Error("IsCode")
	}
	if !IsModel("jev-1.14.0") || IsModel("api.typesafe.ai") || IsModel("10.0.0.1") {
		t.Error("IsModel")
	}
}

// TestIsModel mirrors the model lists in internal/schemas TestReportModelPattern, so the Go check accepts exactly the
// pre-release and namespaced IDs the JSON Schema accepts.
func TestIsModel(t *testing.T) {
	for _, s := range []string{
		"jev-1.15.0-rc1", "typesafe/jev-1.14", "jev-1.14.0", "mock", "mock-1", "qwen2.5-7b", "llama_3.1-8b",
		"01-ai/yi-1.5-34b", "jev-1.0.0-rc.1", "a", strings.Repeat("a", 64),
	} {
		if !IsModel(s) {
			t.Errorf("%q rejected", s)
		}
	}
	for _, s := range []string{
		"https://x", "a@b", "host:8545", strings.Repeat("a", 65), "", "rpc.example.com", "10.0.0.1",
		"typesafe/10.0.0.1", "x/evil.com", "jev-1.14.", "Jev-1.14", "-jev", "_jev", "/etc/jev", "typesafe//jev",
		"typesafe/", "jev 1.14", "jev\t1", "jev..1", "user:pass@host", "1-2_3",
	} {
		if IsModel(s) {
			t.Errorf("%q accepted", s)
		}
	}
}

func TestNumberBoundsBeforeExactParse(t *testing.T) {
	for _, in := range []string{"1e9999999", "1E-9999999", "1e+401", strings.Repeat("1", 129)} {
		if _, err := number(json.RawMessage(in)); err == nil {
			t.Errorf("number(%.20q) accepted", in)
		}
	}
	for _, in := range []string{"1", "0.5", "1e0", "1.0", "-2.5e-3", "1e400", "1E+10"} {
		if _, err := number(json.RawMessage(in)); err != nil {
			t.Errorf("number(%q): %v", in, err)
		}
	}
}
