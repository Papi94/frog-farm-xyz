package ingest_test

// Tests for the backend hardening (design.md, "Backend hardening (audit response)"): starvation, the source bucket,
// the agent byte quota and the storage high-water mark, expiry at receipt, the proposal authorization race, epoch
// recovery, duplicates before freshness, and the outcome counters.

import (
	"bytes"
	"encoding/json"
	"math"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// authorizationUntil signs the operator's authorization of reporter on grant 1 with the given nonce and expiry.
func (e *byoEnv) authorizationUntil(reporter common.Address, nonce, expiresAt uint64) []byte {
	e.t.Helper()
	a := report.Authorization{
		Vault: indexertest.VectorVault, GrantID: big.NewInt(1), Operator: devAddress(e.t, byoOperator),
		Reporter: reporter, Nonce: nonce, ExpiresAt: expiresAt,
	}
	req, err := report.SignAuthorization(e.cfg.ChainID, a, devKey(e.t, byoOperator))
	if err != nil {
		e.t.Fatal(err)
	}
	return mustJSON(e.t, req)
}

// reportAt signs a report on grant 1 with key reporterIndex at a chosen issuedAt.
func (e *byoEnv) reportAt(reporterIndex int, seq, issuedAt uint64, payload []byte) []byte {
	e.t.Helper()
	r := report.Report{
		Vault: indexertest.VectorVault, GrantID: big.NewInt(1), Operator: devAddress(e.t, byoOperator),
		Reporter: devAddress(e.t, reporterIndex), Sequence: seq, IssuedAt: issuedAt, Kind: report.KindHold,
	}
	req, err := report.SignReport(e.cfg.ChainID, r, payload, devKey(e.t, reporterIndex))
	if err != nil {
		e.t.Fatal(err)
	}
	return mustJSON(e.t, req)
}

func (e *byoEnv) hold() []byte { return example(e.t, "hold.v2/valid/byo-external-custom-code.json") }

// TestBYODrainedRouteRefusesBeforeWork (Codex I1, Gemini I-2, review item 4): verified requests are never charged to
// their route, so a real agent can send far more than the route burst; junk is charged, and once it drains a route
// every request on that route is refused with 429 before it is even decoded, while other routes and the global
// bucket are untouched.
func TestBYODrainedRouteRefusesBeforeWork(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.RoutePerMinute, cfg.RouteBurst = 1, 3
	cfg.GlobalPerMinute, cfg.GlobalBurst = 60, 100
	cfg.MaxSigners = ingest.MinBYOSigners(cfg.SignerPerMinute, cfg.SignerBurst, cfg.GlobalPerMinute, cfg.GlobalBurst)
	e := newBYOEnv(t, cfg)
	for n := uint64(1); n <= 10; n++ {
		e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(n), ingest.CodeAccepted, 200)
	}
	calls := e.rpcCalls()
	unknown := common.HexToAddress("0x00000000000000000000000000000000000dead1")
	for range 3 {
		e.expect(ingest.PathBYOReports, []byte(`{}`), report.CodeMalformed, 400)
	}
	for range 20 {
		e.expect(ingest.PathBYOReports, []byte(`{}`), ingest.CodeRateLimited, 429)
		e.expect(ingest.PathBYOReports, e.report(byoStranger, unknown, 1, devAddress(t, byoOwner), 1, report.KindHold, e.hold()), ingest.CodeRateLimited, 429)
	}
	// While the route is drained, a real report waits too.
	e.expect(ingest.PathBYOReports, e.ownReport(1, report.KindHold, e.hold()), ingest.CodeRateLimited, 429)
	counts := map[ingest.MetricKey]uint64{}
	for _, c := range e.h.Metrics().Snapshot() {
		counts[c.MetricKey] = c.Count
	}
	if got := counts[ingest.MetricKey{Route: "byo.report", Status: "rejected", Code: report.CodeMalformed}]; got != 3 {
		t.Fatalf("%d junk reports decoded, want 3: the drained route must refuse before decoding", got)
	}
	if got := e.rpcCalls() - calls; got != 0 {
		t.Fatalf("the flood cost %d RPC calls", got)
	}
	// Other routes are untouched.
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(11), ingest.CodeAccepted, 200)
	// The route refills; verified reports do not drain it again.
	e.advance(5 * time.Minute)
	for seq := uint64(1); seq <= 5; seq++ {
		e.expect(ingest.PathBYOReports, e.ownReport(seq, report.KindHold, e.hold()), ingest.CodeAccepted, 200)
		e.advance(time.Second)
	}
}

