package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math/big"
	"mime"
	"net/http"
	"slices"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Paths of the public bring-your-own-agent ingest endpoints. They take the same authorization-request.v1 and
// report-request.v1 bodies as the house ingest and answer with the same *-response.v1 bodies.
const (
	PathBYOAuthorizations = "/v1/byo/authorizations"
	PathBYOReports        = "/v1/byo/reports"
)

// byoPaths are the POST routes of the BYO listener.
var byoPaths = []string{PathBYOAuthorizations, PathBYOReports, PathBYOProposals}

// BYOConfig configures the public BYO ingest handler.
type BYOConfig struct {
	ChainID uint64
	// SignerPerMinute and SignerBurst rate-limit each verified signer: the operator for authorizations, the reporter
	// for reports, the proposer for proposals. MaxSigners bounds how many signers the limiter tracks at once. The same
	// limits apply to a claimed signer's reserved bucket when its route bucket is empty.
	SignerPerMinute int
	SignerBurst     int
	MaxSigners      int
	// GlobalPerMinute and GlobalBurst rate-limit every request whose signature verified, over all routes. Requests
	// that fail an earlier check never take a global token, so unauthenticated traffic cannot starve verified agents
	// (Codex I1, Gemini I-2).
	GlobalPerMinute int
	GlobalBurst     int
	// RoutePerMinute and RouteBurst bound the unauthenticated work of the report and authorization routes, each its
	// own bucket, taken before decoding. Zero means the defaults. Proposals use ProposalPerMinute and ProposalBurst.
	RoutePerMinute int
	RouteBurst     int
	// SourceHeader names the trusted edge header holding the client address ("CF-Connecting-IP" behind a Cloudflare
	// Tunnel). When set, each source has its own bucket (SourcePerMinute, SourceBurst, MaxSources) before anything
	// else. Empty means no per-source limit.
	SourceHeader    string
	SourcePerMinute int
	SourceBurst     int
	MaxSources      int
	// VerifyConcurrency and RPCConcurrency bound concurrent signature recoveries and getGrant calls.
	VerifyConcurrency int
	RPCConcurrency    int
	// Quota is the per-vault and per-operator accepted-byte quota for reports and authorizations (Codex I4, Gemini
	// I-1). Zero fields are unlimited.
	Quota store.AgentQuota
	// Metrics receives the outcome counters. Nil means private counters.
	Metrics *Metrics
	// HouseOperators are the hosted Farmhand operators. Their reports and authorizations go to the loopback house
	// ingest, so this listener refuses any request that names one as operator or reporter.
	HouseOperators []common.Address
	// ChainTimeout bounds the on-chain getGrant call.
	ChainTimeout time.Duration
	// Proposals are the proposal quotas (byo_proposals.go). Zero fields take the Default* values.
	Proposals store.ProposalLimits
	// ProposalGrantGrace is how long after its grant expired an operator can still propose, for example a renewal.
	// Zero means DefaultProposalGrantGrace.
	ProposalGrantGrace time.Duration
	// ProposalPerMinute and ProposalBurst are the proposal route's bucket. Zero means the defaults.
	ProposalPerMinute int
	ProposalBurst     int
	// Now is the indexer clock. Nil means time.Now.
	Now func() time.Time
}

// BYO route and source defaults.
const (
	DefaultBYORoutePerMinute  = 240
	DefaultBYORouteBurst      = 60
	DefaultBYOSourcePerMinute = 60
	DefaultBYOSourceBurst     = 20
	DefaultBYOMaxSources      = 10_000
)

// MinBYOSigners returns the smallest MaxSigners for which the signer table can never be full when a new signer
// arrives. This is a second line of defence: only signers that passed the follower gate (a live indexed grant, or the
// grant's current reporter) reach the table at all, so strangers never hold a slot.
//
// The bound: the limiter (ratelimit.go) keeps a bucket per key and, when the table is full, first drops every bucket
// that has refilled to SignerBurst; only if the table is still full does it refuse the new key. A bucket that has
// not refilled was used within the last SignerBurst/SignerPerMinute minutes, which is less than
// W = floor(SignerBurst/SignerPerMinute) + 1 whole minutes. Each use took a global token first, and the global
// bucket admits at most GlobalBurst + GlobalPerMinute*W requests in any W minutes, the new signer's own request among
// them. So fewer than that many other buckets are partial, and the new signer always finds room.
func MinBYOSigners(signerPerMinute, signerBurst, globalPerMinute, globalBurst int) int {
	if signerPerMinute <= 0 {
		return 0
	}
	windowMinutes := signerBurst/signerPerMinute + 1
	return globalBurst + globalPerMinute*windowMinutes
}

