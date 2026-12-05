package ingest_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

const (
	issuedAt0 = 1798761600 // the first report vector's issuedAt
	expiresAt = 1801353600 // the authorization vector's expiresAt
)

var (
	responseSchemaOnce sync.Once
	responseSchemas    map[string]*jsonschema.Schema
)

func compileSchema(t *testing.T, rel string) *jsonschema.Schema {
	t.Helper()
	path, err := filepath.Abs(filepath.Join(indexertest.SchemasDir, rel))
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	s, err := c.Compile(path)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func schemaFor(t *testing.T, path string) *jsonschema.Schema {
	responseSchemaOnce.Do(func() {
		responseSchemas = map[string]*jsonschema.Schema{
			ingest.PathAuthorizations: compileSchema(t, "reports/envelopes/authorization-response.v1.schema.json"),
			ingest.PathReports:        compileSchema(t, "reports/envelopes/report-response.v1.schema.json"),
		}
	})
	return responseSchemas[path]
}

type env struct {
	t      *testing.T
	dir    string
	st     *store.Store
	grants *indexertest.FakeGrants
	h      *ingest.Handler
	mu     sync.Mutex
	now    time.Time
	logs   *bytes.Buffer
	cfg    ingest.Config
}

func newEnv(t *testing.T, chainID uint64) *env {
	t.Helper()
	e := &env{t: t, dir: t.TempDir(), grants: indexertest.NewFakeGrants(), now: time.Unix(issuedAt0, 0), logs: &bytes.Buffer{}}
	e.cfg = ingest.Config{
		ChainID: chainID, ReporterPerMinute: 6000, ReporterBurst: 1000, GlobalPerMinute: 60000, GlobalBurst: 10000,
		Now: e.clock,
	}
	e.open()
	if err := e.st.CommitChain(store.ChainBatch{From: 1, To: 1, ToHash: indexertest.BlockHash(1), Logs: []store.RawLog{
		indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, indexertest.VectorVault, indexertest.At{Block: 1, Time: 1}),
	}}, true); err != nil {
		t.Fatal(err)
	}
	e.grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: indexertest.DevAddress(t, 1)})
	t.Cleanup(func() { e.st.Close() })
	return e
}

func (e *env) open() {
	e.t.Helper()
	st, err := store.Open(e.dir, store.Meta{ChainID: e.cfg.ChainID, Factory: indexertest.Factory, StartBlock: 1}, nil)
	if err != nil {
		e.t.Fatal(err)
	}
	e.st = st
	h, err := ingest.New(e.cfg, st, e.grants, slog.New(slog.NewTextHandler(e.logs, nil)))
	if err != nil {
		e.t.Fatal(err)
	}
	e.h = h
}

// restart closes and reopens the store, as after a crash or deploy.
func (e *env) restart() {
	e.st.Close()
	e.open()
}

func (e *env) clock() time.Time {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.now
}

func (e *env) setNow(unix int64) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.now = time.Unix(unix, 0)
}

type response struct {
	Status     string `json:"status"`
	Code       string `json:"code"`
	RetryAfter int    `json:"retryAfterSeconds"`
	http       int
}

func (e *env) do(path string, body []byte, mutate ...func(*http.Request)) response {
	e.t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for _, m := range mutate {
		m(req)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	raw := rec.Body.Bytes()
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		e.t.Fatalf("response is not JSON: %s", raw)
	}
	if err := schemaFor(e.t, path).Validate(inst); err != nil {
		e.t.Fatalf("response %s does not match its schema: %v", raw, err)
	}
	var r response
	json.Unmarshal(raw, &r)
	r.http = rec.Code
	return r
}