// TestBYOForgedSignaturesAreChargedToTheRoute: a forger copying a real operator's public fields passes the store
// checks but fails signature verification, so each attempt is charged to the route and the forgery stops at the
// route burst, before more signature work.
func TestBYOForgedSignaturesAreChargedToTheRoute(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.RoutePerMinute, cfg.RouteBurst = 1, 3
	e := newBYOEnv(t, cfg)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	stranger, operator := devAddress(t, byoStranger), devAddress(t, byoOperator)
	forged := swapAddress(e.authorization(byoStranger, indexertest.VectorVault, 1, stranger, nobody, 2), stranger, operator)
	for range 3 {
		e.expect(ingest.PathBYOAuthorizations, forged, report.CodeSignerMismatch, 403)
	}
	e.expect(ingest.PathBYOAuthorizations, forged, ingest.CodeRateLimited, 429)
	// The report route is separate.
	e.expect(ingest.PathBYOReports, e.ownReport(1, report.KindHold, e.hold()), ingest.CodeAccepted, 200)
}

// TestBYOSourceBucket: with a trusted edge header configured, one source is limited on its own; an IPv6 /64 is one
// source; other sources are unaffected.
func TestBYOSourceBucket(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.SourceHeader = "CF-Connecting-IP"
	cfg.SourcePerMinute, cfg.SourceBurst = 1, 2
	e := newBYOEnv(t, cfg)
	from := func(ip string, body []byte) response {
		req := httptest.NewRequest(http.MethodPost, ingest.PathBYOAuthorizations, bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("CF-Connecting-IP", ip)
		return e.send(req)
	}
	for _, ip := range []string{"2001:db8::1", "2001:db8::2"} {
		if r := from(ip, []byte(`{}`)); r.Code != report.CodeMalformed {
			t.Fatalf("%s: %+v", ip, r)
		}
	}
	if r := from("2001:db8::3", []byte(`{}`)); r.Code != ingest.CodeRateLimited || r.http != 429 {
		t.Fatalf("third request from one /64: %+v", r)
	}
	if r := from("203.0.113.7", e.ownAuthorization(1)); r.Code != ingest.CodeAccepted {
		t.Fatalf("another source: %+v", r)
	}
}

// TestBYOAgentByteQuota (Codex I4, Gemini I-1): accepted bytes per operator over a day are bounded; a revocation is
// exempt; the window rolls.
func TestBYOAgentByteQuota(t *testing.T) {
	// Measure one authorization and one report line with no quota.
	probe := newBYOEnv(t, defaultBYOConfig())
	probe.expect(ingest.PathBYOAuthorizations, probe.ownAuthorization(1), ingest.CodeAccepted, 200)
	op := devAddress(t, byoOperator)
	authBytes, _ := probe.st.AgentUsage(indexertest.VectorVault, op, issuedAt0)
	probe.expect(ingest.PathBYOReports, probe.ownReport(1, report.KindHold, probe.hold()), ingest.CodeAccepted, 200)
	total, _ := probe.st.AgentUsage(indexertest.VectorVault, op, issuedAt0)
	reportBytes := total - authBytes
	if authBytes <= 0 || reportBytes <= 0 {
		t.Fatalf("usage not counted: %d, %d", authBytes, reportBytes)
	}

	cfg := defaultBYOConfig()
	cfg.Quota = store.AgentQuota{OperatorBytesPerDay: authBytes + 2*reportBytes + reportBytes/2}
	e := newBYOEnv(t, cfg)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOReports, e.ownReport(1, report.KindHold, e.hold()), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOReports, e.ownReport(2, report.KindHold, e.hold()), ingest.CodeAccepted, 200)
	r := e.post(ingest.PathBYOReports, e.ownReport(3, report.KindHold, e.hold()))
	if r.Code != ingest.CodeRateLimited || r.Status != "retry" || r.RetryAfter != 3600 || r.http != 429 {
		t.Fatalf("over the byte quota: %+v", r)
	}
	// The operator can still revoke its reporter.
	revoke := e.authorization(byoOperator, indexertest.VectorVault, 1, op, common.Address{}, 2)
	e.expect(ingest.PathBYOAuthorizations, revoke, ingest.CodeAccepted, 200)
	// The window is a rolling day.
	if v, o := e.st.AgentUsage(indexertest.VectorVault, op, issuedAt0+usageDay+1); v != 0 || o != 0 {
		t.Fatalf("usage a day later: vault %d, operator %d", v, o)
	}
}

