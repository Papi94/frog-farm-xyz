package ingest_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Anvil accounts in the BYO tests.
const (
	byoOperator = 1 // operator of grant 1 on the vector vault
	byoReporter = 2 // the reporter it authorizes
	byoStranger = 3 // holds no grant anywhere
	byoHouse    = 4 // a house operator, operator of grant 2 on the vector vault
	byoOwner    = 5 // owner of ownedVault and operator of its grant 1
)

var (
	ownedVault = common.HexToAddress("0x0000000000000000000000000000000000000b0b")
	// nobody is a reporter address no test signs with.
	nobody = common.HexToAddress("0x000000000000000000000000000000000000b0d1")
)

// moreAnvilKeys extends indexertest's anvil accounts 1 to 3 with 4 and 5.
var moreAnvilKeys = map[int]string{
	4: "47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
	5: "8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
}

func devKey(t testing.TB, i int) *ecdsa.PrivateKey {
	t.Helper()
	hexKey, ok := moreAnvilKeys[i]
	if !ok {
		return indexertest.DevKey(t, i)
	}
	k, err := crypto.HexToECDSA(hexKey)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func devAddress(t testing.TB, i int) common.Address {
	t.Helper()
	return crypto.PubkeyToAddress(devKey(t, i).PublicKey)
}

// countingGrants counts on-chain getGrant calls, the BYO listener's only RPC.
type countingGrants struct {
	*indexertest.FakeGrants
	calls atomic.Int64
}

func (c *countingGrants) GetGrant(ctx context.Context, v common.Address, id *big.Int) (vault.Grant, error) {
	c.calls.Add(1)
	return c.FakeGrants.GetGrant(ctx, v, id)
}

type byoEnv struct {
	t      *testing.T
	st     *store.Store
	grants *countingGrants
	h      *ingest.BYO
	cfg    ingest.BYOConfig
	mu     sync.Mutex
	now    time.Time
}

func defaultBYOConfig() ingest.BYOConfig {
	return ingest.BYOConfig{
		ChainID: indexertest.VectorChainID, SignerPerMinute: 600, SignerBurst: 100, MaxSigners: 100_000,
		GlobalPerMinute: 6000, GlobalBurst: 1000, ProposalPerMinute: 6000, ProposalBurst: 1000,
	}
}

func newBYOEnv(t *testing.T, cfg ingest.BYOConfig) *byoEnv {
	t.Helper()
	e := &byoEnv{t: t, grants: &countingGrants{FakeGrants: indexertest.NewFakeGrants()}, now: time.Unix(issuedAt0, 0)}
	cfg.HouseOperators = []common.Address{devAddress(t, byoHouse)}
	cfg.Now = e.clock
	e.cfg = cfg
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: cfg.ChainID, Factory: indexertest.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	e.st = st
	tokenIn := common.HexToAddress("0x600d000000000000000000000000000000000001")
	tokenOut := common.HexToAddress("0x9a65000000000000000000000000000000000002")
	at := func(i uint) indexertest.At { return indexertest.At{Block: 1, Time: issuedAt0 - 100, Index: i} }
	op, house, owner := devAddress(t, byoOperator), devAddress(t, byoHouse), devAddress(t, byoOwner)
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 1, ToHash: indexertest.BlockHash(1), Logs: []store.RawLog{
		indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, indexertest.VectorVault, at(0)),
		indexertest.VaultCreated(indexertest.Factory, owner, ownedVault, at(1)),
		indexertest.GrantCreated(t, indexertest.VectorVault, 1, op, tokenIn, tokenOut, at(2)),
		indexertest.GrantCreated(t, indexertest.VectorVault, 2, house, tokenIn, tokenOut, at(3)),
		indexertest.GrantCreated(t, ownedVault, 1, owner, tokenIn, tokenOut, at(4)),
	}}, true); err != nil {
		t.Fatal(err)
	}
	e.grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: op})
	e.grants.Set(indexertest.VectorVault, 2, vault.Grant{Operator: house})
	e.grants.Set(ownedVault, 1, vault.Grant{Operator: owner})
	h, err := ingest.NewBYO(cfg, st, e.grants, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	e.h = h
	return e
}

func (e *byoEnv) clock() time.Time {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.now
}