// BYO serves POST /v1/byo/authorizations, POST /v1/byo/reports, and POST /v1/byo/proposals on the public BYO
// listener. Every route applies the house ingest's checks plus the BYO gates, ordered so that a request is refused by
// the cheapest check that can refuse it, no stranger costs signature work beyond a bounded budget, and none costs an
// RPC call (Codex I1, Gemini I-2, I-5):
//
//  1. the source bucket (when a trusted edge header is configured), then the body size (payload-too-large) and type;
//  2. the route's bucket. When it is empty the request is not refused yet: it may still use its claimed signer's
//     reserved bucket at step 5, so garbage that drains a route cannot lock out the agents that route serves;
//  3. strict decoding, the chain ID, and the message fields, with no signature work;
//  4. an exact copy of a stored record is a duplicate (Codex I5), before any freshness or standing gate; then the
//     follower store with zero RPC, from the claimed fields: house operators, the clock, the vault, a live grant
//     naming the operator, and a report's reporter as the grant's current one;
//  5. with an empty route bucket, the claimed signer's reserved bucket; then signature recovery, bounded by the
//     verify gate;
//  6. the global bucket and the per-signer bucket, keyed by the recovered signer;
//  7. the deep payload schema (reports: an external v2 payload);
//  8. the on-chain getGrant, bounded by the RPC gate; then, under the store lock, the authorization, epoch, expiry,
//     and revocation rules at receipt, the agent byte quota, and the storage high-water mark; then the durable
//     append.
//
// Only accepted requests are logged at Info. Refusals are logged at Debug and counted in Metrics, so a public client
// cannot flood the log.
type BYO struct {
	core          *Handler
	proposals     store.ProposalLimits
	proposalGrace time.Duration
	quota         store.AgentQuota
	// routes are the route buckets; proposalBucket is the proposal route's.
	routes         map[string]*limiter
	proposalBucket *limiter
	// reserve is the claimed-signer bucket used when a route bucket is empty.
	reserve *limiter
	sources *limiter
	keyer   *sourceKeyer
	house   map[common.Address]bool
	signers *limiter
	global  *limiter
	metrics *Metrics
	logger  *slog.Logger
	mux     *http.ServeMux
	// beforeProposalCommit, nil outside tests, runs between the proposal's checks and its commit, to prove the
	// standing check under the store lock sees state changed in that window.
	beforeProposalCommit func()
}

// admission is what the entry buckets decided: overflow means the route bucket was empty.
type admission struct {
	overflow bool
}