const usageDay = 24 * 3600

// TestBYOStorageHighWater: above the high-water mark every agent record is refused with a retry, nothing is written,
// and the follower's chain batches still commit.
func TestBYOStorageHighWater(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	e.st.SetStorageLimits(store.StorageLimits{MaxLogBytes: 1})
	r := e.post(ingest.PathBYOReports, e.ownReport(1, report.KindHold, e.hold()))
	if r.Code != ingest.CodeUnavailable || r.Status != "retry" || r.RetryAfter != 600 || r.http != 503 {
		t.Fatalf("report above the high-water mark: %+v", r)
	}
	r = e.post(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 1, payload: revoke(t, 1)}))
	if r.Code != ingest.CodeUnavailable || r.Status != "retry" {
		t.Fatalf("proposal above the high-water mark: %+v", r)
	}
	r = e.post(ingest.PathBYOAuthorizations, e.ownAuthorization(2))
	if r.Code != ingest.CodeUnavailable {
		t.Fatalf("authorization above the high-water mark: %+v", r)
	}
	if err := e.st.CommitChain(store.ChainBatch{From: 2, To: 2, ToHash: indexertest.BlockHash(2)}, true); err != nil {
		t.Fatalf("chain batch refused: %v", err)
	}
	if _, total := e.st.Reports(indexertest.VectorVault, "1", store.Page{Limit: 10}); total != 0 {
		t.Fatalf("%d reports written above the high-water mark", total)
	}
	e.st.SetStorageLimits(store.StorageLimits{})
	e.expect(ingest.PathBYOReports, e.ownReport(1, report.KindHold, e.hold()), ingest.CodeAccepted, 200)
}

// TestBYOExpiryAtReceipt (Codex I2): the authorization's and the grant's expiry are judged with the indexer clock
// when the request arrives, never the signed issuedAt.
func TestBYOExpiryAtReceipt(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	reporter := devAddress(t, byoReporter)
	e.expect(ingest.PathBYOAuthorizations, e.authorizationUntil(reporter, 1, issuedAt0+60), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOReports, e.reportAt(byoReporter, 1, issuedAt0+1, e.hold()), ingest.CodeAccepted, 200)
	e.advance(61 * time.Second)
	// Signed while the authorization was live, received after it expired.
	e.expect(ingest.PathBYOReports, e.reportAt(byoReporter, 2, issuedAt0+59, e.hold()), report.CodeAuthorizationExpired, 403)

	// The grant expires on-chain while the follower's copy is still live: refused at receipt.
	e2 := newBYOEnv(t, defaultBYOConfig())
	e2.expect(ingest.PathBYOAuthorizations, e2.ownAuthorization(1), ingest.CodeAccepted, 200)
	e2.grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: devAddress(t, byoOperator), Expiry: issuedAt0 + 30})
	e2.advance(31 * time.Second)
	e2.expect(ingest.PathBYOReports, e2.ownReport(1, report.KindHold, e2.hold()), ingest.CodeGrantRevoked, 403)
}