func (e *byoEnv) advance(d time.Duration) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.now = e.now.Add(d)
}

// byoSchema maps a BYO path to the response schema of the house path it mirrors.
func byoSchema(t *testing.T, path string) *jsonschema.Schema {
	switch path {
	case ingest.PathBYOAuthorizations:
		return schemaFor(t, ingest.PathAuthorizations)
	case ingest.PathBYOReports:
		return schemaFor(t, ingest.PathReports)
	case ingest.PathBYOProposals:
		return proposalResponseSchema(t)
	}
	t.Fatalf("no schema for %s", path)
	return nil
}

func (e *byoEnv) send(req *http.Request) response {
	e.t.Helper()
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	raw := rec.Body.Bytes()
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		e.t.Fatalf("response is not JSON: %s", raw)
	}
	if err := byoSchema(e.t, req.URL.Path).Validate(inst); err != nil {
		e.t.Fatalf("response %s does not match its schema: %v", raw, err)
	}
	var r response
	json.Unmarshal(raw, &r)
	r.http = rec.Code
	return r
}

func (e *byoEnv) post(path string, body []byte) response {
	e.t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return e.send(req)
}

// expect posts body and checks the code and HTTP status.
func (e *byoEnv) expect(path string, body []byte, wantCode string, wantHTTP int) {
	e.t.Helper()
	r := e.post(path, body)
	if r.Code != wantCode || r.http != wantHTTP {
		e.t.Fatalf("POST %s: code %q HTTP %d, want %q HTTP %d", path, r.Code, r.http, wantCode, wantHTTP)
	}
}

func (e *byoEnv) rpcCalls() int64 { return e.grants.calls.Load() }

// authorization signs an authorization with key signer for (v, grant), naming operator and reporter.
func (e *byoEnv) authorization(signer int, v common.Address, grant int64, operator, reporter common.Address, nonce uint64) []byte {
	e.t.Helper()
	a := report.Authorization{
		Vault: v, GrantID: big.NewInt(grant), Operator: operator, Reporter: reporter,
		Nonce: nonce, ExpiresAt: issuedAt0 + 86400,
	}
	req, err := report.SignAuthorization(e.cfg.ChainID, a, devKey(e.t, signer))
	if err != nil {
		e.t.Fatal(err)
	}
	return mustJSON(e.t, req)
}

// ownAuthorization is the operator authorizing reporter for its own grant 1 on the vector vault.
func (e *byoEnv) ownAuthorization(nonce uint64) []byte {
	op := devAddress(e.t, byoOperator)
	return e.authorization(byoOperator, indexertest.VectorVault, 1, op, devAddress(e.t, byoReporter), nonce)
}

// report signs a report with key reporterIndex for (v, grant, operator) at the current clock.
func (e *byoEnv) report(reporterIndex int, v common.Address, grant int64, operator common.Address, seq uint64, kind string, payload []byte) []byte {
	e.t.Helper()
	r := report.Report{
		Vault: v, GrantID: big.NewInt(grant), Operator: operator,
		Reporter: devAddress(e.t, reporterIndex), Sequence: seq, IssuedAt: uint64(e.clock().Unix()), Kind: kind,
	}
	req, err := report.SignReport(e.cfg.ChainID, r, payload, devKey(e.t, reporterIndex))
	if err != nil {
		e.t.Fatal(err)
	}
	return mustJSON(e.t, req)
}

// ownReport is the authorized reporter reporting on grant 1 of the vector vault.
func (e *byoEnv) ownReport(seq uint64, kind string, payload []byte) []byte {
	return e.report(byoReporter, indexertest.VectorVault, 1, devAddress(e.t, byoOperator), seq, kind, payload)
}

