// Package ingest serves the indexer's private ingest endpoints, POST /v1/ingest/authorizations and
// POST /v1/ingest/reports, and applies the checks in design.md ("Report authenticity").
//
// Handlers never read the request's remote address or forwarding headers, never echo request content, and answer
// only with a status and a code from schemas/reports/envelopes/*-response.v1.schema.json.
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
		mux:     http.NewServeMux(),
	}
	h.mux.HandleFunc("POST "+PathAuthorizations, func(w http.ResponseWriter, r *http.Request) {
		h.serve(w, r, "authorization", h.authorization)
	})
	h.mux.HandleFunc("POST "+PathReports, func(w http.ResponseWriter, r *http.Request) {
		h.serve(w, r, "report", h.report)
	})
	h.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == PathAuthorizations || r.URL.Path == PathReports {
			w.Header().Set("Allow", http.MethodPost)
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method-not-allowed"})
			return
		}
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
	return retry(CodeUnavailable, unavailableRetry)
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

func (h *Handler) readGrant(ctx context.Context, v common.Address, id *big.Int) (vault.Grant, error) {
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
	va, err := req.Verify()
	if err != nil {
		return fromError(err)
	}
	a := va.Authorization
	if o, ok := h.allowSigner(a.Operator); !ok {
		return o
	}
	if !h.st.HasVault(a.Vault) {
		return rejected(CodeUnknownVault)
	}
	return h.commitAuthorization(ctx, req, va, nil)
}

// commitAuthorization reads the grant on-chain, checks its operator and, when onChain is not nil, the rest of the
// grant with onChain, then stores the authorization if its nonce is above the stored one. Callers have verified the
// signature and the chain.
func (h *Handler) commitAuthorization(ctx context.Context, req report.AuthorizationRequest, va report.VerifiedAuthorization,
	onChain func(vault.Grant) outcome) outcome {
	a := va.Authorization
	rec := store.AuthorizationRecord{
		ChainID:       req.ChainID,
		Authorization: req.Authorization,
		Signature:     req.Signature,
		ReceivedAt:    h.cfg.Now().Unix(),
	}
	g, err := h.readGrant(ctx, a.Vault, a.GrantID)
	if err != nil {
		h.logger.Warn("getGrant failed during authorization ingest")
		return retry(CodeUnavailable, unavailableRetry)
	}
	if g.Operator != a.Operator {
		return rejected(CodeOperatorMismatch)
	}
	if onChain != nil {
		if o := onChain(g); o.code != "" {
			return o
		}
	}
	now := uint64(h.cfg.Now().Unix())
	err = h.st.CommitAuthorization(rec, func(cur *store.Authorization) error {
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
	vr, err := req.Verify()
	if err != nil {
		return fromError(err)
	}
	r := vr.Report
	if o, ok := h.allowSigner(r.Reporter); !ok {
		return o
	}
	if err := h.payloads.Validate(r.Kind, vr.Payload); err != nil {
		return fromError(err)
	}
	if !h.st.HasVault(r.Vault) {
		return rejected(CodeUnknownVault)
	}
	return h.commitReport(ctx, req, vr, nil)
}

// commitReport answers a stored resubmission with duplicate, reads the grant on-chain, checks its operator and, when
// onChain is not nil, the rest of the grant with onChain, then the clock, and stores the report if the stored
// authorization covers it and its sequence increases. Callers have verified the signature, the chain, and the
// payload.
func (h *Handler) commitReport(ctx context.Context, req report.ReportRequest, vr report.VerifiedReport,
	onChain func(vault.Grant) outcome) outcome {
	r := vr.Report
	rec := store.ReportRecord{
		SchemaVersion: report.SchemaVersion,
		ChainID:       req.ChainID,
		Report:        req.Report,
		Signature:     req.Signature,
		PayloadBase64: req.PayloadBase64,
		ReceivedAt:    h.cfg.Now().Unix(),
	}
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
	if !withinSkew(r.IssuedAt, h.cfg.Now()) {
		return rejected(CodeClockSkew)
	}
	err = h.st.CommitReport(rec, func(c store.ReportContext) error {
		if err := covered(vr, c.Current); err != nil {
			return err
		}
		if (g.Revoked || g.Invalidated) && (c.Grant == nil || !c.Grant.Revoked) {
			// Revoked on-chain, but the follower has not confirmed the revocation block yet, so its time is unknown.
			return errRevocationPending
		}
		if c.Grant != nil && c.Grant.Revoked && r.IssuedAt >= c.Grant.RevokedAt {
			return &report.Error{Code: CodeGrantRevoked, Detail: "the grant was revoked before issuedAt"}
		}
		if c.Last != nil && (r.Sequence <= c.Last.Parsed.Sequence || r.IssuedAt < c.Last.Parsed.IssuedAt) {
			return &report.Error{Code: CodeSequenceNotIncreasing, Detail: "sequence or issuedAt went backwards"}
		}
		return nil
	})
	switch {
	case errors.Is(err, store.ErrDuplicate):
		return accepted(CodeDuplicate)
	case errors.Is(err, errRevocationPending):
		return retry(CodeUnavailable, unavailableRetry)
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

var errRevocationPending = errors.New("ingest: revocation not yet indexed")

// covered checks the stored highest-nonce authorization against the report, as design.md specifies: it must name
// the report's reporter, its signature must recover to the operator over the authorization rebuilt from the
// report's chain, vault, grant, operator, and reporter, and issuedAt must not be after expiresAt. The store then
// records that authorization with the report.
func covered(vr report.VerifiedReport, cur *store.Authorization) error {
	if cur == nil {
		return &report.Error{Code: report.CodeReporterNotAuthorized, Detail: "no authorization is stored"}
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