// NewBYO returns the BYO ingest handler.
func NewBYO(cfg BYOConfig, st *store.Store, grants GrantReader, logger *slog.Logger) (*BYO, error) {
	if cfg.SignerPerMinute <= 0 || cfg.SignerBurst <= 0 || cfg.GlobalPerMinute <= 0 || cfg.GlobalBurst <= 0 {
		return nil, errors.New("byo ingest: rate limits must be positive")
	}
	if cfg.MaxSigners < MinBYOSigners(cfg.SignerPerMinute, cfg.SignerBurst, cfg.GlobalPerMinute, cfg.GlobalBurst) {
		return nil, errors.New("byo ingest: maxSigners is below what the global limit can fill")
	}
	if len(cfg.HouseOperators) == 0 {
		return nil, errors.New("byo ingest: house operators are required")
	}
	cfg.proposalDefaults()
	if cfg.Proposals.OpenPerAgent < 0 || cfg.Proposals.OpenPerVault < 0 || cfg.Proposals.DailyPerAgent < 0 ||
		cfg.ProposalGrantGrace < 0 || cfg.ProposalPerMinute < 0 || cfg.ProposalBurst < 0 {
		return nil, errors.New("byo ingest: proposal limits must be positive")
	}
	if cfg.RoutePerMinute < 0 || cfg.RouteBurst < 0 || cfg.SourcePerMinute < 0 || cfg.SourceBurst < 0 ||
		cfg.MaxSources < 0 || cfg.Quota.VaultBytesPerDay < 0 || cfg.Quota.OperatorBytesPerDay < 0 {
		return nil, errors.New("byo ingest: route, source, and quota limits must not be negative")
	}
	if cfg.RoutePerMinute == 0 {
		cfg.RoutePerMinute = DefaultBYORoutePerMinute
	}
	if cfg.RouteBurst == 0 {
		cfg.RouteBurst = DefaultBYORouteBurst
	}
	if cfg.SourcePerMinute == 0 {
		cfg.SourcePerMinute = DefaultBYOSourcePerMinute
	}
	if cfg.SourceBurst == 0 {
		cfg.SourceBurst = DefaultBYOSourceBurst
	}
	if cfg.MaxSources == 0 {
		cfg.MaxSources = DefaultBYOMaxSources
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Metrics == nil {
		cfg.Metrics = NewMetrics()
	}
	if logger == nil {
		logger = slog.Default()
	}
	// The core handler's own buckets are never used: only its commit steps and its gates are.
	core, err := New(Config{
		ChainID: cfg.ChainID, ReporterPerMinute: 1, ReporterBurst: 1, GlobalPerMinute: 1, GlobalBurst: 1,
		ChainTimeout: cfg.ChainTimeout, VerifyConcurrency: cfg.VerifyConcurrency, RPCConcurrency: cfg.RPCConcurrency,
		Metrics: cfg.Metrics, Now: cfg.Now,
	}, st, grants, logger)
	if err != nil {
		return nil, err
	}
	b := &BYO{
		core:          core,
		proposals:     cfg.Proposals,
		proposalGrace: cfg.ProposalGrantGrace,
		quota:         cfg.Quota,
		routes: map[string]*limiter{
			"authorization": newLimiter(cfg.RoutePerMinute, cfg.RouteBurst, 1, cfg.Now),
			"report":        newLimiter(cfg.RoutePerMinute, cfg.RouteBurst, 1, cfg.Now),
		},
		proposalBucket: newLimiter(cfg.ProposalPerMinute, cfg.ProposalBurst, 1, cfg.Now),
		reserve:        newLimiter(cfg.SignerPerMinute, cfg.SignerBurst, cfg.MaxSigners, cfg.Now),
		sources:        newLimiter(cfg.SourcePerMinute, cfg.SourceBurst, cfg.MaxSources, cfg.Now),
		keyer:          newSourceKeyer(cfg.SourceHeader),
		house:          make(map[common.Address]bool, len(cfg.HouseOperators)),
		signers:        newLimiter(cfg.SignerPerMinute, cfg.SignerBurst, cfg.MaxSigners, cfg.Now),
		global:         newLimiter(cfg.GlobalPerMinute, cfg.GlobalBurst, 1, cfg.Now),
		metrics:        cfg.Metrics,
		logger:         logger,
		mux:            http.NewServeMux(),
	}
	b.routes["proposal"] = b.proposalBucket
	for _, a := range cfg.HouseOperators {
		if a == (common.Address{}) {
			return nil, errors.New("byo ingest: a house operator is the zero address")
		}
		b.house[a] = true
	}
	b.mux.HandleFunc("POST "+PathBYOAuthorizations, func(w http.ResponseWriter, r *http.Request) {
		b.serve(w, r, "authorization", b.authorization)
	})
	b.mux.HandleFunc("POST "+PathBYOReports, func(w http.ResponseWriter, r *http.Request) {
		b.serve(w, r, "report", b.report)
	})
	b.mux.HandleFunc("POST "+PathBYOProposals, func(w http.ResponseWriter, r *http.Request) {
		b.serve(w, r, "proposal", b.proposal)
	})
	b.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if slices.Contains(byoPaths, r.URL.Path) {
			b.metrics.record("byo.other", rejected("method-not-allowed"))
			w.Header().Set("Allow", http.MethodPost)
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method-not-allowed"})
			return
		}
		b.metrics.record("byo.other", rejected("not-found"))
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not-found"})
	})
	return b, nil
}

// ServeHTTP implements http.Handler.
func (b *BYO) ServeHTTP(w http.ResponseWriter, r *http.Request) { b.mux.ServeHTTP(w, r) }

// Metrics returns the handler's outcome counters.
func (b *BYO) Metrics() *Metrics { return b.metrics }