func example(t *testing.T, rel string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(indexertest.SchemasDir, "examples", "reports", rel))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// TestBYOStrangerForbiddenWithoutRPC: every request from a key that holds no grant, or that impersonates a real
// operator's reporter, is refused with 403 (404 for an unindexed vault) before any RPC call.
func TestBYOStrangerForbiddenWithoutRPC(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	stranger := devAddress(t, byoStranger)
	operator := devAddress(t, byoOperator)
	owner := devAddress(t, byoOwner)
	hold := example(t, "hold.v2/valid/byo-external-custom-code.json")
	cases := []struct {
		name, path string
		body       []byte
		code       string
		http       int
	}{
		{"authorizes itself on a grant it does not hold", ingest.PathBYOAuthorizations,
			e.authorization(byoStranger, indexertest.VectorVault, 1, stranger, nobody, 1), ingest.CodeOperatorMismatch, 403},
		{"authorizes itself on a grant that does not exist", ingest.PathBYOAuthorizations,
			e.authorization(byoStranger, indexertest.VectorVault, 99, stranger, nobody, 1), ingest.CodeOperatorMismatch, 403},
		{"signs as the real operator", ingest.PathBYOAuthorizations,
			swapAddress(e.authorization(byoStranger, indexertest.VectorVault, 1, stranger, nobody, 1), stranger, operator),
			report.CodeSignerMismatch, 403},
		{"reports for an operator that does not hold the grant", ingest.PathBYOReports,
			e.report(byoStranger, indexertest.VectorVault, 1, owner, 1, report.KindHold, hold), ingest.CodeOperatorMismatch, 403},
		{"reports as an unauthorized reporter of a real grant", ingest.PathBYOReports,
			e.report(byoStranger, indexertest.VectorVault, 1, operator, 1, report.KindHold, hold), report.CodeReporterNotAuthorized, 403},
		{"authorizes itself on an unindexed vault", ingest.PathBYOAuthorizations,
			e.authorization(byoStranger, common.HexToAddress("0x00000000000000000000000000000000000dead1"), 1, stranger, nobody, 1),
			ingest.CodeUnknownVault, 404},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := e.rpcCalls()
			e.expect(tc.path, tc.body, tc.code, tc.http)
			if got := e.rpcCalls() - before; got != 0 {
				t.Fatalf("%d RPC calls, want 0", got)
			}
		})
	}
	// After the real operator authorizes its reporter, a stranger still cannot report on that grant.
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	before := e.rpcCalls()
	e.expect(ingest.PathBYOReports, e.report(byoStranger, indexertest.VectorVault, 1, operator, 1, report.KindHold, hold),
		report.CodeReporterNotAuthorized, 403)
	if got := e.rpcCalls() - before; got != 0 {
		t.Fatalf("stranger report after authorization: %d RPC calls, want 0", got)
	}
	if got := e.rpcCalls(); got != 1 {
		t.Fatalf("%d RPC calls in total, want 1 (the operator's own authorization)", got)
	}
}

func TestBYOAcceptsExternalV2(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeDuplicate, 200)

	hold := e.ownReport(1, report.KindHold, example(t, "hold.v2/valid/byo-external-custom-code.json"))
	e.expect(ingest.PathBYOReports, hold, ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOReports, hold, ingest.CodeDuplicate, 200)
	e.advance(time.Second)
	e.expect(ingest.PathBYOReports, e.ownReport(2, report.KindHold, example(t, "hold.v2/valid/byo-practice-no-fields.json")),
		ingest.CodeAccepted, 200)
	e.advance(time.Second)
	e.expect(ingest.PathBYOReports, e.ownReport(3, report.KindDecision, example(t, "decision.v2/valid/byo-external-buy.json")),
		ingest.CodeAccepted, 200)
	e.advance(time.Second)
	e.expect(ingest.PathBYOReports, e.ownReport(4, report.KindExecutionContext, example(t, "execution-context.v2/valid/byo-minimal.json")),
		ingest.CodeAccepted, 200)
	e.advance(time.Second)
	e.expect(ingest.PathBYOReports, e.ownReport(4, report.KindHold, example(t, "hold.v2/valid/byo-external-custom-code.json")),
		ingest.CodeSequenceNotIncreasing, 409)

	got, total := e.st.Reports(indexertest.VectorVault, "1", store.Page{Limit: 10})
	if total != 4 || len(got) != 4 {
		t.Fatalf("stored %d reports, want 4", total)
	}
	// The house ingest's reads see BYO reports like any other: the grant serves the BYO authorization.
	g, ok := e.st.Grant(indexertest.VectorVault, "1")
	if !ok || g.CurrentAuthorization == nil {
		t.Fatal("the grant does not serve the BYO authorization")
	}
}