// TestBYORevocationAfterGrantExpiry (Gemini I-4): after the grant expires, the operator can no longer authorize a
// reporter but can still revoke one, so a compromised reporter cannot keep proposing through the grace window.
func TestBYORevocationAfterGrantExpiry(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	op := devAddress(t, byoOperator)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	// The indexed grant expires at issuedAt0 - 100 + 86400.
	e.advance(86400 * time.Second)
	e.grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: op, Expiry: issuedAt0 - 100 + 86400})
	e.expect(ingest.PathBYOAuthorizations, e.authorizationUntil(devAddress(t, byoStranger), 2, issuedAt0+3*86400),
		ingest.CodeOperatorMismatch, 403)
	e.expect(ingest.PathBYOAuthorizations, e.authorization(byoOperator, indexertest.VectorVault, 1, op, common.Address{}, 2),
		ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{proposer: byoReporter, nonce: 1, payload: revoke(t, 1)}),
		report.CodeReporterNotAuthorized, 403)
}

// TestBYOProposalAuthorizationRace (Codex I3): a reporter rotation stored after the proposal's first standing check
// and before its commit is seen by the check under the store lock.
func TestBYOProposalAuthorizationRace(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	op := devAddress(t, byoOperator)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{proposer: byoReporter, nonce: 1, payload: revoke(t, 1)}),
		ingest.CodeAccepted, 200)
	var rotation report.AuthorizationRequest
	json.Unmarshal(e.authorization(byoOperator, indexertest.VectorVault, 1, op, devAddress(t, byoStranger), 2), &rotation)
	e.h.SetBeforeProposalCommit(func() {
		rec := store.AuthorizationRecord{ChainID: rotation.ChainID, Authorization: rotation.Authorization,
			Signature: rotation.Signature, ReceivedAt: issuedAt0}
		if err := e.st.CommitAuthorization(rec, func(*store.Authorization) error { return nil }); err != nil {
			t.Error(err)
		}
	})
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{proposer: byoReporter, nonce: 2, payload: defaultGrantPayload(t)}),
		report.CodeReporterNotAuthorized, 403)
}

// TestBYOProposalNeedsExactCurrentAuthorization (Gemini I-3): after the operator re-authorizes the same reporter with
// a higher nonce and a shorter expiry, the superseded authorization cannot carry a proposal.
func TestBYOProposalNeedsExactCurrentAuthorization(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	reporter := devAddress(t, byoReporter)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOAuthorizations, e.authorizationUntil(reporter, 2, issuedAt0+100), ingest.CodeAccepted, 200)
	// The proposal embeds the nonce-1 authorization, which still verifies and is unexpired.
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{proposer: byoReporter, nonce: 1, payload: revoke(t, 1)}),
		report.CodeReporterNotAuthorized, 403)
}

// TestBYOEpochRecovery (Codex I7): a reporter that pins the sequence at 2^64-1 blocks its epoch only. The operator's
// new authorization starts a new epoch, and replay stays closed.
func TestBYOEpochRecovery(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	op := devAddress(t, byoOperator)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	pinned := e.ownReport(math.MaxUint64, report.KindHold, e.hold())
	e.expect(ingest.PathBYOReports, pinned, ingest.CodeAccepted, 200)
	e.advance(time.Second)
	e.expect(ingest.PathBYOReports, e.ownReport(5, report.KindHold, e.hold()), ingest.CodeSequenceNotIncreasing, 409)
	// Recovery: the operator authorizes a new reporter. Its sequence starts again.
	e.expect(ingest.PathBYOAuthorizations, e.authorization(byoOperator, indexertest.VectorVault, 1, op, devAddress(t, byoStranger), 2),
		ingest.CodeAccepted, 200)
	e.advance(time.Second)
	e.expect(ingest.PathBYOReports, e.report(byoStranger, indexertest.VectorVault, 1, op, 1, report.KindHold, e.hold()),
		ingest.CodeAccepted, 200)
	e.advance(time.Second)
	e.expect(ingest.PathBYOReports, e.report(byoStranger, indexertest.VectorVault, 1, op, 1, report.KindHold, e.hold()),
		ingest.CodeSequenceNotIncreasing, 409)
	e.expect(ingest.PathBYOReports, e.report(byoStranger, indexertest.VectorVault, 1, op, 2, report.KindHold, e.hold()),
		ingest.CodeAccepted, 200)
	// The old reporter is out, and its stored pinned report is only ever a duplicate.
	e.expect(ingest.PathBYOReports, e.ownReport(6, report.KindHold, e.hold()), report.CodeReporterNotAuthorized, 403)
	e.expect(ingest.PathBYOReports, pinned, ingest.CodeDuplicate, 200)
	recs, _ := e.st.Reports(indexertest.VectorVault, "1", store.Page{Limit: 10})
	if len(recs) != 3 || recs[0].Authorization.Authorization.Nonce != "1" || recs[2].Authorization.Authorization.Nonce != "2" {
		t.Fatalf("reports and their epochs: %+v", recs)
	}
}

