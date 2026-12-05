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
	// for reports, the proposer for proposals. MaxSigners bounds how many signers the limiter tracks at once.
	SignerPerMinute int
	SignerBurst     int
	MaxSigners      int
	// GlobalPerMinute and GlobalBurst rate-limit every BYO request before it is decoded.
	GlobalPerMinute int
	GlobalBurst     int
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
	// ProposalPerMinute and ProposalBurst limit all proposal requests together, before the global bucket, so a flood
	// of proposals leaves the rest of the global limit to reports and authorizations. Zero means the defaults.
	ProposalPerMinute int
	ProposalBurst     int
	// Now is the indexer clock. Nil means time.Now.
	Now func() time.Time
}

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
// listener. Proposals have their own check order (byo_proposals.go). For the others it applies the checks of the
// house ingest plus the BYO gates, ordered so that a request is refused by the cheapest check that can refuse
// it and no stranger costs an RPC call:
//
//  1. the body is at most report.MaxRequestBytes (payload-too-large) and JSON;
//  2. the global bucket;
//  3. strict decoding and the chain ID;
//  4. signature recovery, then a house operator as operator or reporter is refused (operator-mismatch), and a
//     report's clock skew or an expired authorization is refused;
//  5. the follower store, with zero RPC: the vault is indexed, the grant is indexed and live, it names the signed
//     operator, that operator is not the vault's owner or the vault, and a report's reporter holds the grant's
//     current authorization;
//  6. the per-signer bucket, keyed by the recovered signer. Only signers that passed step 5 reach it, so strangers
//     never take a slot in its table (see MinBYOSigners for the table bound);
//  7. reports only: the payload is a v2 payload that fits its schema, and holds and decisions name the external
//     provider (the only provider that may send x- codes);
//  8. the on-chain getGrant (the first RPC call): its operator must match and it must not be revoked, even when the
//     follower has not indexed the revocation yet; then the durable append, as the house ingest does.
//
// Only accepted requests are logged at Info. Refusals are logged at Debug, so a public client cannot flood the log.
type BYO struct {
	core          *Handler
	proposals     store.ProposalLimits
	proposalGrace time.Duration
	// proposalBucket limits every proposal request before the global bucket, so proposals cannot starve reports.
	proposalBucket *limiter
	house          map[common.Address]bool
	signers        *limiter
	global         *limiter
	logger         *slog.Logger
	mux            *http.ServeMux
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
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if logger == nil {
		logger = slog.Default()
	}
	// The core handler's own buckets are never used: only its commit steps are.
	core, err := New(Config{
		ChainID: cfg.ChainID, ReporterPerMinute: 1, ReporterBurst: 1, GlobalPerMinute: 1, GlobalBurst: 1,
		ChainTimeout: cfg.ChainTimeout, Now: cfg.Now,
	}, st, grants, logger)
	if err != nil {
		return nil, err
	}
	b := &BYO{
		core:           core,
		proposals:      cfg.Proposals,
		proposalGrace:  cfg.ProposalGrantGrace,
		proposalBucket: newLimiter(cfg.ProposalPerMinute, cfg.ProposalBurst, 1, cfg.Now),
		house:          make(map[common.Address]bool, len(cfg.HouseOperators)),
		signers:        newLimiter(cfg.SignerPerMinute, cfg.SignerBurst, cfg.MaxSigners, cfg.Now),
		global:         newLimiter(cfg.GlobalPerMinute, cfg.GlobalBurst, 1, cfg.Now),
		logger:         logger,
		mux:            http.NewServeMux(),
	}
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
		b.serveLimited(w, r, "proposal", b.proposalBucket, b.proposal)
	})
	b.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if slices.Contains(byoPaths, r.URL.Path) {
			w.Header().Set("Allow", http.MethodPost)
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method-not-allowed"})
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not-found"})
	})
	return b, nil
}

// ServeHTTP implements http.Handler.
func (b *BYO) ServeHTTP(w http.ResponseWriter, r *http.Request) { b.mux.ServeHTTP(w, r) }

func (b *BYO) serve(w http.ResponseWriter, r *http.Request, kind string, fn func(context.Context, []byte) outcome) {
	b.serveLimited(w, r, kind, nil, fn)
}