func TestBYORefusesHouseOperators(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	house := devAddress(t, byoHouse)
	operator := devAddress(t, byoOperator)
	hold := example(t, "hold.v2/valid/byo-external-custom-code.json")
	cases := []struct {
		name, path string
		body       []byte
	}{
		{"house operator authorizes its own grant", ingest.PathBYOAuthorizations,
			e.authorization(byoHouse, indexertest.VectorVault, 2, house, devAddress(t, byoReporter), 1)},
		{"house operator revokes its reporter", ingest.PathBYOAuthorizations,
			e.authorization(byoHouse, indexertest.VectorVault, 2, house, common.Address{}, 2)},
		{"BYO operator authorizes a house key as reporter", ingest.PathBYOAuthorizations,
			e.authorization(byoOperator, indexertest.VectorVault, 1, operator, house, 1)},
		{"house key reports on a BYO grant", ingest.PathBYOReports,
			e.report(byoHouse, indexertest.VectorVault, 1, operator, 1, report.KindHold, hold)},
		{"reporter names the house operator", ingest.PathBYOReports,
			e.report(byoReporter, indexertest.VectorVault, 2, house, 1, report.KindHold, hold)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e.expect(tc.path, tc.body, ingest.CodeOperatorMismatch, 403)
		})
	}
	if got := e.rpcCalls(); got != 0 {
		t.Fatalf("house requests cost %d RPC calls, want 0", got)
	}
}

func TestBYORefusesOwnerAsOperator(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	owner := devAddress(t, byoOwner)
	e.expect(ingest.PathBYOAuthorizations,
		e.authorization(byoOwner, ownedVault, 1, owner, devAddress(t, byoReporter), 1), ingest.CodeOperatorMismatch, 403)
	e.expect(ingest.PathBYOReports,
		e.report(byoReporter, ownedVault, 1, owner, 1, report.KindHold, example(t, "hold.v2/valid/byo-external-custom-code.json")),
		ingest.CodeOperatorMismatch, 403)
	if got := e.rpcCalls(); got != 0 {
		t.Fatalf("%d RPC calls, want 0", got)
	}
}

func TestBYORefusesRevokedAndExpiredGrants(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	calls := e.rpcCalls()

	// The follower confirms the revocation: no RPC for either route.
	revoked := indexertest.At{Block: 2, Time: issuedAt0}
	if err := e.st.CommitChain(store.ChainBatch{From: 2, To: 2, ToHash: indexertest.BlockHash(2), Logs: []store.RawLog{
		indexertest.GrantRevoked(indexertest.VectorVault, 1, revoked),
	}}, true); err != nil {
		t.Fatal(err)
	}
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(2), ingest.CodeOperatorMismatch, 403)
	e.expect(ingest.PathBYOReports, e.ownReport(1, report.KindHold, example(t, "hold.v2/valid/byo-external-custom-code.json")),
		ingest.CodeGrantRevoked, 403)
	if got := e.rpcCalls(); got != calls {
		t.Fatalf("%d RPC calls for a revoked grant, want 0", got-calls)
	}

	// Revoked on-chain before the follower saw it: the RPC answer refuses the authorization.
	e2 := newBYOEnv(t, defaultBYOConfig())
	e2.grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: devAddress(t, byoOperator), Revoked: true})
	e2.expect(ingest.PathBYOAuthorizations, e2.ownAuthorization(1), ingest.CodeOperatorMismatch, 403)

	// A report on a grant revoked on-chain before the follower saw it: the one getGrant call refuses it, and nothing
	// is stored.
	e4 := newBYOEnv(t, defaultBYOConfig())
	e4.expect(ingest.PathBYOAuthorizations, e4.ownAuthorization(1), ingest.CodeAccepted, 200)
	e4.grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: devAddress(t, byoOperator), Revoked: true})
	calls = e4.rpcCalls()
	e4.expect(ingest.PathBYOReports, e4.ownReport(1, report.KindHold, example(t, "hold.v2/valid/byo-external-custom-code.json")),
		ingest.CodeGrantRevoked, 403)
	if got := e4.rpcCalls() - calls; got != 1 {
		t.Fatalf("%d RPC calls for the report, want exactly 1", got)
	}
	if _, total := e4.st.Reports(indexertest.VectorVault, "1", store.Page{Limit: 10}); total != 0 {
		t.Fatalf("stored %d reports for a grant revoked on-chain", total)
	}

	// Expired: GrantCreated in indexertest expires a day after creation.
	e3 := newBYOEnv(t, defaultBYOConfig())
	e3.expect(ingest.PathBYOAuthorizations, e3.ownAuthorization(1), ingest.CodeAccepted, 200)
	e3.advance(86400 * time.Second)
	e3.expect(ingest.PathBYOReports, e3.ownReport(1, report.KindHold, example(t, "hold.v2/valid/byo-external-custom-code.json")),
		ingest.CodeGrantRevoked, 403)
}