func (b *BYO) serve(w http.ResponseWriter, r *http.Request, kind string,
	fn func(context.Context, []byte, admission) outcome) {
	adm, o := b.preflight(r, kind)
	if o.code == "" {
		body, err := report.ReadBody(r.Body)
		if err != nil {
			o = fromError(err)
		} else {
			o = fn(r.Context(), body, adm)
		}
	}
	b.metrics.record("byo."+kind, o)
	level := slog.LevelDebug
	if o.status == "accepted" {
		level = slog.LevelInfo
	}
	b.logger.Log(context.Background(), level, "byo ingest", "kind", kind, "status", o.status, "code", o.code)
	writeOutcome(w, o)
}

// preflight is steps 1 and 2. A declared oversized body is refused before it takes a token; a chunked one is refused
// by report.ReadBody without being buffered.
func (b *BYO) preflight(r *http.Request, kind string) (admission, outcome) {
	if src := b.keyer.source(r); src != "" {
		if ok, wait := b.sources.allow(src); !ok {
			return admission{}, retry(CodeRateLimited, retryAfterSeconds(wait))
		}
	}
	if r.ContentLength > report.MaxRequestBytes {
		return admission{}, rejected(report.CodePayloadTooLarge)
	}
	if ct := r.Header.Get("Content-Type"); ct != "" {
		if mt, _, err := mime.ParseMediaType(ct); err != nil || mt != "application/json" {
			return admission{}, rejected(report.CodeMalformed)
		}
	}
	ok, _ := b.routes[kind].allow("all")
	return admission{overflow: !ok}, outcome{}
}

// reserved is step 5's first half: with an empty route bucket, the request uses its claimed signer's reserved
// bucket. The claimed signer passed the follower gate, so the table holds only real grants' operators and reporters;
// a forger copying one's public fields can drain only that one signer's reserve.
func (b *BYO) reserved(adm admission, claimed common.Address) (outcome, bool) {
	if !adm.overflow {
		return outcome{}, true
	}
	if ok, wait := b.reserve.allow(claimed.Hex()); !ok {
		return retry(CodeRateLimited, retryAfterSeconds(wait)), false
	}
	return outcome{}, true
}

// allowVerified is step 6: the global bucket, then the signer's.
func (b *BYO) allowVerified(addr common.Address) (outcome, bool) {
	if ok, wait := b.global.allow("all"); !ok {
		return retry(CodeRateLimited, retryAfterSeconds(wait)), false
	}
	if ok, wait := b.signers.allow(addr.Hex()); !ok {
		return retry(CodeRateLimited, retryAfterSeconds(wait)), false
	}
	return outcome{}, true
}

// liveGrant is the store part of step 4: the indexed vault and grant, read from the follower store without RPC. It
// returns the grant, or the refusal.
func (b *BYO) liveGrant(v common.Address, id *big.Int, operator common.Address) (store.GrantView, outcome, bool) {
	vi, ok := b.core.st.Vault(v)
	if !ok {
		return store.GrantView{}, rejected(CodeUnknownVault), false
	}
	if operator == vi.Owner || operator == vi.Address {
		return store.GrantView{}, rejected(CodeOperatorMismatch), false
	}
	g, ok := b.core.st.Grant(v, id.String())
	if !ok || g.Operator != operator {
		return store.GrantView{}, rejected(CodeOperatorMismatch), false
	}
	return g, outcome{}, true
}

func (b *BYO) now() uint64 { return uint64(max(b.core.cfg.Now().Unix(), 0)) }

func (b *BYO) commitOptions() store.CommitOptions {
	q := b.quota
	return store.CommitOptions{Quota: &q}
}

func (b *BYO) authorization(ctx context.Context, body []byte, adm admission) outcome {
	req, err := report.DecodeAuthorizationRequest(body)
	if err != nil {
		return fromError(err)
	}
	if req.ChainID != b.core.cfg.ChainID {
		return rejected(CodeUnsupportedChain)
	}
	claimed, err := req.Authorization.Parse()
	if err != nil {
		return fromError(err)
	}
	if b.core.st.IsStoredAuthorization(authorizationRecord(req, 0)) {
		return accepted(CodeDuplicate)
	}
	if b.house[claimed.Operator] || b.house[claimed.Reporter] {
		return rejected(CodeOperatorMismatch)
	}
	now := b.now()
	if !claimed.IsRevocation() && claimed.ExpiresAt <= now {
		return rejected(report.CodeAuthorizationExpired)
	}
	g, o, ok := b.liveGrant(claimed.Vault, claimed.GrantID, claimed.Operator)
	if !ok {
		return o
	}
	// A revoked grant needs no reporter change. An expired one needs no new reporter, but its operator can still
	// revoke one (Gemini I-4): the proposal grace keeps the current reporter able to propose after expiry.
	// authorization-response.v1 has no grant-revoked code.
	if g.Revoked || (g.Expiry <= now && !claimed.IsRevocation()) {
		return rejected(CodeOperatorMismatch)
	}
	if o, ok := b.reserved(adm, claimed.Operator); !ok {
		return o
	}
	var va report.VerifiedAuthorization
	if o, ok := b.core.verifySig(ctx, func() (err error) { va, err = req.Verify(); return err }); !ok {
		return o
	}
	if o, ok := b.allowVerified(va.Authorization.Operator); !ok {
		return o
	}
	return b.core.commitAuthorization(ctx, req, va, func(onChain vault.Grant) outcome {
		if onChain.Revoked {
			return rejected(CodeOperatorMismatch)
		}
		return outcome{}
	}, b.commitOptions())
}

