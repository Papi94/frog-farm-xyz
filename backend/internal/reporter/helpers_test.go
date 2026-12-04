package reporter

import (
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
)

// Anvil development accounts 1 to 3 (anvil's published test mnemonic). Public test values only; never fund them.
var anvilDevAccounts = map[int]string{
	1: "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
	2: "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
	3: "7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
}

func devKey(t *testing.T, i int) *ecdsa.PrivateKey {
	t.Helper()
	k, err := crypto.HexToECDSA(anvilDevAccounts[i])
	if err != nil {
		t.Fatal(err)
	}
	return k
}

var (
	now       = time.Date(2026, 12, 3, 16, 0, 0, 0, time.UTC)
	vaultAddr = common.HexToAddress("0x5FbDB2315678afecb367f032d93F642f64180aa3")
	usdc      = common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
	nvdac     = common.HexToAddress("0xb20000000000000000000078ee7ce2fE4908108C")
	buyPath   = common.FromHex("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913000bb8b20000000000000000000078ee7ce2fe4908108c")
	pairing   = Pairing{BuyGrant: big.NewInt(1), SellGrant: big.NewInt(2), StockToken: nvdac, QuoteToken: usdc}
	txHash    = "0x" + strings.Repeat("ab", 32)
)

const chainID = 8453

func signAuth(t *testing.T, operator *ecdsa.PrivateKey, grant int64, reporter common.Address, nonce, expiresAt uint64) SignedAuthorization {
	t.Helper()
	a := report.Authorization{Vault: vaultAddr, GrantID: big.NewInt(grant), Operator: crypto.PubkeyToAddress(operator.PublicKey),
		Reporter: reporter, Nonce: nonce, ExpiresAt: expiresAt}
	req, err := report.SignAuthorization(chainID, a, operator)
	if err != nil {
		t.Fatal(err)
	}
	return SignedAuthorization{ChainID: chainID, Authorization: a, Request: req}
}

// memAudit is an in-memory Auditor.
type memAudit struct {
	mu   sync.Mutex
	recs []audit.Record
}

func (m *memAudit) Append(r audit.Record) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.recs = append(m.recs, r)
	return nil
}

func (m *memAudit) outcomes() []audit.ReportOutcome {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []audit.ReportOutcome
	for _, r := range m.recs {
		if r.Report != nil {
			out = append(out, *r.Report)
		}
	}
	return out
}

// received is one report the fake indexer verified and stored.
type received struct {
	Verified report.VerifiedReport
	Body     []byte
}

// fakeIndexer applies the indexer's signature-level checks with backend/internal/report: strict decoding, operator
// and reporter signatures, the stored highest-nonce authorization, Covers, the payload schema, and increasing
// sequences. It skips only the on-chain checks.
type fakeIndexer struct {
	t   *testing.T
	srv *httptest.Server

	mu   sync.Mutex
	down bool // answer 503 unavailable
	// failReports answers that many report posts with 503 unavailable, after recording their bodies.
	failReports int
	auths       map[string]report.VerifiedAuthorization
	authPosts   int
	reports     []received
	rejects     []string
	lastSeq     map[string]uint64
	bodies      [][]byte
}

func newFakeIndexer(t *testing.T) *fakeIndexer {
	f := &fakeIndexer{t: t, auths: map[string]report.VerifiedAuthorization{}, lastSeq: map[string]uint64{}}
	mux := http.NewServeMux()
	mux.HandleFunc("POST "+AuthorizationsPath, f.authorization)
	mux.HandleFunc("POST "+ReportsPath, f.report)
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeIndexer) setDown(v bool) {
	f.mu.Lock()
	f.down = v
	f.mu.Unlock()
}

func respond(w http.ResponseWriter, status int, st, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"schemaVersion": "1", "status": st, "code": code})
}

func (f *fakeIndexer) reject(w http.ResponseWriter, code string) {
	f.rejects = append(f.rejects, code)
	respond(w, http.StatusBadRequest, "rejected", code)
}

func (f *fakeIndexer) authorization(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.authPosts++
	if f.down {
		respond(w, http.StatusServiceUnavailable, "retry", "unavailable")
		return
	}
	b, err := report.ReadBody(r.Body)
	if err != nil {
		f.reject(w, report.CodeOf(err))
		return
	}
	req, err := report.DecodeAuthorizationRequest(b)
	if err != nil {
		f.reject(w, report.CodeOf(err))
		return
	}
	v, err := req.Verify()
	if err != nil {
		f.reject(w, report.CodeOf(err))
		return
	}
	k := v.Authorization.GrantID.String()
	if old, ok := f.auths[k]; ok && v.Authorization.Nonce <= old.Authorization.Nonce {
		if old.Signature == v.Signature {
			respond(w, http.StatusOK, "accepted", "duplicate")
			return
		}
		f.reject(w, "stale-nonce")
		return
	}
	f.auths[k] = v
	respond(w, http.StatusOK, "accepted", "accepted")
}

func (f *fakeIndexer) report(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.down {
		respond(w, http.StatusServiceUnavailable, "retry", "unavailable")
		return
	}
	b, err := report.ReadBody(r.Body)
	if err != nil {
		f.reject(w, report.CodeOf(err))
		return
	}
	f.bodies = append(f.bodies, b)
	if f.failReports > 0 {
		f.failReports--
		respond(w, http.StatusServiceUnavailable, "retry", "unavailable")
		return
	}
	req, err := report.DecodeReportRequest(b)
	if err != nil {
		f.reject(w, report.CodeOf(err))
		return
	}
	v, err := req.Verify()
	if err != nil {
		f.reject(w, report.CodeOf(err))
		return
	}
	k := v.Report.GrantID.String()
	a, ok := f.auths[k]
	if !ok {
		f.reject(w, report.CodeReporterNotAuthorized)
		return
	}
	if err := report.Covers(a, v); err != nil {
		f.reject(w, report.CodeOf(err))
		return
	}
	if err := report.ValidatePayload(v.Report.Kind, v.Payload); err != nil {
		f.reject(w, report.CodeOf(err))
		return
	}
	if v.Report.Sequence <= f.lastSeq[k] {
		f.reject(w, "sequence-not-increasing")
		return
	}
	f.lastSeq[k] = v.Report.Sequence
	f.reports = append(f.reports, received{Verified: v, Body: b})
	respond(w, http.StatusOK, "accepted", "accepted")
}