// TestBYODuplicateBeforeFreshness (Codex I5): an exact stored report resent after the skew window, or after the
// grant was revoked, is a duplicate with no RPC call, not a refusal.
func TestBYODuplicateBeforeFreshness(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	body := e.ownReport(1, report.KindHold, e.hold())
	e.expect(ingest.PathBYOReports, body, ingest.CodeAccepted, 200)
	calls := e.rpcCalls()
	e.advance(10 * time.Minute)
	e.expect(ingest.PathBYOReports, body, ingest.CodeDuplicate, 200)
	e.grants.Set(indexertest.VectorVault, 1, vault.Grant{Operator: devAddress(t, byoOperator), Revoked: true})
	e.expect(ingest.PathBYOReports, body, ingest.CodeDuplicate, 200)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeDuplicate, 200)
	prop := e.proposal(byoProp{nonce: 1, payload: revoke(t, 1)})
	e.expect(ingest.PathBYOProposals, prop, ingest.CodeAccepted, 200)
	e.advance(25 * time.Hour)
	e.expect(ingest.PathBYOProposals, prop, ingest.CodeDuplicate, 200)
	if got := e.rpcCalls() - calls; got != 0 {
		t.Fatalf("duplicates cost %d RPC calls", got)
	}
}

// TestBYOProposerNonceStreams (Codex I7): a reporter that pushes its proposal nonce to the lead limit does not block
// the operator's own proposals.
func TestBYOProposerNonceStreams(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	now := uint64(e.clock().Unix())
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{proposer: byoReporter, nonce: now + store.MaxNonceLead, payload: revoke(t, 1)}),
		ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: now, payload: defaultGrantPayload(t)}), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{proposer: byoReporter, nonce: now, payload: defaultGrantPayload(t)}),
		ingest.CodeStaleNonce, 409)
}

// TestBYOOutcomeMetrics (Codex I5): outcomes are counted by route, status, and code, including body and path misses.
func TestBYOOutcomeMetrics(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	e.expect(ingest.PathBYOReports, []byte(`{}`), report.CodeMalformed, 400)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeDuplicate, 200)
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/byo/nope", nil))
	want := map[ingest.MetricKey]uint64{
		{Route: "byo.report", Status: "rejected", Code: report.CodeMalformed}:        1,
		{Route: "byo.authorization", Status: "accepted", Code: ingest.CodeAccepted}:  1,
		{Route: "byo.authorization", Status: "accepted", Code: ingest.CodeDuplicate}: 1,
		{Route: "byo.other", Status: "rejected", Code: "not-found"}:                  1,
	}
	got := map[ingest.MetricKey]uint64{}
	for _, c := range e.h.Metrics().Snapshot() {
		got[c.MetricKey] = c.Count
	}
	for k, n := range want {
		if got[k] != n {
			t.Errorf("%+v: %d, want %d (all: %+v)", k, got[k], n, got)
		}
	}
}