// TestBYOPayloadRules: only provider external payload v2 is accepted, and payload checks run before the RPC call.
func TestBYOPayloadRules(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	calls := e.rpcCalls()
	for _, tc := range []struct {
		name, kind string
		payload    []byte
	}{
		{"hosted hold.v2 (provider rules)", report.KindHold, example(t, "hold.v2/valid/weathervane-in-cash.json")},
		{"hosted decision.v2 (provider rules)", report.KindDecision, example(t, "decision.v2/valid/trench-digger-dip-buy.json")},
		{"hold.v2 openrouter", report.KindHold, example(t, "hold.v2/valid/openrouter-model-veto.json")},
		{"decision.v1", report.KindDecision, decisionPayload(t)},
		{"execution-context.v1", report.KindExecutionContext, example(t, "execution-context.v1/valid/"+firstFile(t, "execution-context.v1/valid"))},
		{"x- code from rules", report.KindDecision, example(t, "decision.v2/invalid/custom-code-from-rules.json")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e.advance(time.Second)
			e.expect(ingest.PathBYOReports, e.ownReport(1, tc.kind, tc.payload), report.CodePayloadInvalid, 400)
		})
	}
	if got := e.rpcCalls(); got != calls {
		t.Fatalf("invalid payloads cost %d RPC calls, want 0", got-calls)
	}
}

// swapAddress replaces from with to in a signed request, in either spelling, so the signature no longer matches.
func swapAddress(body []byte, from, to common.Address) []byte {
	body = bytes.ReplaceAll(body, []byte(from.Hex()), []byte(to.Hex()))
	return bytes.ReplaceAll(body, []byte(strings.ToLower(from.Hex())), []byte(strings.ToLower(to.Hex())))
}

func firstFile(t *testing.T, rel string) string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(indexertest.SchemasDir, "examples", "reports", rel, "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("%s: no fixtures", rel)
	}
	return filepath.Base(files[0])
}

func TestBYOGlobalQuota(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.GlobalPerMinute, cfg.GlobalBurst = 60, 3
	cfg.MaxSigners = ingest.MinBYOSigners(cfg.SignerPerMinute, cfg.SignerBurst, cfg.GlobalPerMinute, cfg.GlobalBurst)
	e := newBYOEnv(t, cfg)
	// The global bucket is taken only after a signature verifies (Codex I1, Gemini I-2): junk never counts.
	for i := 0; i < 20; i++ {
		e.expect(ingest.PathBYOReports, []byte(`{}`), report.CodeMalformed, 400)
	}
	for n := uint64(1); n <= 3; n++ {
		e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(n), ingest.CodeAccepted, 200)
	}
	r := e.post(ingest.PathBYOAuthorizations, e.ownAuthorization(4))
	if r.Code != ingest.CodeRateLimited || r.http != http.StatusTooManyRequests || r.Status != "retry" || r.RetryAfter != 1 {
		t.Fatalf("over the global limit: %+v", r)
	}
	e.advance(time.Second)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(4), ingest.CodeAccepted, 200)
}

