// Package ingest serves the indexer's private ingest endpoints, POST /v1/ingest/authorizations and
// POST /v1/ingest/reports, and applies the checks in design.md ("Report authenticity").
//
// Handlers never read the request's remote address, never echo request content, and answer only with a status and a
// code from schemas/reports/envelopes/*-response.v1.schema.json. The one exception to "no network identifiers" is the
// BYO listener's per-source bucket, which reads only the configured trusted edge header and keeps an in-memory HMAC
// of it (admission.go).
package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math/big"
	"mime"
	"net/http"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Paths of the ingest endpoints.
const (
	PathAuthorizations = "/v1/ingest/authorizations"
	PathReports        = "/v1/ingest/reports"
)

// Codes the indexer adds to the ones in package report.
const (
	CodeAccepted              = "accepted"
	CodeDuplicate             = "duplicate"
	CodeUnsupportedChain      = "unsupported-chain"
	CodeUnknownVault          = "unknown-vault"
	CodeOperatorMismatch      = "operator-mismatch"
	CodeGrantRevoked          = "grant-revoked"
	CodeStaleNonce            = "stale-nonce"
	CodeClockSkew             = "clock-skew"
	CodeSequenceNotIncreasing = "sequence-not-increasing"
	CodeRateLimited           = "rate-limited"
	CodeUnavailable           = "unavailable"
)

// MaxClockSkew bounds |issuedAt - now|.
const MaxClockSkew = 5 * time.Minute

// unavailableRetry is the retryAfterSeconds for transient failures.
const unavailableRetry = 30

// GrantReader reads a grant on-chain.
type GrantReader interface {
	GetGrant(ctx context.Context, vault common.Address, grantID *big.Int) (vault.Grant, error)
}

// ChainGrants implements GrantReader with eth_call at the latest block.
type ChainGrants struct {
	Caller vault.Caller
}

// GetGrant calls FrogVault.getGrant.
func (c ChainGrants) GetGrant(ctx context.Context, v common.Address, id *big.Int) (vault.Grant, error) {
	return vault.NewClient(c.Caller, v).GetGrant(ctx, id)
}

// Config configures the ingest handlers.
type Config struct {
	ChainID uint64
	// ReporterPerMinute and ReporterBurst rate-limit each verified signer (reporter or, for authorizations,
	// operator).
	ReporterPerMinute int
	ReporterBurst     int
	// GlobalPerMinute and GlobalBurst rate-limit all ingest requests before any decoding.
	GlobalPerMinute int
	GlobalBurst     int
	// ChainTimeout bounds the on-chain getGrant call.
	ChainTimeout time.Duration
	// VerifyConcurrency and RPCConcurrency bound concurrent signature recoveries and getGrant calls. Zero means
	// DefaultVerifyConcurrency and DefaultRPCConcurrency.
	VerifyConcurrency int
	RPCConcurrency    int
	// Metrics receives the outcome counters. Nil means private counters.
	Metrics *Metrics
	// Now is the indexer clock. Nil means time.Now.
	Now func() time.Time
}

// Handler serves the ingest endpoints.
type Handler struct {
	cfg      Config
	st       *store.Store
	grants   GrantReader
	payloads *PayloadValidator
	signers  *limiter
	global   *limiter
	verify   *gate
	rpc      *gate
	metrics  *Metrics
	logger   *slog.Logger
	mux      *http.ServeMux
}