func (e *env) expect(path string, body []byte, wantCode string) response {
	e.t.Helper()
	r := e.do(path, body)
	if r.Code != wantCode {
		e.t.Fatalf("POST %s: code %q (status %s, HTTP %d), want %q", path, r.Code, r.Status, r.http, wantCode)
	}
	return r
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// authorize signs an authorization with the operator (anvil 1) for grant 1 of the vector vault.
func (e *env) authorize(nonce uint64, reporter common.Address, expires uint64) []byte {
	e.t.Helper()
	return e.authorizeGrant(1, nonce, reporter, expires)
}

func (e *env) authorizeGrant(grant int64, nonce uint64, reporter common.Address, expires uint64) []byte {
	e.t.Helper()
	a := report.Authorization{
		Vault: indexertest.VectorVault, GrantID: big.NewInt(grant), Operator: indexertest.DevAddress(e.t, 1),
		Reporter: reporter, Nonce: nonce, ExpiresAt: expires,
	}
	req, err := report.SignAuthorization(e.cfg.ChainID, a, indexertest.DevKey(e.t, 1))
	if err != nil {
		e.t.Fatal(err)
	}
	return mustJSON(e.t, req)
}

// signReport signs a report for grant 1 with anvil key reporterIndex.
func (e *env) signReport(reporterIndex int, seq, issued uint64, kind string, payload []byte) []byte {
	e.t.Helper()
	return e.signReportGrant(1, reporterIndex, seq, issued, kind, payload)
}

func (e *env) signReportGrant(grant int64, reporterIndex int, seq, issued uint64, kind string, payload []byte) []byte {
	e.t.Helper()
	r := report.Report{
		Vault: indexertest.VectorVault, GrantID: big.NewInt(grant), Operator: indexertest.DevAddress(e.t, 1),
		Reporter: indexertest.DevAddress(e.t, reporterIndex), Sequence: seq, IssuedAt: issued, Kind: kind,
	}
	req, err := report.SignReport(e.cfg.ChainID, r, payload, indexertest.DevKey(e.t, reporterIndex))
	if err != nil {
		e.t.Fatal(err)
	}
	return mustJSON(e.t, req)
}

func decisionPayload(t *testing.T) []byte {
	return []byte(indexertest.LoadVectors(t).Reports[0].Payload)
}

func reporter(t *testing.T) common.Address { return indexertest.DevAddress(t, 2) }

func TestDevAccounts(t *testing.T) {
	want := map[int]string{
		1: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
		2: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
		3: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
	}
	for i, a := range want {
		if got := indexertest.DevAddress(t, i).Hex(); got != a {
			t.Errorf("anvil %d: %s, want %s", i, got, a)
		}
	}
}

func TestEmbeddedPayloadSchemasMatchSpec(t *testing.T) {
	specs, err := filepath.Glob(filepath.Join(indexertest.SchemasDir, "reports", "payloads", "*.schema.json"))
	if err != nil || len(specs) < 6 {
		t.Fatalf("payload schemas: %v %v", specs, err)
	}
	copies, err := filepath.Glob(filepath.Join("payloads", "*.schema.json"))
	if err != nil || len(copies) != len(specs) {
		t.Errorf("payloads/ holds %d schemas, the specification %d", len(copies), len(specs))
	}
	for _, path := range specs {
		name := filepath.Base(path)
		spec, err := os.ReadFile(filepath.Join(indexertest.SchemasDir, "reports", "payloads", name))
		if err != nil {
			t.Fatal(err)
		}
		embedded, err := os.ReadFile(filepath.Join("payloads", name))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(spec, embedded) {
			t.Errorf("payloads/%s differs from schemas/reports/payloads/%s; copy it again", name, name)
		}
	}
}

// TestPayloadValidatorMatchesExamples runs the embedded payload schemas over every payload fixture in
// schemas/examples/reports, so the indexer accepts and rejects exactly what the specification does.
func TestPayloadValidatorMatchesExamples(t *testing.T) {
	pv, err := ingest.NewPayloadValidator()
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]string{
		"decision.v1": report.KindDecision, "hold.v1": report.KindHold, "execution-context.v1": report.KindExecutionContext,
		"decision.v2": report.KindDecision, "hold.v2": report.KindHold, "execution-context.v2": report.KindExecutionContext,
	}
	for dir, kind := range kinds {
		for _, want := range []string{"valid", "invalid"} {
			files, err := filepath.Glob(filepath.Join(indexertest.SchemasDir, "examples", "reports", dir, want, "*.json"))
			if err != nil || len(files) == 0 {
				t.Fatalf("%s/%s: no fixtures (%v)", dir, want, err)
			}
			for _, f := range files {
				b, err := os.ReadFile(f)
				if err != nil {
					t.Fatal(err)
				}
				err = pv.Validate(kind, b)
				if (err == nil) != (want == "valid") {
					t.Errorf("%s/%s/%s: validator error %v", dir, want, filepath.Base(f), err)
				}
			}
		}
	}
}

