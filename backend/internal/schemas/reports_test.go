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

type reportVector struct {
	Name          string          `json:"name"`
	PayloadBase64 string          `json:"payloadBase64"`
	Request       json.RawMessage `json:"request"`
}

// reportVectors is the part of schemas/reports/vectors.json the schema tests use.
type reportVectors struct {
	Authorizations []struct {
		Name    string          `json:"name"`
		Request json.RawMessage `json:"request"`
	} `json:"authorizations"`
	Reports []reportVector `json:"reports"`
	// ReportsV2 are the payload v2 vectors, kept apart so v1-only verifiers keep passing until they read v2.
	ReportsV2 []reportVector `json:"reportsV2"`
	// NegativeV2 are signed v2 reports whose payloads break a v2 rule.
	NegativeV2 []struct {
		reportVector
		ExpectedError string `json:"expectedError"`
	} `json:"negativeV2"`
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
	for _, version := range []string{"v1", "v2"} {
		for _, kind := range []string{"decision", "hold", "execution-context"} {
			t.Run(kind+"."+version, func(t *testing.T) {
				// report.ValidatePayload, which the reporter runs before signing, must agree with the schema on every
				// fixture. It includes the byte-level payload rules and chooses the schema by schemaVersion.
				runSchema(t, "reports/payloads/"+kind+"."+version+".schema.json", "reports/"+kind+"."+version,
					[]string{"valid", "invalid"}, func(b []byte) error { return report.ValidatePayload(kind, b) })
			})
		}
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
	for _, r := range append(append([]reportVector(nil), v.Reports...), v.ReportsV2...) {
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
		version, err := report.PayloadVersion(payload)
		if err != nil {
			t.Fatalf("%s: %v", r.Name, err)
		}
		s := compile(t, "reports/payloads/"+req.Report.Kind+".v"+version+".schema.json")
		if err := schemaValid(s, payload); err != nil {
			t.Errorf("%s payload: %v", r.Name, err)
		}
		if err := report.ValidatePayload(req.Report.Kind, payload); err != nil {
			t.Errorf("%s payload: Go check: %v", r.Name, err)
		}
	}
	// The v2 payload negatives are schema-valid requests. Some payloads fit the JSON Schema and break only a rule
	// it cannot express (catalog, unique keys, reasonCode); report.ValidatePayload rejects every one.
	for _, n := range v.NegativeV2 {
		if err := schemaValid(reqSchema, n.Request); err != nil {
			t.Errorf("%s: %v", n.Name, err)
		}
		payload, err := base64.StdEncoding.DecodeString(n.PayloadBase64)
		if err != nil {
			t.Fatal(err)
		}
		if got := report.CodeOf(report.ValidatePayload(report.KindHold, payload)); got != n.ExpectedError {
			t.Errorf("%s payload: Go check code %q, want %q", n.Name, got, n.ExpectedError)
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

// TestIsModelMatchesSchemaModelDef pins report.IsModel, which the reporter uses to decide whether a provider model
// can be reported, to the payload schemas' $defs.model as merged: the decision and hold definitions must be
// identical, and IsModel must agree with the compiled definition on every string of up to four characters over an
// alphabet covering each rule (letters, digits, '.', '-', '_', '/', uppercase, ':'), on lengths around the 64 limit,
// and on the model lists of TestReportModelPattern.
func TestIsModelMatchesSchemaModelDef(t *testing.T) {
	var defs [2]json.RawMessage
	for i, kind := range []string{"decision", "hold"} {
		b, err := os.ReadFile(filepath.Join(schemasDir, "reports/payloads", kind+".v1.schema.json"))
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Defs map[string]json.RawMessage `json:"$defs"`
		}
		if err := json.Unmarshal(b, &doc); err != nil {
			t.Fatal(err)
		}
		defs[i] = doc.Defs["model"]
	}
	if len(defs[0]) == 0 || !bytes.Equal(defs[0], defs[1]) {
		t.Fatal("decision and hold $defs.model differ or are missing")
	}
	s := compile(t, "reports/payloads/decision.v1.schema.json#/$defs/model")
	var corpus []string
	alphabet := []string{"a", "1", ".", "-", "_", "/", "A", ":"}
	var grow func(prefix string, n int)
	grow = func(prefix string, n int) {
		corpus = append(corpus, prefix)
		if n == 0 {
			return
		}
		for _, c := range alphabet {
			grow(prefix+c, n-1)
		}
	}
	grow("", 4)
	for _, n := range []int{63, 64, 65, 66} {
		corpus = append(corpus, strings.Repeat("a", n), "jev-1."+strings.Repeat("0", n-6), "a/"+strings.Repeat("b", n-2))
	}
	corpus = append(corpus, "jev-1.15.0-rc1", "typesafe/jev-1.14", "01-ai/yi-1.5-34b", "jev-1.0.0-rc.1", "llama_3.1-8b",
		"rpc.example.com", "10.0.0.1", "typesafe/10.0.0.1", "x/evil.com", "user:pass@host", "jev 1.14", "jev\t1", "1-2_3",
		"é", "jév-1")
	accepted := 0
	for _, m := range corpus {
		want := s.Validate(m) == nil
		if got := report.IsModel(m); got != want {
			t.Errorf("model %q: IsModel %v, schema %v", m, got, want)
		}
		if want {
			accepted++
		}
	}
	if accepted == 0 || accepted == len(corpus) {
		t.Fatalf("degenerate corpus: %d of %d accepted", accepted, len(corpus))
	}
	t.Logf("IsModel agrees with $defs.model on %d strings, %d accepted", len(corpus), accepted)
}