// New returns the ingest handler.
func New(cfg Config, st *store.Store, grants GrantReader, logger *slog.Logger) (*Handler, error) {
	if cfg.ChainID != st.Meta().ChainID {
		return nil, errors.New("ingest: chain ID differs from the store")
	}
	if cfg.ReporterPerMinute <= 0 || cfg.ReporterBurst <= 0 || cfg.GlobalPerMinute <= 0 || cfg.GlobalBurst <= 0 {
		return nil, errors.New("ingest: rate limits must be positive")
	}
	if cfg.ChainTimeout <= 0 {
		cfg.ChainTimeout = 10 * time.Second
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.VerifyConcurrency <= 0 {
		cfg.VerifyConcurrency = DefaultVerifyConcurrency
	}
	if cfg.RPCConcurrency <= 0 {
		cfg.RPCConcurrency = DefaultRPCConcurrency
	}
	if cfg.Metrics == nil {
		cfg.Metrics = NewMetrics()
	}
	pv, err := NewPayloadValidator()
	if err != nil {
		return nil, err
	}
	if logger == nil {
		logger = slog.Default()
	}
	h := &Handler{
		cfg: cfg, st: st, grants: grants, payloads: pv, logger: logger,
		signers: newLimiter(cfg.ReporterPerMinute, cfg.ReporterBurst, 10000, cfg.Now),
		global:  newLimiter(cfg.GlobalPerMinute, cfg.GlobalBurst, 1, cfg.Now),
		verify:  newGate(cfg.VerifyConcurrency, gateWait),
		rpc:     newGate(cfg.RPCConcurrency, gateWait),
		metrics: cfg.Metrics,
		mux:     http.NewServeMux(),
	}
	h.mux.HandleFunc("POST "+PathAuthorizations, func(w http.ResponseWriter, r *http.Request) {
		h.serve(w, r, "authorization", h.authorization)
	})
	h.mux.HandleFunc("POST "+PathReports, func(w http.ResponseWriter, r *http.Request) {
		h.serve(w, r, "report", h.report)
	})
	h.mux.Handle("GET "+PathIngestMetrics, cfg.Metrics)
	h.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == PathAuthorizations || r.URL.Path == PathReports {
			h.metrics.record("house.other", rejected("method-not-allowed"))
			w.Header().Set("Allow", http.MethodPost)
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method-not-allowed"})
			return
		}
		h.metrics.record("house.other", rejected("not-found"))
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not-found"})
	})
	return h, nil
}

// ServeHTTP implements http.Handler.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) { h.mux.ServeHTTP(w, r) }

// outcome is a response: status accepted, rejected, or retry, a code, and for retry the wait.
type outcome struct {
	status     string
	code       string
	retryAfter int
}

func accepted(code string) outcome { return outcome{status: "accepted", code: code} }
func rejected(code string) outcome { return outcome{status: "rejected", code: code} }
func retry(code string, secs int) outcome {
	return outcome{status: "retry", code: code, retryAfter: secs}
}

func fromError(err error) outcome {
	var re *report.Error
	if errors.As(err, &re) {
		return rejected(re.Code)
	}
	var oe outcomeError
	if errors.As(err, &oe) {
		return oe.o
	}
	return retry(CodeUnavailable, unavailableRetry)
}

// outcomeError carries an outcome out of a check that runs under the store lock.
type outcomeError struct{ o outcome }

func (e outcomeError) Error() string { return "ingest: " + e.o.status + " " + e.o.code }

// Retry waits for the storage limits. The agent byte quota is a rolling day, so an agent over it waits the maximum
// retryAfterSeconds; the high-water mark needs an operator, so the wait is long too.
const (
	quotaRetry     = 3600
	storageRetry   = 600
	verifyBusyWait = 1
)

// fromStoreError maps the store's limit errors; anything else goes to fromError.
func fromStoreError(err error) outcome {
	switch {
	case errors.Is(err, store.ErrQuota):
		return retry(CodeRateLimited, quotaRetry)
	case errors.Is(err, store.ErrStorageFull):
		return retry(CodeUnavailable, storageRetry)
	}
	return fromError(err)
}

// verifySig runs fn, a signature recovery, under the verify gate.
func (h *Handler) verifySig(ctx context.Context, fn func() error) (outcome, bool) {
	return h.verifySigMapped(ctx, fn, fromError)
}

// verifySigMapped is verifySig with the error mapping of the caller's package (fromBYOError for proposals).
func (h *Handler) verifySigMapped(ctx context.Context, fn func() error, mapErr func(error) outcome) (outcome, bool) {
	if !h.verify.acquire(ctx) {
		return retry(CodeRateLimited, verifyBusyWait), false
	}
	defer h.verify.release()
	if err := fn(); err != nil {
		return mapErr(err), false
	}
	return outcome{}, true
}

func (h *Handler) serve(w http.ResponseWriter, r *http.Request, kind string, fn func(context.Context, []byte) outcome) {
	o := h.preflight(r)
	if o.code == "" {
		body, err := report.ReadBody(r.Body)
		if err != nil {
			o = fromError(err)
		} else {
			o = fn(r.Context(), body)
		}
	}
	h.metrics.record("house."+kind, o)
	h.logger.Info("ingest", "kind", kind, "status", o.status, "code", o.code)
	writeOutcome(w, o)
}

// writeOutcome writes o as an authorization-response.v1 or report-response.v1 body.
func writeOutcome(w http.ResponseWriter, o outcome) {
	resp := map[string]any{"schemaVersion": report.SchemaVersion, "status": o.status, "code": o.code}
	if o.status == "retry" {
		resp["retryAfterSeconds"] = o.retryAfter
		w.Header().Set("Retry-After", itoa(o.retryAfter))
	}
	writeJSON(w, httpStatus(o), resp)
}