// TestHappyPathVectors submits the vector authorization and every report vector, in order, and checks that each
// resubmission is an idempotent duplicate, also after a restart.
func TestHappyPathVectors(t *testing.T) {
	e := newEnv(t, indexertest.VectorChainID)
	v := indexertest.LoadVectors(t)
	e.expect(ingest.PathAuthorizations, v.Authorizations[0].Request, ingest.CodeAccepted)
	for _, r := range v.Reports {
		var req report.ReportRequest
		json.Unmarshal(r.Request, &req)
		e.setNow(int64(mustUint(t, req.Report.IssuedAt)) + 2)
		resp := e.expect(ingest.PathReports, r.Request, ingest.CodeAccepted)
		if resp.http != http.StatusOK || resp.Status != "accepted" {
			t.Fatalf("%s: %+v", r.Name, resp)
		}
	}
	e.restart()
	e.expect(ingest.PathAuthorizations, v.Authorizations[0].Request, ingest.CodeDuplicate)
	for _, r := range v.Reports {
		e.expect(ingest.PathReports, r.Request, ingest.CodeDuplicate)
	}
	got, total := e.st.Reports(indexertest.VectorVault, "1", store.Page{Limit: 10})
	if total != len(v.Reports) {
		t.Fatalf("stored %d reports, want %d", total, len(v.Reports))
	}
	for i, r := range v.Reports {
		if got[i].PayloadBase64 != r.PayloadBase64 {
			t.Errorf("%s: payload not stored verbatim", r.Name)
		}
		var req report.ReportRequest
		json.Unmarshal(r.Request, &req)
		if got[i].Signature != req.Signature || got[i].Report != req.Report {
			t.Errorf("%s: message or signature not stored verbatim", r.Name)
		}
		var auth report.AuthorizationRequest
		json.Unmarshal(v.Authorizations[0].Request, &auth)
		if got[i].Authorization.Signature != auth.Signature || got[i].Authorization.Authorization != auth.Authorization {
			t.Errorf("%s: covering authorization not stored", r.Name)
		}
	}

	// The revocation vector then ends the reporter's reports.
	e.expect(ingest.PathAuthorizations, v.Authorizations[1].Request, ingest.CodeAccepted)
	e.expect(ingest.PathReports, e.signReport(2, 10, issuedAt0+300, report.KindDecision, decisionPayload(t)),
		report.CodeReporterNotAuthorized)
}

// TestV2Vectors submits the v1 and then the v2 report vectors in sequence order: the indexer accepts payload v1 and
// v2 for every kind. Each v2 payload negative is a correctly signed, covered report that ingest rejects as
// payload-invalid without storing it, including an x- code from provider rules and a code outside the catalog.
func TestV2Vectors(t *testing.T) {
	e := newEnv(t, indexertest.VectorChainID)
	v := indexertest.LoadVectors(t)
	if len(v.ReportsV2) < 4 || len(v.NegativeV2) == 0 {
		t.Fatal("vectors.json has no v2 vectors")
	}
	e.expect(ingest.PathAuthorizations, v.Authorizations[0].Request, ingest.CodeAccepted)
	all := append(append([]indexertest.ReportVector(nil), v.Reports...), v.ReportsV2...)
	for _, r := range all {
		var req report.ReportRequest
		json.Unmarshal(r.Request, &req)
		e.setNow(int64(mustUint(t, req.Report.IssuedAt)) + 2)
		e.expect(ingest.PathReports, r.Request, ingest.CodeAccepted)
	}
	for _, n := range v.NegativeV2 {
		var req report.ReportRequest
		json.Unmarshal(n.Request, &req)
		e.setNow(int64(mustUint(t, req.Report.IssuedAt)) + 2)
		if resp := e.expect(ingest.PathReports, n.Request, n.ExpectedError); resp.http == http.StatusOK {
			t.Errorf("%s: HTTP %d", n.Name, resp.http)
		}
	}
	got, total := e.st.Reports(indexertest.VectorVault, "1", store.Page{Limit: 20})
	if total != len(all) {
		t.Fatalf("stored %d reports, want %d", total, len(all))
	}
	for i, r := range all {
		if got[i].PayloadBase64 != r.PayloadBase64 {
			t.Errorf("%s: payload not stored verbatim", r.Name)
		}
	}
}

func mustUint(t *testing.T, s string) uint64 {
	t.Helper()
	n, ok := new(big.Int).SetString(s, 10)
	if !ok {
		t.Fatal("bad integer")
	}
	return n.Uint64()
}

