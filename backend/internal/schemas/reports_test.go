package schemas

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// reportVectors is the part of schemas/reports/vectors.json the schema tests use.
type reportVectors struct {
	Authorizations []struct {
		Name    string          `json:"name"`
		Request json.RawMessage `json:"request"`
	} `json:"authorizations"`
	Reports []struct {
		Name          string          `json:"name"`
		PayloadBase64 string          `json:"payloadBase64"`
		Request       json.RawMessage `json:"request"`
	} `json:"reports"`
	Negative []struct {
		Name                 string          `json:"name"`
		AuthorizationRequest json.RawMessage `json:"authorizationRequest"`
		ReportRequest        json.RawMessage `json:"reportRequest"`
	} `json:"negative"`
}

func loadReportVectors(t *testing.T) reportVectors {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(schemasDir, "reports", "vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v reportVectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// runSchema validates fixtures/<dir>/{valid,invalid} against schema. goCheck, when set, must agree with the schema.
func runSchema(t *testing.T, schema, dir string, kinds []string, goCheck func([]byte) error) {
	t.Helper()
	s := compile(t, schema)
	for _, kind := range kinds {
		for name, b := range fixtures(t, dir+"/"+kind) {
			t.Run(kind+"/"+name, func(t *testing.T) {
				serr := schemaValid(s, b)
				var gerr error
				if goCheck != nil {
					gerr = goCheck(b)
				}
				if kind == "valid" {
					if serr != nil {
						t.Errorf("schema rejected valid fixture: %v", serr)
					}
					if gerr != nil {
						t.Errorf("Go check rejected valid fixture: %v", gerr)
					}
					return
				}
				if serr == nil {
					t.Error("schema accepted invalid fixture")
				}
				if goCheck != nil && gerr == nil {
					t.Error("Go check accepted invalid fixture")
				}
			})
		}
	}
}

func TestReportPayloadSchemaFixtures(t *testing.T) {
	for _, kind := range []string{"decision", "hold", "execution-context"} {
		t.Run(kind, func(t *testing.T) {
			// report.ValidatePayload, which the reporter runs before signing, must agree with the schema on every
			// fixture. It includes the byte-level payload rules.
			runSchema(t, "reports/payloads/"+kind+".v1.schema.json", "reports/"+kind+".v1",
				[]string{"valid", "invalid"}, func(b []byte) error { return report.ValidatePayload(kind, b) })
		})
	}
}

// formatOK reports whether the Go code accepts the request's format. Signature and payload-hash failures are
// semantic, not format, failures, so they count as format-valid.
func formatOK(verify func() error) error {
	err := verify()
	switch report.CodeOf(err) {
	case "", report.CodeBadSignature, report.CodeSignerMismatch, report.CodePayloadHashMismatch:
		return nil
	}
	return err
}

func goReportFormat(b []byte) error {
	req, err := report.DecodeReportRequest(b)
	if err != nil {
		return err
	}
	return formatOK(func() error { _, err := req.Verify(); return err })
}

func goAuthorizationFormat(b []byte) error {
	req, err := report.DecodeAuthorizationRequest(b)
	if err != nil {
		return err
	}
	return formatOK(func() error { _, err := req.Verify(); return err })
}

func TestReportEnvelopeSchemaFixtures(t *testing.T) {
	runSchema(t, "reports/envelopes/report-request.v1.schema.json", "reports/report-request.v1",
		[]string{"invalid"}, goReportFormat)
	runSchema(t, "reports/envelopes/authorization-request.v1.schema.json", "reports/authorization-request.v1",
		[]string{"invalid"}, goAuthorizationFormat)
	runSchema(t, "reports/envelopes/report-response.v1.schema.json", "reports/report-response.v1",
		[]string{"valid", "invalid"}, nil)
	runSchema(t, "reports/envelopes/authorization-response.v1.schema.json", "reports/authorization-response.v1",
		[]string{"valid", "invalid"}, nil)
}

// TestReportVectorsMatchSchemas checks that every vector request, including the negative ones, is schema-valid: the
// negative vectors fail only on signatures, payload hashes, or authorization binding, which no schema can express.
// It also checks each report payload against its kind's schema.
func TestReportVectorsMatchSchemas(t *testing.T) {
	v := loadReportVectors(t)
	reqSchema := compile(t, "reports/envelopes/report-request.v1.schema.json")
	authSchema := compile(t, "reports/envelopes/authorization-request.v1.schema.json")
	for _, a := range v.Authorizations {
		if err := schemaValid(authSchema, a.Request); err != nil {
			t.Errorf("%s: %v", a.Name, err)
		}
	}
	for _, r := range v.Reports {
		if err := schemaValid(reqSchema, r.Request); err != nil {
			t.Errorf("%s: %v", r.Name, err)
		}
		var req report.ReportRequest
		if err := json.Unmarshal(r.Request, &req); err != nil {
			t.Fatal(err)
		}
		payload, err := base64.StdEncoding.DecodeString(r.PayloadBase64)
		if err != nil {
			t.Fatal(err)
		}
		s := compile(t, "reports/payloads/"+req.Report.Kind+".v1.schema.json")
		if err := schemaValid(s, payload); err != nil {
			t.Errorf("%s payload: %v", r.Name, err)
		}
		if err := report.ValidatePayload(req.Report.Kind, payload); err != nil {
			t.Errorf("%s payload: Go check: %v", r.Name, err)
		}
	}
	for _, n := range v.Negative {
		if len(n.AuthorizationRequest) > 0 {
			if err := schemaValid(authSchema, n.AuthorizationRequest); err != nil {
				t.Errorf("%s authorization: %v", n.Name, err)
			}
		}
		if len(n.ReportRequest) > 0 {
			if err := schemaValid(reqSchema, n.ReportRequest); err != nil {
				t.Errorf("%s report: %v", n.Name, err)
			}
		}
	}
}

// TestReportRecordSchema builds served records from the vectors: each report with the authorization that covers it.
func TestReportRecordSchema(t *testing.T) {
	v := loadReportVectors(t)
	s := compile(t, "reports/envelopes/report-record.v1.schema.json")
	var auth, revoke report.AuthorizationRequest
	if err := json.Unmarshal(v.Authorizations[0].Request, &auth); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(v.Authorizations[1].Request, &revoke); err != nil {
		t.Fatal(err)
	}
	type served struct {
		Authorization report.AuthorizationMessage `json:"authorization"`
		Signature     string                      `json:"signature"`
	}
	record := func(r report.ReportRequest, a report.AuthorizationRequest, extra map[string]any) []byte {
		m := map[string]any{
			"schemaVersion": "1",
			"chainId":       r.ChainID,
			"report":        r.Report,
			"signature":     r.Signature,
			"payloadBase64": r.PayloadBase64,
			"authorization": served{Authorization: a.Authorization, Signature: a.Signature},
			"receivedAt":    1798761601,
		}
		for k, val := range extra {
			m[k] = val
		}
		b, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	for _, vec := range v.Reports {
		var r report.ReportRequest
		if err := json.Unmarshal(vec.Request, &r); err != nil {
			t.Fatal(err)
		}
		if err := schemaValid(s, record(r, auth, nil)); err != nil {
			t.Errorf("%s: %v", vec.Name, err)
		}
		if schemaValid(s, record(r, revoke, nil)) == nil {
			t.Errorf("%s: record served with a revocation passed the schema", vec.Name)
		}
		if schemaValid(s, record(r, auth, map[string]any{"senderAddress": "100.64.0.7"})) == nil {
			t.Errorf("%s: record with a sender address passed the schema", vec.Name)
		}
	}
}

// TestOversizedIngestResponses checks that the code the Go reader and decoders return for an ingest body over
// MaxRequestBytes is a code the matching response schema allows, for both ingest endpoints.
func TestOversizedIngestResponses(t *testing.T) {
	big := []byte(`{"schemaVersion":"1","pad":"` + strings.Repeat("a", report.MaxRequestBytes) + `"}`)
	for _, tc := range []struct {
		name   string
		schema string
		decode func([]byte) error
	}{
		{"authorization", "reports/envelopes/authorization-response.v1.schema.json",
			func(b []byte) error { _, err := report.DecodeAuthorizationRequest(b); return err }},
		{"report", "reports/envelopes/report-response.v1.schema.json",
			func(b []byte) error { _, err := report.DecodeReportRequest(b); return err }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := compile(t, tc.schema)
			_, readErr := report.ReadBody(bytes.NewReader(big))
			for _, err := range []error{readErr, tc.decode(big)} {
				code := report.CodeOf(err)
				if code != report.CodePayloadTooLarge {
					t.Fatalf("oversized body: code %q, want %q", code, report.CodePayloadTooLarge)
				}
				resp := []byte(`{"schemaVersion":"1","status":"rejected","code":"` + code + `"}`)
				if err := schemaValid(s, resp); err != nil {
					t.Errorf("response for an oversized body fails the schema: %v", err)
				}
			}
		})
	}
}

// TestReportModelPattern checks the provider model identifier in the decision and hold payload schemas: realistic
// model IDs, including pre-release and namespaced ones, pass, while anything that could carry a URL, host:port,
// dotted hostname, IP address, or credential fails.
func TestReportModelPattern(t *testing.T) {
	good := []string{
		"jev-1.15.0-rc1", "typesafe/jev-1.14", "jev-1.14.0", "mock", "mock-1", "qwen2.5-7b", "llama_3.1-8b",
		"01-ai/yi-1.5-34b", "jev-1.0.0-rc.1", "a", strings.Repeat("a", 64),
	}
	bad := []string{
		"https://x", "a@b", "host:8545", strings.Repeat("a", 65), "",
		"rpc.example.com", "10.0.0.1", "typesafe/10.0.0.1", "x/evil.com", "jev-1.14.", "Jev-1.14", "-jev", "_jev",
		"/etc/jev", "typesafe//jev", "typesafe/", "jev 1.14", "jev\t1", "jev..1", "user:pass@host",
	}
	for _, kind := range []string{"decision", "hold"} {
		s := compile(t, "reports/payloads/"+kind+".v1.schema.json")
		valid := fixtures(t, "reports/"+kind+".v1/valid")
		base := valid[map[string]string{"decision": "swap-simulated.json", "hold": "provider-hold.json"}[kind]]
		with := func(model string) []byte {
			var m map[string]any
			if err := json.Unmarshal(base, &m); err != nil {
				t.Fatal(err)
			}
			m["provider"].(map[string]any)["model"] = model
			b, err := json.Marshal(m)
			if err != nil {
				t.Fatal(err)
			}
			return b
		}
		for _, model := range good {
			if err := schemaValid(s, with(model)); err != nil {
				t.Errorf("%s: model %q rejected: %v", kind, model, err)
			}
		}
		for _, model := range bad {
			if schemaValid(s, with(model)) == nil {
				t.Errorf("%s: model %q accepted", kind, model)
			}
		}
	}
}

// TestServedAuthorizationShapes pins the two served authorization shapes the README describes: a grant's current
// authorization is the whole authorization-request.v1 object, revocations included, while a report record nests only
// the authorization message and signature and carries chainId at the top level.
func TestServedAuthorizationShapes(t *testing.T) {
	v := loadReportVectors(t)
	authSchema := compile(t, "reports/envelopes/authorization-request.v1.schema.json")
	recordSchema := compile(t, "reports/envelopes/report-record.v1.schema.json")
	for _, a := range v.Authorizations {
		if err := schemaValid(authSchema, a.Request); err != nil {
			t.Errorf("%s served as the current authorization: %v", a.Name, err)
		}
	}
	var r report.ReportRequest
	if err := json.Unmarshal(v.Reports[0].Request, &r); err != nil {
		t.Fatal(err)
	}
	var whole map[string]any
	if err := json.Unmarshal(v.Authorizations[0].Request, &whole); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(map[string]any{
		"schemaVersion": "1", "chainId": r.ChainID, "report": r.Report, "signature": r.Signature,
		"payloadBase64": r.PayloadBase64, "authorization": whole,
	})
	if err != nil {
		t.Fatal(err)
	}
	if schemaValid(recordSchema, b) == nil {
		t.Error("report record nesting the whole authorization request, with chainId, passed the schema")
	}
}