func TestBYOSignerQuota(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.SignerPerMinute, cfg.SignerBurst = 1, 2
	e := newBYOEnv(t, cfg)
	stranger := devAddress(t, byoStranger)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	// An exact resubmission is a duplicate before any bucket (Codex I5).
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeDuplicate, 200)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(2), ingest.CodeAccepted, 200)
	r := e.post(ingest.PathBYOAuthorizations, e.ownAuthorization(3))
	if r.Code != ingest.CodeRateLimited || r.http != http.StatusTooManyRequests || r.RetryAfter != 60 {
		t.Fatalf("over the signer limit: %+v", r)
	}
	// A stranger is refused at the follower gate, before the per-signer bucket: it never gets a bucket, so it is
	// never rate-limited there and never takes a slot in the signer table.
	keys := e.h.SignerKeys()
	for i := 0; i < 5; i++ {
		e.expect(ingest.PathBYOAuthorizations, e.authorization(byoStranger, indexertest.VectorVault, 1, stranger, nobody, 1),
			ingest.CodeOperatorMismatch, 403)
	}
	if got := e.h.SignerKeys(); got != keys {
		t.Fatalf("stranger requests changed the signer table from %d to %d keys", keys, got)
	}
	// The reporter is limited separately from the operator that authorized it.
	hold := example(t, "hold.v2/valid/byo-external-custom-code.json")
	e.expect(ingest.PathBYOReports, e.ownReport(1, report.KindHold, hold), ingest.CodeAccepted, 200)
	e.advance(60 * time.Second)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(3), ingest.CodeAccepted, 200)
}

func TestBYOLimitsAndRouting(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	huge := bytes.Repeat([]byte(" "), report.MaxRequestBytes+1)
	e.expect(ingest.PathBYOReports, huge, report.CodePayloadTooLarge, 413)
	// A chunked body without Content-Length is cut off at the limit as well.
	req := httptest.NewRequest(http.MethodPost, ingest.PathBYOReports, io.MultiReader(bytes.NewReader(huge)))
	req.ContentLength = -1
	if r := e.send(req); r.Code != report.CodePayloadTooLarge {
		t.Fatalf("chunked oversized body: %+v", r)
	}
	req = httptest.NewRequest(http.MethodPost, ingest.PathBYOAuthorizations, bytes.NewReader(e.ownAuthorization(1)))
	req.Header.Set("Content-Type", "text/plain")
	if r := e.send(req); r.Code != report.CodeMalformed || r.http != 400 {
		t.Fatalf("text/plain: %+v", r)
	}
	// The chain is checked before the signature.
	other := e.ownAuthorization(1)
	other = bytes.Replace(other, []byte(`"chainId":8453`), []byte(`"chainId":296`), 1)
	e.expect(ingest.PathBYOAuthorizations, other, ingest.CodeUnsupportedChain, 400)
	if got := e.rpcCalls(); got != 0 {
		t.Fatalf("%d RPC calls, want 0", got)
	}

	// Only the BYO routes exist: the house paths are not served on this listener.
	for _, tc := range []struct {
		method, path string
		want         int
	}{
		{http.MethodPost, ingest.PathReports, 404},
		{http.MethodPost, ingest.PathAuthorizations, 404},
		{http.MethodGet, ingest.PathBYOReports, 405},
		{http.MethodGet, ingest.PathBYOProposals, 405},
		{http.MethodGet, "/v1/status", 404},
	} {
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, strings.NewReader(`{}`)))
		if rec.Code != tc.want {
			t.Errorf("%s %s: HTTP %d, want %d", tc.method, tc.path, rec.Code, tc.want)
		}
	}
}