func TestNegativeVectors(t *testing.T) {
	v := indexertest.LoadVectors(t)
	for _, n := range v.Negative {
		t.Run(n.Name, func(t *testing.T) {
			var chainID uint64 = indexertest.VectorChainID
			body := n.ReportRequest
			if body == nil {
				body = n.AuthorizationRequest
			}
			var probe struct {
				ChainID uint64 `json:"chainId"`
			}
			json.Unmarshal(body, &probe)
			chainID = probe.ChainID // index the chain the request names, so the signature check decides
			e := newEnv(t, chainID)
			if n.ReportRequest == nil {
				want := n.ExpectedError
				// The ingest refuses an unindexed vault from the claimed fields before any signature work (Codex
				// I1), so a request naming another vault is unknown-vault here, whatever its signature.
				var claim struct {
					Authorization struct {
						Vault string `json:"vault"`
					} `json:"authorization"`
				}
				json.Unmarshal(body, &claim)
				if !strings.EqualFold(claim.Authorization.Vault, indexertest.VectorVault.Hex()) && chainID == indexertest.VectorChainID {
					want = ingest.CodeUnknownVault
				}
				e.expect(ingest.PathAuthorizations, n.AuthorizationRequest, want)
				return
			}
			if n.AuthorizationRequest != nil {
				e.expect(ingest.PathAuthorizations, n.AuthorizationRequest, ingest.CodeAccepted)
			} else if chainID == indexertest.VectorChainID {
				e.expect(ingest.PathAuthorizations, v.Authorizations[0].Request, ingest.CodeAccepted)
			}
			var req report.ReportRequest
			json.Unmarshal(n.ReportRequest, &req)
			e.setNow(int64(mustUint(t, req.Report.IssuedAt)))
			e.expect(ingest.PathReports, n.ReportRequest, n.ExpectedError)
		})
	}
	t.Run("wrong-chain-at-base", func(t *testing.T) {
		e := newEnv(t, indexertest.VectorChainID)
		for _, n := range v.Negative {
			if strings.HasSuffix(n.Name, "wrong-chain") {
				path, body := ingest.PathReports, n.ReportRequest
				if body == nil {
					path, body = ingest.PathAuthorizations, n.AuthorizationRequest
				}
				e.expect(path, body, ingest.CodeUnsupportedChain)
			}
		}
	})
}

func TestAuthorizationRejections(t *testing.T) {
	e := newEnv(t, indexertest.VectorChainID)
	rep := reporter(t)

	t.Run("signed by the reporter", func(t *testing.T) {
		a := report.Authorization{Vault: indexertest.VectorVault, GrantID: big.NewInt(1),
			Operator: indexertest.DevAddress(t, 1), Reporter: rep, Nonce: 1, ExpiresAt: expiresAt}
		d, _ := a.Digest(indexertest.VectorChainID)
		sig := signDigest(t, d, 2)
		req := a.Message()
		body := mustJSON(t, report.AuthorizationRequest{SchemaVersion: "1", ChainID: indexertest.VectorChainID, Authorization: req, Signature: sig})
		e.expect(ingest.PathAuthorizations, body, report.CodeSignerMismatch)
	})
	t.Run("foreign grant", func(t *testing.T) {
		e.grants.Set(indexertest.VectorVault, 7, vault.Grant{Operator: indexertest.DevAddress(t, 3)})
		e.expect(ingest.PathAuthorizations, e.authorizeGrant(7, 1, rep, expiresAt), ingest.CodeOperatorMismatch)
	})
	t.Run("grant that does not exist", func(t *testing.T) {
		e.expect(ingest.PathAuthorizations, e.authorizeGrant(8, 1, rep, expiresAt), ingest.CodeOperatorMismatch)
	})
	t.Run("expired", func(t *testing.T) {
		e.expect(ingest.PathAuthorizations, e.authorize(1, rep, issuedAt0), report.CodeAuthorizationExpired)
	})
	t.Run("unknown vault", func(t *testing.T) {
		a := report.Authorization{Vault: common.HexToAddress("0x0000000000000000000000000000000000000bad"),
			GrantID: big.NewInt(1), Operator: indexertest.DevAddress(t, 1), Reporter: rep, Nonce: 1, ExpiresAt: expiresAt}
		req, _ := report.SignAuthorization(indexertest.VectorChainID, a, indexertest.DevKey(t, 1))
		e.expect(ingest.PathAuthorizations, mustJSON(t, req), ingest.CodeUnknownVault)
	})
	t.Run("rpc unavailable", func(t *testing.T) {
		e.grants.SetErr(errors.New("https://rpc.example/v2/secret-key-value: timeout"))
		defer e.grants.SetErr(nil)
		r := e.expect(ingest.PathAuthorizations, e.authorize(1, rep, expiresAt), ingest.CodeUnavailable)
		if r.http != http.StatusServiceUnavailable || r.Status != "retry" || r.RetryAfter < 1 {
			t.Fatalf("%+v", r)
		}
		if strings.Contains(e.logs.String(), "secret-key-value") {
			t.Fatal("RPC error text reached the log")
		}
	})
	t.Run("oversize", func(t *testing.T) {
		// An authorization body over 16 KiB is rejected before decoding with a schema-valid payload-too-large, with and
		// without a Content-Length.
		e := newEnv(t, indexertest.VectorChainID)
		big := append([]byte(`{"pad":"`), bytes.Repeat([]byte("a"), report.MaxRequestBytes)...)
		big = append(big, `"}`...)
		r := e.expect(ingest.PathAuthorizations, big, report.CodePayloadTooLarge)
		if r.http != http.StatusRequestEntityTooLarge || r.Status != "rejected" {
			t.Fatalf("%+v", r)
		}
		r = e.do(ingest.PathAuthorizations, big, func(r *http.Request) { r.ContentLength = -1 })
		if r.Code != report.CodePayloadTooLarge || r.http != http.StatusRequestEntityTooLarge {
			t.Fatalf("chunked oversize body: %+v", r)
		}
	})
	t.Run("superseded nonce", func(t *testing.T) {
		e.expect(ingest.PathAuthorizations, e.authorize(5, rep, expiresAt), ingest.CodeAccepted)
		e.expect(ingest.PathAuthorizations, e.authorize(5, rep, expiresAt), ingest.CodeDuplicate)
		// The same nonce with another message, and any lower nonce, are stale.
		e.expect(ingest.PathAuthorizations, e.authorize(5, rep, expiresAt-1), ingest.CodeStaleNonce)
		e.expect(ingest.PathAuthorizations, e.authorize(4, rep, expiresAt), ingest.CodeStaleNonce)
		// Also after a restart: the highest nonce is durable.
		e.restart()
		e.expect(ingest.PathAuthorizations, e.authorize(3, rep, expiresAt), ingest.CodeStaleNonce)
		e.expect(ingest.PathAuthorizations, e.authorize(5, rep, expiresAt), ingest.CodeDuplicate)
	})
	t.Run("zero-address revocation ignores expiresAt", func(t *testing.T) {
		r := e.expect(ingest.PathAuthorizations, e.authorize(6, common.Address{}, 0), ingest.CodeAccepted)
		if r.http != http.StatusOK {
			t.Fatalf("%+v", r)
		}
		e.expect(ingest.PathAuthorizations, e.authorize(6, common.Address{}, 0), ingest.CodeDuplicate)
	})
}