func (b *BYO) report(ctx context.Context, body []byte, adm admission) outcome {
	req, err := report.DecodeReportRequest(body)
	if err != nil {
		return fromError(err)
	}
	if req.ChainID != b.core.cfg.ChainID {
		return rejected(CodeUnsupportedChain)
	}
	claimed, err := req.Report.Parse()
	if err != nil {
		return fromError(err)
	}
	if b.core.st.IsDuplicateReport(reportRecord(req, 0)) {
		return accepted(CodeDuplicate)
	}
	if b.house[claimed.Operator] || b.house[claimed.Reporter] {
		return rejected(CodeOperatorMismatch)
	}
	if !withinSkew(claimed.IssuedAt, b.core.cfg.Now()) {
		return rejected(CodeClockSkew)
	}
	g, o, ok := b.liveGrant(claimed.Vault, claimed.GrantID, claimed.Operator)
	if !ok {
		return o
	}
	if g.Revoked || g.Expiry <= b.now() {
		return rejected(CodeGrantRevoked)
	}
	if !currentReporter(g, claimed.Reporter) {
		return rejected(report.CodeReporterNotAuthorized)
	}
	if o, ok := b.reserved(adm, claimed.Reporter); !ok {
		return o
	}
	var vr report.VerifiedReport
	if o, ok := b.core.verifySig(ctx, func() (err error) { vr, err = req.Verify(); return err }); !ok {
		return o
	}
	r := vr.Report
	if o, ok := b.allowVerified(r.Reporter); !ok {
		return o
	}
	if err := b.core.payloads.Validate(r.Kind, vr.Payload); err != nil {
		return fromError(err)
	}
	if err := externalV2(r.Kind, vr.Payload); err != nil {
		return fromError(err)
	}
	// Revoked on-chain but not yet indexed: refuse outright rather than ask the agent to retry.
	return b.core.commitReport(ctx, req, vr, func(onChain vault.Grant) outcome {
		if onChain.Revoked {
			return rejected(CodeGrantRevoked)
		}
		return outcome{}
	}, b.commitOptions())
}

// currentReporter reports whether the grant's stored highest-nonce authorization names reporter. The store checks it
// again, with the signature, under its lock (covered); this copy only spares the RPC call for an unauthorized
// reporter.
func currentReporter(g store.GrantView, reporter common.Address) bool {
	if g.CurrentAuthorization == nil {
		return false
	}
	a, err := g.CurrentAuthorization.Authorization.Parse()
	return err == nil && !a.IsRevocation() && a.Reporter == reporter
}

// externalV2 accepts only report payload v2, and for holds and decisions only provider.name external. The payload has
// already passed its schema, so it is one JSON object without repeated member names.
func externalV2(kind string, payload []byte) error {
	invalid := &report.Error{Code: report.CodePayloadInvalid, Detail: "the BYO ingest takes external payload v2 only"}
	version, err := report.PayloadVersion(payload)
	if err != nil {
		return err
	}
	if version != report.PayloadV2 {
		return invalid
	}
	if kind == report.KindExecutionContext {
		// execution-context.v2 has no provider; the decision it follows named one.
		return nil
	}
	// Maps, not tagged structs: encoding/json would also match differently cased member names.
	var top map[string]json.RawMessage
	var provider map[string]json.RawMessage
	var name string
	if json.Unmarshal(payload, &top) != nil || json.Unmarshal(top["provider"], &provider) != nil ||
		json.Unmarshal(provider["name"], &name) != nil || name != report.ProviderExternal {
		return invalid
	}
	return nil
}