func TestNewBYORejects(t *testing.T) {
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: indexertest.VectorChainID, Factory: indexertest.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	house := []common.Address{devAddress(t, byoHouse)}
	for name, mutate := range map[string]func(*ingest.BYOConfig){
		"no house operators":  func(c *ingest.BYOConfig) { c.HouseOperators = nil },
		"zero house operator": func(c *ingest.BYOConfig) { c.HouseOperators = []common.Address{{}} },
		"zero signer limit":   func(c *ingest.BYOConfig) { c.SignerPerMinute = 0 },
		"small signer table":  func(c *ingest.BYOConfig) { c.MaxSigners = 10 },
		"other chain":         func(c *ingest.BYOConfig) { c.ChainID = 296 },
	} {
		cfg := defaultBYOConfig()
		cfg.HouseOperators = house
		mutate(&cfg)
		if _, err := ingest.NewBYO(cfg, st, indexertest.NewFakeGrants(), nil); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if got := ingest.MinBYOSigners(12, 6, 300, 60); got != 360 {
		t.Errorf("MinBYOSigners(12, 6, 300, 60) = %d, want 360", got)
	}
}

// TestBYOStrangerFloodTakesNoSignerSlots sends far more distinct stranger signers than MaxSigners, at the full global
// rate, both as self-named operators and as reporters impersonating a real grant. None reaches the signer table, and
// the real operator and reporter are admitted throughout.
func TestBYOStrangerFloodTakesNoSignerSlots(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.SignerPerMinute, cfg.SignerBurst, cfg.GlobalPerMinute, cfg.GlobalBurst = 6, 3, 120, 20
	cfg.MaxSigners = ingest.MinBYOSigners(cfg.SignerPerMinute, cfg.SignerBurst, cfg.GlobalPerMinute, cfg.GlobalBurst)
	e := newBYOEnv(t, cfg)
	operator := devAddress(t, byoOperator)
	hold := example(t, "hold.v2/valid/byo-external-custom-code.json")
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)

	strangers := 3 * cfg.MaxSigners
	seq := uint64(0)
	for i := 0; i < strangers; i++ {
		e.advance(500 * time.Millisecond) // one global token per request at 120 a minute
		k, err := crypto.GenerateKey()
		if err != nil {
			t.Fatal(err)
		}
		addr := crypto.PubkeyToAddress(k.PublicKey)
		var body []byte
		var path, want string
		if i%2 == 0 {
			a := report.Authorization{Vault: indexertest.VectorVault, GrantID: big.NewInt(1), Operator: addr, Reporter: nobody,
				Nonce: 1, ExpiresAt: issuedAt0 + 86400}
			req, err := report.SignAuthorization(e.cfg.ChainID, a, k)
			if err != nil {
				t.Fatal(err)
			}
			body, path, want = mustJSON(t, req), ingest.PathBYOAuthorizations, ingest.CodeOperatorMismatch
		} else {
			r := report.Report{Vault: indexertest.VectorVault, GrantID: big.NewInt(1), Operator: operator, Reporter: addr,
				Sequence: 1, IssuedAt: uint64(e.clock().Unix()), Kind: report.KindHold}
			req, err := report.SignReport(e.cfg.ChainID, r, hold, k)
			if err != nil {
				t.Fatal(err)
			}
			body, path, want = mustJSON(t, req), ingest.PathBYOReports, report.CodeReporterNotAuthorized
		}
		e.expect(path, body, want, 403)
		if i%50 == 49 {
			// The real reporter keeps getting in during the flood.
			e.advance(500 * time.Millisecond)
			seq++
			e.expect(ingest.PathBYOReports, e.ownReport(seq, report.KindHold, hold), ingest.CodeAccepted, 200)
		}
	}
	if got := e.h.SignerKeys(); got > 2 {
		t.Fatalf("signer table holds %d keys after %d stranger signers; only the operator and reporter belong there", got, strangers)
	}
	if got := e.rpcCalls(); got != 1+int64(seq) {
		t.Fatalf("%d RPC calls, want %d (the real operator's and reporter's only)", got, 1+seq)
	}
}

// TestBYOLogsOnlyAcceptedAtInfo: refusals and rate limits are Debug lines, so a public client cannot flood an
// Info-level log; accepted requests are logged at Info.
func TestBYOLogsOnlyAcceptedAtInfo(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.GlobalPerMinute, cfg.GlobalBurst = 60, 5
	e := newBYOEnv(t, cfg)
	var logs bytes.Buffer
	h, err := ingest.NewBYO(e.cfg, e.st, e.grants, slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
	if err != nil {
		t.Fatal(err)
	}
	e.h = h
	stranger := devAddress(t, byoStranger)
	for i := 0; i < 20; i++ { // 403s, then 429s from the global bucket
		e.post(ingest.PathBYOAuthorizations, e.authorization(byoStranger, indexertest.VectorVault, 1, stranger, nobody, 1))
		e.post(ingest.PathBYOReports, []byte(`{}`))
	}
	if logs.Len() != 0 {
		t.Fatalf("refusals were logged at Info: %s", logs.String())
	}
	e.advance(time.Minute)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	if got := strings.Count(logs.String(), "byo ingest"); got != 1 || !strings.Contains(logs.String(), "code=accepted") {
		t.Fatalf("accepted request: %d Info lines: %s", got, logs.String())
	}
}