func signDigest(t *testing.T, d common.Hash, key int) string {
	t.Helper()
	sig, err := cryptoSign(d, key, t)
	if err != nil {
		t.Fatal(err)
	}
	return sig
}

func TestReportRejections(t *testing.T) {
	payload := decisionPayload(t)
	setup := func(t *testing.T) *env {
		e := newEnv(t, indexertest.VectorChainID)
		e.expect(ingest.PathAuthorizations, e.authorize(1, reporter(t), expiresAt), ingest.CodeAccepted)
		return e
	}

	t.Run("no authorization stored", func(t *testing.T) {
		e := newEnv(t, indexertest.VectorChainID)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindDecision, payload), report.CodeReporterNotAuthorized)
	})
	t.Run("wrong signer", func(t *testing.T) {
		e := setup(t)
		// Signed by anvil 3 but claiming reporter anvil 2.
		r := report.Report{Vault: indexertest.VectorVault, GrantID: big.NewInt(1), Operator: indexertest.DevAddress(t, 1),
			Reporter: reporter(t), Sequence: 1, IssuedAt: issuedAt0, Kind: report.KindDecision, PayloadHash: report.PayloadHash(payload)}
		d, _ := r.Digest(indexertest.VectorChainID)
		body := mustJSON(t, report.ReportRequest{SchemaVersion: "1", ChainID: indexertest.VectorChainID, Report: r.Message(),
			Signature: signDigest(t, d, 3), PayloadBase64: b64(payload)})
		e.expect(ingest.PathReports, body, report.CodeSignerMismatch)
	})
	t.Run("reporter not named by the authorization", func(t *testing.T) {
		e := setup(t)
		e.expect(ingest.PathReports, e.signReport(3, 1, issuedAt0, report.KindDecision, payload), report.CodeReporterNotAuthorized)
	})
	t.Run("foreign grant", func(t *testing.T) {
		e := setup(t)
		// The operator on-chain changed hands: getGrant names someone else.
		e.grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: indexertest.DevAddress(t, 3)})
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindDecision, payload), ingest.CodeOperatorMismatch)
	})
	t.Run("grant without an authorization for it", func(t *testing.T) {
		e := setup(t)
		e.grants.Set(indexertest.VectorVault, 2, vault.Grant{Operator: indexertest.DevAddress(t, 1)})
		e.expect(ingest.PathReports, e.signReportGrant(2, 2, 1, issuedAt0, report.KindDecision, payload), report.CodeReporterNotAuthorized)
	})
	t.Run("revoked before issuedAt", func(t *testing.T) {
		e := setup(t)
		revokedAt := uint64(issuedAt0 + 100)
		if err := e.st.CommitChain(store.ChainBatch{From: 2, To: 3, ToHash: indexertest.BlockHash(3), Logs: []store.RawLog{
			indexertest.GrantCreated(t, indexertest.VectorVault, 1, indexertest.DevAddress(t, 1), common.Address{1}, common.Address{2},
				indexertest.At{Block: 2, Time: issuedAt0 - 1000}),
			indexertest.GrantRevoked(indexertest.VectorVault, 1, indexertest.At{Block: 3, Time: revokedAt}),
		}}, true); err != nil {
			t.Fatal(err)
		}
		e.grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: indexertest.DevAddress(t, 1), Revoked: true})
		e.setNow(int64(revokedAt) + 60)
		// Revocation is judged at receipt (Codex I2): a report signed before the revocation but received after it is
		// refused too, since the signed issuedAt is only the reporter's assertion.
		e.expect(ingest.PathReports, e.signReport(2, 1, revokedAt-1, report.KindDecision, payload), ingest.CodeGrantRevoked)
		e.expect(ingest.PathReports, e.signReport(2, 2, revokedAt, report.KindDecision, payload), ingest.CodeGrantRevoked)
		e.expect(ingest.PathReports, e.signReport(2, 3, revokedAt+30, report.KindDecision, payload), ingest.CodeGrantRevoked)
	})
	t.Run("revoked on-chain but not yet confirmed", func(t *testing.T) {
		e := setup(t)
		e.grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: indexertest.DevAddress(t, 1), Revoked: true})
		// Revoked on-chain is enough at receipt; there is no need to wait for the follower's revocation time.
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindDecision, payload), ingest.CodeGrantRevoked)
	})
	t.Run("stale and future issuedAt", func(t *testing.T) {
		e := setup(t)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0-301, report.KindDecision, payload), ingest.CodeClockSkew)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0+301, report.KindDecision, payload), ingest.CodeClockSkew)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0+300, report.KindDecision, payload), ingest.CodeAccepted)
		e.expect(ingest.PathReports, e.signReport(2, 2, issuedAt0-300, report.KindDecision, payload), ingest.CodeSequenceNotIncreasing)
	})
	t.Run("replayed or lower sequence", func(t *testing.T) {
		e := setup(t)
		e.expect(ingest.PathReports, e.signReport(2, 5, issuedAt0, report.KindDecision, payload), ingest.CodeAccepted)
		// The same sequence with a different payload is not a duplicate.
		hold := []byte(indexertest.LoadVectors(t).Reports[2].Payload)
		e.expect(ingest.PathReports, e.signReport(2, 5, issuedAt0, report.KindHold, hold), ingest.CodeSequenceNotIncreasing)
		e.expect(ingest.PathReports, e.signReport(2, 4, issuedAt0+1, report.KindDecision, payload), ingest.CodeSequenceNotIncreasing)
		// issuedAt before the last stored report's issuedAt.
		e.expect(ingest.PathReports, e.signReport(2, 6, issuedAt0-1, report.KindDecision, payload), ingest.CodeSequenceNotIncreasing)
		e.restart()
		e.expect(ingest.PathReports, e.signReport(2, 5, issuedAt0+2, report.KindDecision, payload), ingest.CodeSequenceNotIncreasing)
		e.expect(ingest.PathReports, e.signReport(2, 7, issuedAt0, report.KindDecision, payload), ingest.CodeAccepted)
	})
	t.Run("altered payload", func(t *testing.T) {
		e := setup(t)
		var req report.ReportRequest
		json.Unmarshal(e.signReport(2, 1, issuedAt0, report.KindDecision, payload), &req)
		altered := bytes.Replace(payload, []byte("0.82"), []byte("0.92"), 1)
		req.PayloadBase64 = b64(altered)
		e.expect(ingest.PathReports, mustJSON(t, req), report.CodePayloadHashMismatch)
	})
	t.Run("schema violation", func(t *testing.T) {
		e := setup(t)
		// Valid JSON and correctly signed, but a hold payload for kind decision, and a payload with an unknown field.
		hold := []byte(indexertest.LoadVectors(t).Reports[2].Payload)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindDecision, hold), report.CodePayloadInvalid)
		extra := bytes.Replace(payload, []byte(`{"schemaVersion"`), []byte(`{"rpcUrl":"https","schemaVersion"`), 1)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindDecision, extra), report.CodePayloadInvalid)
		ctx := []byte(`{"schemaVersion":"1","decisionSequence":"1"}`)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindExecutionContext, ctx), report.CodePayloadInvalid)
	})
	t.Run("oversize", func(t *testing.T) {
		e := setup(t)
		big := append([]byte(`{"pad":"`), bytes.Repeat([]byte("a"), report.MaxRequestBytes)...)
		big = append(big, `"}`...)
		r := e.expect(ingest.PathReports, big, report.CodePayloadTooLarge)
		if r.http != http.StatusRequestEntityTooLarge {
			t.Fatalf("%+v", r)
		}
		// Without a Content-Length (chunked), the body read stops one byte past the limit.
		r = e.do(ingest.PathReports, big, func(r *http.Request) { r.ContentLength = -1 })
		if r.Code != report.CodePayloadTooLarge {
			t.Fatalf("chunked oversize body: %+v", r)
		}
		// A payload over 8192 bytes inside a request that fits the body limit.
		var req report.ReportRequest
		json.Unmarshal(e.signReport(2, 1, issuedAt0, report.KindDecision, payload), &req)
		req.PayloadBase64 = b64(bytes.Repeat([]byte(" "), report.MaxPayloadBytes+1))
		e.expect(ingest.PathReports, mustJSON(t, req), report.CodePayloadTooLarge)
	})
	t.Run("superseded nonce", func(t *testing.T) {
		e := setup(t)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindDecision, payload), ingest.CodeAccepted)
		// Rotate to anvil 3 with nonce 2. The old reporter's reports stop at once.
		e.expect(ingest.PathAuthorizations, e.authorize(2, indexertest.DevAddress(t, 3), expiresAt), ingest.CodeAccepted)
		e.expect(ingest.PathReports, e.signReport(2, 2, issuedAt0+1, report.KindDecision, payload), report.CodeReporterNotAuthorized)
		// The superseded authorization is stored history: an exact resubmission is a duplicate (Codex I5), never a
		// write. Another nonce-1 authorization is stale.
		e.expect(ingest.PathAuthorizations, e.authorize(1, reporter(t), expiresAt), ingest.CodeDuplicate)
		e.expect(ingest.PathAuthorizations, e.authorize(1, indexertest.DevAddress(t, 3), expiresAt), ingest.CodeStaleNonce)
		// The new authorization is a new epoch (Codex I7): the new reporter's sequence starts again and increases.
		e.expect(ingest.PathReports, e.signReport(3, 1, issuedAt0+1, report.KindDecision, payload), ingest.CodeAccepted)
		e.expect(ingest.PathReports, e.signReport(3, 1, issuedAt0+2, report.KindDecision, payload), ingest.CodeSequenceNotIncreasing)
		e.expect(ingest.PathReports, e.signReport(3, 2, issuedAt0+1, report.KindDecision, payload), ingest.CodeAccepted)
		recs, _ := e.st.Reports(indexertest.VectorVault, "1", store.Page{Limit: 10})
		if len(recs) != 3 || recs[1].Authorization.Authorization.Nonce != "2" || recs[0].Authorization.Authorization.Nonce != "1" {
			t.Fatalf("reports do not carry the authorization that covered them: %+v", recs)
		}
	})
	t.Run("zero-address revocation", func(t *testing.T) {
		e := setup(t)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindDecision, payload), ingest.CodeAccepted)
		e.expect(ingest.PathAuthorizations, e.authorize(2, common.Address{}, 0), ingest.CodeAccepted)
		e.expect(ingest.PathReports, e.signReport(2, 2, issuedAt0+1, report.KindDecision, payload), report.CodeReporterNotAuthorized)
		e.restart()
		e.expect(ingest.PathReports, e.signReport(2, 3, issuedAt0+2, report.KindDecision, payload), report.CodeReporterNotAuthorized)
		// Reports stored before the revocation stay as history.
		if _, total := e.st.Reports(indexertest.VectorVault, "1", store.Page{Limit: 10}); total != 1 {
			t.Fatalf("history has %d reports, want 1", total)
		}
	})
	t.Run("expired authorization", func(t *testing.T) {
		e := newEnv(t, indexertest.VectorChainID)
		e.expect(ingest.PathAuthorizations, e.authorize(1, reporter(t), issuedAt0+10), ingest.CodeAccepted)
		e.setNow(issuedAt0 + 11)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0+11, report.KindDecision, payload), report.CodeAuthorizationExpired)
		// Expiry is judged at receipt (Codex I2): a report backdated to the authorization's last second is refused.
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0+10, report.KindDecision, payload), report.CodeAuthorizationExpired)
		e.setNow(issuedAt0 + 9)
		e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0+9, report.KindDecision, payload), ingest.CodeAccepted)
	})
	t.Run("malformed", func(t *testing.T) {
		e := setup(t)
		good := e.signReport(2, 1, issuedAt0, report.KindDecision, payload)
		e.expect(ingest.PathReports, []byte(`{`), report.CodeMalformed)
		e.expect(ingest.PathReports, bytes.Replace(good, []byte(`"signature"`), []byte(`"Signature"`), 1), report.CodeMalformed)
		e.expect(ingest.PathReports, append(append([]byte{}, good...), good...), report.CodeMalformed)
		r := e.do(ingest.PathReports, good, func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") })
		if r.Code != report.CodeMalformed {
			t.Fatalf("text/plain body: %+v", r)
		}
	})
	t.Run("unsupported chain", func(t *testing.T) {
		e := setup(t)
		var req report.ReportRequest
		json.Unmarshal(e.signReport(2, 1, issuedAt0, report.KindDecision, payload), &req)
		req.ChainID = 1
		e.expect(ingest.PathReports, mustJSON(t, req), ingest.CodeUnsupportedChain)
	})
	t.Run("rpc unavailable", func(t *testing.T) {
		e := setup(t)
		body := e.signReport(2, 1, issuedAt0, report.KindDecision, payload)
		e.grants.SetErr(errors.New("dial failed"))
		e.expect(ingest.PathReports, body, ingest.CodeUnavailable)
		e.grants.SetErr(nil)
		e.expect(ingest.PathReports, body, ingest.CodeAccepted)
		// A duplicate is answered without the chain, so retries after a lost response succeed during an outage.
		e.grants.SetErr(errors.New("dial failed"))
		e.expect(ingest.PathReports, body, ingest.CodeDuplicate)
	})
}