func (h *Handler) preflight(r *http.Request) outcome {
	if ok, wait := h.global.allow("all"); !ok {
		return retry(CodeRateLimited, retryAfterSeconds(wait))
	}
	if r.ContentLength > report.MaxRequestBytes {
		return rejected(report.CodePayloadTooLarge)
	}
	if ct := r.Header.Get("Content-Type"); ct != "" {
		if mt, _, err := mime.ParseMediaType(ct); err != nil || mt != "application/json" {
			return rejected(report.CodeMalformed)
		}
	}
	return outcome{}
}

func (h *Handler) allowSigner(addr common.Address) (outcome, bool) {
	if ok, wait := h.signers.allow(addr.Hex()); !ok {
		return retry(CodeRateLimited, retryAfterSeconds(wait)), false
	}
	return outcome{}, true
}

var errRPCBusy = errors.New("ingest: grant RPC slots are busy")

func (h *Handler) readGrant(ctx context.Context, v common.Address, id *big.Int) (vault.Grant, error) {
	if !h.rpc.acquire(ctx) {
		return vault.Grant{}, errRPCBusy
	}
	defer h.rpc.release()
	ctx, cancel := context.WithTimeout(ctx, h.cfg.ChainTimeout)
	defer cancel()
	return h.grants.GetGrant(ctx, v, id)
}

func (h *Handler) authorization(ctx context.Context, body []byte) outcome {
	req, err := report.DecodeAuthorizationRequest(body)
	if err != nil {
		return fromError(err)
	}
	if req.ChainID != h.cfg.ChainID {
		return rejected(CodeUnsupportedChain)
	}
	claimed, err := req.Authorization.Parse()
	if err != nil {
		return fromError(err)
	}
	if h.st.IsStoredAuthorization(authorizationRecord(req, 0)) {
		return accepted(CodeDuplicate)
	}
	if !claimed.IsRevocation() && claimed.ExpiresAt <= uint64(max(h.cfg.Now().Unix(), 0)) {
		return rejected(report.CodeAuthorizationExpired)
	}
	if !h.st.HasVault(claimed.Vault) {
		return rejected(CodeUnknownVault)
	}
	var va report.VerifiedAuthorization
	if o, ok := h.verifySig(ctx, func() (err error) { va, err = req.Verify(); return err }); !ok {
		return o
	}
	a := va.Authorization
	if o, ok := h.allowSigner(a.Operator); !ok {
		return o
	}
	return h.commitAuthorization(ctx, req, va, nil, store.CommitOptions{})
}

func authorizationRecord(req report.AuthorizationRequest, receivedAt int64) store.AuthorizationRecord {
	return store.AuthorizationRecord{
		ChainID: req.ChainID, Authorization: req.Authorization, Signature: req.Signature, ReceivedAt: receivedAt,
	}
}

func reportRecord(req report.ReportRequest, receivedAt int64) store.ReportRecord {
	return store.ReportRecord{
		SchemaVersion: report.SchemaVersion, ChainID: req.ChainID, Report: req.Report, Signature: req.Signature,
		PayloadBase64: req.PayloadBase64, ReceivedAt: receivedAt,
	}
}