// serveLimited is serve with an extra route bucket, taken after the content checks and before the global bucket.
func (b *BYO) serveLimited(w http.ResponseWriter, r *http.Request, kind string, route *limiter,
	fn func(context.Context, []byte) outcome) {
	o := b.preflight(r, route)
	if o.code == "" {
		body, err := report.ReadBody(r.Body)
		if err != nil {
			o = fromError(err)
		} else {
			o = fn(r.Context(), body)
		}
	}
	level := slog.LevelDebug
	if o.status == "accepted" {
		level = slog.LevelInfo
	}
	b.logger.Log(context.Background(), level, "byo ingest", "kind", kind, "status", o.status, "code", o.code)
	writeOutcome(w, o)
}

// preflight applies steps 1 and 2, with the route's own bucket, if any, before the global one. A declared oversized
// body is refused before it takes a token; a chunked one is refused by report.ReadBody without being buffered.
func (b *BYO) preflight(r *http.Request, route *limiter) outcome {
	if r.ContentLength > report.MaxRequestBytes {
		return rejected(report.CodePayloadTooLarge)
	}
	if ct := r.Header.Get("Content-Type"); ct != "" {
		if mt, _, err := mime.ParseMediaType(ct); err != nil || mt != "application/json" {
			return rejected(report.CodeMalformed)
		}
	}
	if route != nil {
		if ok, wait := route.allow("all"); !ok {
			return retry(CodeRateLimited, retryAfterSeconds(wait))
		}
	}
	if ok, wait := b.global.allow("all"); !ok {
		return retry(CodeRateLimited, retryAfterSeconds(wait))
	}
	return outcome{}
}

func (b *BYO) allowSigner(addr common.Address) (outcome, bool) {
	if ok, wait := b.signers.allow(addr.Hex()); !ok {
		return retry(CodeRateLimited, retryAfterSeconds(wait)), false
	}
	return outcome{}, true
}

// liveGrant is step 6 for both routes: the indexed vault and grant, read from the follower store without RPC. It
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

func (b *BYO) authorization(ctx context.Context, body []byte) outcome {
	req, err := report.DecodeAuthorizationRequest(body)
	if err != nil {
		return fromError(err)
	}
	if req.ChainID != b.core.cfg.ChainID {
		return rejected(CodeUnsupportedChain)
	}
	va, err := req.Verify()
	if err != nil {
		return fromError(err)
	}
	a := va.Authorization
	if b.house[a.Operator] || b.house[a.Reporter] {
		return rejected(CodeOperatorMismatch)
	}
	if !a.IsRevocation() && a.ExpiresAt <= b.now() {
		return rejected(report.CodeAuthorizationExpired)
	}
	g, o, ok := b.liveGrant(a.Vault, a.GrantID, a.Operator)
	if !ok {
		return o
	}
	// A revoked or expired grant needs no new reporter. authorization-response.v1 has no grant-revoked code.
	if g.Revoked || g.Expiry <= b.now() {
		return rejected(CodeOperatorMismatch)
	}
	if o, ok := b.allowSigner(a.Operator); !ok {
		return o
	}
	return b.core.commitAuthorization(ctx, req, va, func(onChain vault.Grant) outcome {
		if onChain.Revoked || onChain.Invalidated {
			return rejected(CodeOperatorMismatch)
		}
		return outcome{}
	})
}

func (b *BYO) report(ctx context.Context, body []byte) outcome {
	req, err := report.DecodeReportRequest(body)
	if err != nil {
		return fromError(err)
	}
	if req.ChainID != b.core.cfg.ChainID {
		return rejected(CodeUnsupportedChain)
	}
	vr, err := req.Verify()
	if err != nil {
		return fromError(err)
	}
	r := vr.Report
	if b.house[r.Operator] || b.house[r.Reporter] {
		return rejected(CodeOperatorMismatch)
	}
	if !withinSkew(r.IssuedAt, b.core.cfg.Now()) {
		return rejected(CodeClockSkew)
	}
	g, o, ok := b.liveGrant(r.Vault, r.GrantID, r.Operator)
	if !ok {
		return o
	}
	if g.Revoked || g.Expiry <= b.now() {
		return rejected(CodeGrantRevoked)
	}
	if !currentReporter(g, r.Reporter) {
		return rejected(report.CodeReporterNotAuthorized)
	}
	if o, ok := b.allowSigner(r.Reporter); !ok {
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
		if onChain.Revoked || onChain.Invalidated {
			return rejected(CodeGrantRevoked)
		}
		return outcome{}
	})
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