func TestRateLimitPerReporter(t *testing.T) {
	e := newEnv(t, indexertest.VectorChainID)
	e.cfg.ReporterPerMinute, e.cfg.ReporterBurst = 60, 2
	e.restart()
	e.expect(ingest.PathAuthorizations, e.authorize(1, reporter(t), expiresAt), ingest.CodeAccepted)
	payload := decisionPayload(t)
	e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindDecision, payload), ingest.CodeAccepted)
	e.expect(ingest.PathReports, e.signReport(2, 2, issuedAt0, report.KindDecision, payload), ingest.CodeAccepted)
	r := e.expect(ingest.PathReports, e.signReport(2, 3, issuedAt0, report.KindDecision, payload), ingest.CodeRateLimited)
	if r.http != http.StatusTooManyRequests || r.Status != "retry" || r.RetryAfter != 1 {
		t.Fatalf("%+v", r)
	}
	// Another reporter is not affected.
	e.expect(ingest.PathReports, e.signReport(3, 3, issuedAt0, report.KindDecision, payload), report.CodeReporterNotAuthorized)
	e.setNow(issuedAt0 + 1)
	e.expect(ingest.PathReports, e.signReport(2, 3, issuedAt0, report.KindDecision, payload), ingest.CodeAccepted)
}

func TestGlobalRateLimit(t *testing.T) {
	e := newEnv(t, indexertest.VectorChainID)
	e.cfg.GlobalPerMinute, e.cfg.GlobalBurst = 1, 1
	e.restart()
	e.expect(ingest.PathReports, []byte(`{}`), report.CodeMalformed)
	e.expect(ingest.PathReports, []byte(`{}`), ingest.CodeRateLimited)
}