// commitAuthorization reads the grant on-chain, checks its operator and, when onChain is not nil, the rest of the
// grant with onChain, then stores the authorization if its nonce is above the stored one. A new reporter needs a
// grant that is live at receipt; a revocation is always recorded (Codex I2, Gemini I-4). Callers have verified the
// signature and the chain.
func (h *Handler) commitAuthorization(ctx context.Context, req report.AuthorizationRequest, va report.VerifiedAuthorization,
	onChain func(vault.Grant) outcome, opts store.CommitOptions) outcome {
	a := va.Authorization
	rec := authorizationRecord(req, h.cfg.Now().Unix())
	now := uint64(max(rec.ReceivedAt, 0))
	// The authorization itself must be live at receipt; the check under the store lock below repeats it.
	if !a.IsRevocation() && a.ExpiresAt <= now {
		return rejected(report.CodeAuthorizationExpired)
	}
	g, err := h.readGrant(ctx, a.Vault, a.GrantID)
	if err != nil {
		h.logger.Warn("getGrant failed during authorization ingest")
		return retry(CodeUnavailable, unavailableRetry)
	}
	if g.Operator != a.Operator {
		return rejected(CodeOperatorMismatch)
	}
	if !a.IsRevocation() && (g.Revoked || g.Invalidated || g.Expiry <= now) {
		// authorization-response.v1 has no grant-revoked code.
		return rejected(CodeOperatorMismatch)
	}
	if onChain != nil {
		if o := onChain(g); o.code != "" {
			return o
		}
	}
	err = h.st.CommitAuthorizationWith(rec, opts, func(cur *store.Authorization) error {
		if cur != nil && a.Nonce <= cur.Parsed.Nonce {
			return &report.Error{Code: CodeStaleNonce, Detail: "nonce is not above the stored nonce"}
		}
		if !a.IsRevocation() && a.ExpiresAt <= now {
			return &report.Error{Code: report.CodeAuthorizationExpired, Detail: "authorization has expired"}
		}
		return nil
	})
	switch {
	case errors.Is(err, store.ErrDuplicate):
		return accepted(CodeDuplicate)
	case errors.Is(err, store.ErrQuota), errors.Is(err, store.ErrStorageFull):
		return fromStoreError(err)
	case err != nil:
		if report.CodeOf(err) == "" {
			h.logger.Error("store commit failed for an authorization")
		}
		return fromError(err)
	}
	return accepted(CodeAccepted)
}

func (h *Handler) report(ctx context.Context, body []byte) outcome {
	req, err := report.DecodeReportRequest(body)
	if err != nil {
		return fromError(err)
	}
	if req.ChainID != h.cfg.ChainID {
		return rejected(CodeUnsupportedChain)
	}
	claimed, err := req.Report.Parse()
	if err != nil {
		return fromError(err)
	}
	if h.st.IsDuplicateReport(reportRecord(req, 0)) {
		return accepted(CodeDuplicate)
	}
	if !h.st.HasVault(claimed.Vault) {
		return rejected(CodeUnknownVault)
	}
	var vr report.VerifiedReport
	if o, ok := h.verifySig(ctx, func() (err error) { vr, err = req.Verify(); return err }); !ok {
		return o
	}
	r := vr.Report
	if o, ok := h.allowSigner(r.Reporter); !ok {
		return o
	}
	if err := h.payloads.Validate(r.Kind, vr.Payload); err != nil {
		return fromError(err)
	}
	return h.commitReport(ctx, req, vr, nil, store.CommitOptions{})
}

// commitReport answers a stored resubmission with duplicate, reads the grant on-chain, checks its operator and, when
// onChain is not nil, the rest of the grant with onChain, then the clock, and stores the report if the stored
// authorization covers it and its sequence increases within the authorization's epoch. Callers have verified the
// signature, the chain, and the payload.
//
// Expiry and revocation are judged at receipt, with the indexer's clock, never the signed issuedAt (Codex I2): the
// grant must be unrevoked (on-chain or indexed) and unexpired, and the current authorization unexpired, when the
// report arrives. The trusted receive time is stored with the record.
func (h *Handler) commitReport(ctx context.Context, req report.ReportRequest, vr report.VerifiedReport,
	onChain func(vault.Grant) outcome, opts store.CommitOptions) outcome {
	r := vr.Report
	rec := reportRecord(req, h.cfg.Now().Unix())
	if h.st.IsDuplicateReport(rec) {
		return accepted(CodeDuplicate)
	}
	g, err := h.readGrant(ctx, r.Vault, r.GrantID)
	if err != nil {
		h.logger.Warn("getGrant failed during report ingest")
		return retry(CodeUnavailable, unavailableRetry)
	}
	if g.Operator != r.Operator {
		return rejected(CodeOperatorMismatch)
	}
	if onChain != nil {
		if o := onChain(g); o.code != "" {
			return o
		}
	}
	now := uint64(max(rec.ReceivedAt, 0))
	if g.Revoked || g.Invalidated || g.Expiry <= now {
		return rejected(CodeGrantRevoked)
	}
	if !withinSkew(r.IssuedAt, h.cfg.Now()) {
		return rejected(CodeClockSkew)
	}
	err = h.st.CommitReportWith(rec, opts, func(c store.ReportContext) error {
		if err := covered(vr, c.Current, now); err != nil {
			return err
		}
		if c.Grant != nil && (c.Grant.Revoked || c.Grant.Expiry <= now) {
			return &report.Error{Code: CodeGrantRevoked, Detail: "the grant is revoked or expired"}
		}
		return ordered(r, c)
	})
	switch {
	case errors.Is(err, store.ErrDuplicate):
		return accepted(CodeDuplicate)
	case errors.Is(err, store.ErrQuota), errors.Is(err, store.ErrStorageFull):
		return fromStoreError(err)
	case err != nil:
		if report.CodeOf(err) == "" {
			h.logger.Error("store commit failed for a report")
		}
		return fromError(err)
	}
	return accepted(CodeAccepted)
}