func (f *fakeIndexer) snapshot() ([]received, []string, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]received(nil), f.reports...), append([]string(nil), f.rejects...), f.authPosts
}

type setup struct {
	operator, reporter *ecdsa.PrivateKey
	auths              []SignedAuthorization
	seqPath            string
	red                *redact.Redactor
	audit              *memAudit
	now                func() time.Time
	ingest             ClientOptions
	logger             *slog.Logger // optional
	ingestURL          string       // set by scriptedIndexer
}

func newSetup(t *testing.T) *setup {
	op, rep := devKey(t, 1), devKey(t, 2)
	repAddr := crypto.PubkeyToAddress(rep.PublicKey)
	exp := uint64(now.Add(30 * 24 * time.Hour).Unix())
	return &setup{
		operator: op, reporter: rep,
		auths:   []SignedAuthorization{signAuth(t, op, 1, repAddr, 1, exp), signAuth(t, op, 2, repAddr, 1, exp)},
		seqPath: SequencePath(filepath.Join(t.TempDir(), "audit.jsonl")),
		red:     &redact.Redactor{}, audit: &memAudit{},
		now:    func() time.Time { return now },
		ingest: ClientOptions{Timeout: 500 * time.Millisecond, Attempts: 2, Backoff: time.Millisecond},
	}
}

func (s *setup) start(t *testing.T, ingestURL string) (*Reporter, error) {
	t.Helper()
	seqs, err := OpenSequences(s.seqPath)
	if err != nil {
		t.Fatal(err)
	}
	client, err := NewClient(ingestURL, s.ingest)
	if err != nil {
		t.Fatal(err)
	}
	return New(Options{
		ChainID: chainID, Vault: vaultAddr, Operator: crypto.PubkeyToAddress(s.operator.PublicKey), Key: s.reporter,
		Authorizations: s.auths, Pairing: pairing, Sequences: seqs, Ingest: client, Redactor: s.red, Audit: s.audit,
		Now: s.now, Logger: s.logger,
	})
}

func (s *setup) mustStart(t *testing.T, ingestURL string) *Reporter {
	t.Helper()
	r, err := s.start(t, ingestURL)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func closeReporter(t *testing.T, r *Reporter) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := r.Close(ctx); err != nil {
		t.Fatalf("close: %v", err)
	}
}

var strategy = decision.Strategy{Name: policy.StrategyName, Version: "1.0.0"}

func baseRecord(t *testing.T, d decision.Decision, res policy.Result) audit.Record {
	t.Helper()
	raw, err := decision.Encode(d, now)
	if err != nil {
		t.Fatal(err)
	}
	return audit.Record{
		Time: now, Farmhand: "stock-trader", Strategy: audit.Strategy{Name: strategy.Name, Version: strategy.Version},
		Provider: audit.Provider{Name: "mock", Model: "mock-1"}, ChainID: chainID, Vault: vaultAddr.Hex(),
		Policy: &res, Decision: raw,
	}
}

// holdRecord is a tick that held because the market was closed.
func holdRecord(t *testing.T) audit.Record {
	d := decision.Decision{Kind: decision.KindHold, ChainID: chainID, Vault: vaultAddr, ExpiresAt: now.Unix() + 60,
		Reason: "market-hours: outside the configured session", Strategy: strategy}
	return baseRecord(t, d, policy.Result{Kind: decision.KindHold, Reason: d.Reason, Checks: []policy.Check{
		{Name: "snapshot-binding", OK: true}, {Name: "market-hours", OK: false, Detail: "outside the configured session"},
	}})
}

// swapRecord is a tick that bought on grant 1 and submitted transaction txHash.
func swapRecord(t *testing.T) audit.Record {
	prov := &decision.Provider{Name: "mock", Model: "mock-1", Answer: decision.Answer{Choice: decision.ChoiceBuy, Confidence: 0.9}}
	d := decision.Decision{Kind: decision.KindSwap, ChainID: chainID, Vault: vaultAddr, GrantID: big.NewInt(1),
		AmountIn: big.NewInt(25e6), MinAmountOut: big.NewInt(13e6), Route: buyPath, Deadline: now.Unix() + 180,
		ExpiresAt: now.Unix() + 60, Provider: prov, Strategy: strategy}
	rec := baseRecord(t, d, policy.Result{Kind: decision.KindSwap, Checks: []policy.Check{
		{Name: "snapshot-binding", OK: true}, {Name: "min-confidence", OK: true, Detail: "confidence 0.900, minimum 0.700"},
	}, Route: &route.Candidate{Source: "static", Path: buyPath, AdvisoryAmountOut: big.NewInt(13_800_000)}})
	rec.Answer = &provider.Answer{Provider: "mock", Model: "mock-1", Choice: decision.ChoiceBuy, Confidence: 0.9}
	rec.Execution = &exec.Result{Status: exec.StatusConfirmed, Simulation: &exec.Simulation{OK: true, AmountOut: big.NewInt(13_700_000)},
		Submitted: true, Signed: true, TxHash: txHash}
	return rec
}