func TestOnlyPostOnIngestPaths(t *testing.T) {
	e := newEnv(t, indexertest.VectorChainID)
	for _, m := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, httptest.NewRequest(m, ingest.PathReports, nil))
		if rec.Code != http.StatusMethodNotAllowed {
			t.Errorf("%s: HTTP %d", m, rec.Code)
		}
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/ingest/other", nil))
	if rec.Code != http.StatusNotFound {
		t.Errorf("unknown path: HTTP %d", rec.Code)
	}
}

func TestConcurrentSubmissionsKeepSequencesUnique(t *testing.T) {
	e := newEnv(t, indexertest.VectorChainID)
	e.expect(ingest.PathAuthorizations, e.authorize(1, reporter(t), expiresAt), ingest.CodeAccepted)
	payload := decisionPayload(t)
	hold := []byte(indexertest.LoadVectors(t).Reports[2].Payload)
	bodies := [][]byte{
		e.signReport(2, 1, issuedAt0, report.KindDecision, payload),
		e.signReport(2, 1, issuedAt0, report.KindHold, hold),
	}
	var wg sync.WaitGroup
	codes := make([]string, 8)
	for i := range codes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			codes[i] = e.do(ingest.PathReports, bodies[i%2]).Code
		}(i)
	}
	wg.Wait()
	if _, total := e.st.Reports(indexertest.VectorVault, "1", store.Page{Limit: 10}); total != 1 {
		t.Fatalf("stored %d reports for one sequence (codes %v)", total, codes)
	}
}