// withinSkew reports whether issuedAt is within MaxClockSkew of now.
func withinSkew(issuedAt uint64, now time.Time) bool {
	skew := uint64(MaxClockSkew / time.Second)
	n := uint64(max(now.Unix(), 0))
	if issuedAt >= n {
		return issuedAt-n <= skew
	}
	return n-issuedAt <= skew
}

// ordered is the stream order rule (Codex I7). The report's epoch is the current authorization's nonce. Within an
// epoch the sequence strictly increases; a new operator-signed authorization starts a new epoch, so a reporter that
// pushed the sequence to 2^64-1 cannot end the stream for good: the operator signs a new authorization (an auditable
// record in the log) and its reporter starts again. issuedAt never goes backwards across the whole stream, and it is
// within MaxClockSkew of the receive time, so it cannot be pinned. Replay stays closed: an exact stored copy is a
// duplicate in any epoch, and a report must be covered by the current authorization.
func ordered(r report.Report, c store.ReportContext) error {
	if c.LastInEpoch != nil && r.Sequence <= c.LastInEpoch.Parsed.Sequence {
		return &report.Error{Code: CodeSequenceNotIncreasing, Detail: "sequence did not increase in this authorization epoch"}
	}
	if c.Last != nil && r.IssuedAt < c.Last.Parsed.IssuedAt {
		return &report.Error{Code: CodeSequenceNotIncreasing, Detail: "issuedAt went backwards"}
	}
	return nil
}

// covered checks the stored highest-nonce authorization against the report, as design.md specifies: it must name
// the report's reporter, its signature must recover to the operator over the authorization rebuilt from the
// report's chain, vault, grant, operator, and reporter, issuedAt must not be after expiresAt, and the authorization
// must not have expired by now, the receive time. The store then records that authorization with the report.
func covered(vr report.VerifiedReport, cur *store.Authorization, now uint64) error {
	if cur == nil {
		return &report.Error{Code: report.CodeReporterNotAuthorized, Detail: "no authorization is stored"}
	}
	if !cur.Parsed.IsRevocation() && cur.Parsed.ExpiresAt <= now {
		return &report.Error{Code: report.CodeAuthorizationExpired, Detail: "the authorization expired before receipt"}
	}
	sig, err := report.ParseSignature(cur.Record.Signature)
	if err != nil {
		return &report.Error{Code: report.CodeReporterNotAuthorized, Detail: "stored authorization is unusable"}
	}
	va := report.VerifiedAuthorization{ChainID: cur.Record.ChainID, Authorization: cur.Parsed, Signature: sig}
	if err := report.Covers(va, vr); err != nil {
		return err
	}
	r := vr.Report
	rebuilt := report.Authorization{
		Vault: r.Vault, GrantID: r.GrantID, Operator: r.Operator, Reporter: r.Reporter,
		Nonce: cur.Parsed.Nonce, ExpiresAt: cur.Parsed.ExpiresAt,
	}
	if err := report.VerifyAuthorization(vr.ChainID, rebuilt, sig); err != nil {
		return &report.Error{Code: report.CodeReporterNotAuthorized, Detail: "stored authorization does not verify"}
	}
	return nil
}

func httpStatus(o outcome) int {
	switch o.status {
	case "accepted":
		return http.StatusOK
	case "retry":
		if o.code == CodeRateLimited {
			return http.StatusTooManyRequests
		}
		return http.StatusServiceUnavailable
	}
	switch o.code {
	case report.CodePayloadTooLarge:
		return http.StatusRequestEntityTooLarge
	case CodeUnknownVault:
		return http.StatusNotFound
	case report.CodeBadSignature, report.CodeSignerMismatch, report.CodeReporterNotAuthorized,
		report.CodeAuthorizationExpired, CodeOperatorMismatch, CodeGrantRevoked:
		return http.StatusForbidden
	case CodeStaleNonce, CodeSequenceNotIncreasing:
		return http.StatusConflict
	case CodeQuotaExceeded:
		return http.StatusTooManyRequests
	}
	return http.StatusBadRequest
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}
