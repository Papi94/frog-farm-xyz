package drip

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/units"
)

// API paths.
const (
	PathDrip   = "/v1/drip"
	PathStatus = "/v1/drip/status"
)

// maxBody bounds a POST body.
const maxBody = 8 << 10

// Handler serves the drip API with CORS for the configured origins.
type Handler struct {
	s       *Service
	origins map[string]bool
}

// Handler returns the HTTP API.
func (s *Service) Handler() *Handler {
	h := &Handler{s: s, origins: map[string]bool{}}
	for _, o := range s.cfg.CORSOrigins {
		h.origins[o] = true
	}
	return h
}

// ServeHTTP implements http.Handler.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	hdr := w.Header()
	hdr.Add("Vary", "Origin")
	hdr.Set("X-Content-Type-Options", "nosniff")
	hdr.Set("Referrer-Policy", "no-referrer")
	hdr.Set("Cache-Control", "no-store")
	origin := r.Header.Get("Origin")
	allowed := origin != "" && h.origins[origin]
	if allowed {
		hdr.Set("Access-Control-Allow-Origin", origin)
		hdr.Set("Access-Control-Expose-Headers", "Retry-After")
	}
	var method string
	switch r.URL.Path {
	case PathDrip:
		method = http.MethodPost
	case PathStatus:
		method = http.MethodGet
	default:
		writeErr(w, 404, "not-found", "no such endpoint", 0)
		return
	}
	if r.Method == http.MethodOptions {
		if allowed && r.Header.Get("Access-Control-Request-Method") == method {
			hdr.Set("Access-Control-Allow-Methods", method)
			hdr.Set("Access-Control-Allow-Headers", "Content-Type")
			hdr.Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		writeErr(w, 403, "cors-not-allowed", "origin not allowed", 0)
		return
	}
	if origin != "" && !allowed {
		writeErr(w, 403, "cors-not-allowed", "origin not allowed", 0)
		return
	}
	if r.Method != method {
		hdr.Set("Allow", method+", OPTIONS")
		writeErr(w, 405, "method-not-allowed", "use "+method, 0)
		return
	}
	if method == http.MethodPost {
		h.drip(w, r)
	} else {
		h.status(w, r)
	}
}

// ClientIP is CF-Connecting-IP when the config trusts Cloudflare, else the TCP peer.
func (h *Handler) clientIP(r *http.Request) string {
	if h.s.cfg.TrustCFIP {
		if ip := net.ParseIP(strings.TrimSpace(r.Header.Get("CF-Connecting-IP"))); ip != nil {
			return ip.String()
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

type dripRequest struct {
	Address        string `json:"address"`
	TurnstileToken string `json:"turnstileToken"`
	IdempotencyKey string `json:"idempotencyKey,omitempty"`
}

func (h *Handler) drip(w http.ResponseWriter, r *http.Request) {
	ct := r.Header.Get("Content-Type")
	if ct != "" && !strings.HasPrefix(strings.ToLower(ct), "application/json") {
		writeErr(w, 415, "bad-request", "send Content-Type: application/json", 0)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
	if err != nil || len(body) > maxBody {
		writeErr(w, 400, "bad-request", "body too large or unreadable", 0)
		return
	}
	var req dripRequest
	dec := json.NewDecoder(strings.NewReader(string(body)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || dec.More() {
		writeErr(w, 400, "bad-request", "body must be {\"address\", \"turnstileToken\", optional \"idempotencyKey\"}", 0)
		return
	}
	rec, replay, err := h.s.Drip(r.Context(), Request{
		Address: strings.TrimSpace(req.Address), TurnstileToken: req.TurnstileToken,
		IdempotencyKey: req.IdempotencyKey, ClientIP: h.clientIP(r),
	})
	var ref *Refusal
	if errors.As(err, &ref) {
		writeRefusal(w, h.s, ref)
		return
	}
	if err != nil {
		writeErr(w, 500, "internal", "unexpected error", 0)
		return
	}
	if replay {
		w.Header().Set("Idempotent-Replay", "true")
	}
	status := http.StatusOK
	switch rec.Status {
	case StatusPending:
		status = http.StatusAccepted
	case StatusFailed:
		v := h.s.view(rec)
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "drip-failed", "message": "the transfers could not be sent; nothing was paid, so you can try again", "drip": v})
		return
	case StatusUnknown:
		v := h.s.view(rec)
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "drip-unknown", "message": "the transfers could not be confirmed and may still have arrived; check the links. This address can try again after the cooldown", "drip": v, "nextEligibleAt": v.NextEligibleAt})
		return
	case StatusReverted:
		v := h.s.view(rec)
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "drip-reverted", "message": "the transfers reverted on chain; nothing was paid. This address can try again after the cooldown", "drip": v, "nextEligibleAt": v.NextEligibleAt})
		return
	}
	writeJSON(w, status, h.s.view(rec))
}

func (h *Handler) status(w http.ResponseWriter, r *http.Request) {
	var addr *common.Address
	if q := strings.TrimSpace(r.URL.Query().Get("address")); q != "" {
		a, err := ParseAddress(q)
		if err != nil {
			writeErr(w, 400, "invalid-address", err.Error(), 0)
			return
		}
		addr = &a
	}
	st := h.s.Status(r.Context(), addr, h.clientIP(r))
	cfg := h.s.cfg
	out := statusView{
		Enabled: st.Enabled, Reason: st.Reason, ChainID: cfg.ChainID,
		CooldownSeconds: int64(cfg.AddressCooldown / time.Second), Amounts: h.s.amounts(),
		TurnstileSiteKey: cfg.Turnstile.SiteKey,
	}
	if addr != nil {
		hex := addr.Hex()
		out.Address = &hex
		el := st.Eligible
		out.Eligible = &el
		out.EligibleReason = st.EligibleReason
		if !st.NextEligibleAt.IsZero() {
			t := st.NextEligibleAt.UTC().Truncate(time.Second)
			out.NextEligibleAt = &t
		}
		if st.LastDrip != nil {
			v := h.s.view(st.LastDrip)
			out.LastDrip = &v
		}
	}
	writeJSON(w, 200, out)
}

// AmountView is one asset a drip pays.
type AmountView struct {
	Asset     string `json:"asset"`
	Token     string `json:"contract,omitempty"`
	Amount    string `json:"amount"`
	RawAmount string `json:"rawAmount"`
	Decimals  uint8  `json:"decimals"`
}

// TransferView is one transfer of a drip.
type TransferView struct {
	AmountView
	Status string `json:"status"`
	// TxHash is the transaction that settled the transfer, or for a pending or unknown one the latest it signed.
	TxHash      string `json:"txHash,omitempty"`
	HashscanURL string `json:"hashscanUrl,omitempty"`
	// Signed lists every transaction ever signed for the transfer, oldest first, when there was more than one or the
	// transfer is unknown: any of them may be the one that executed.
	Signed []SignedTx `json:"signed,omitempty"`
}

// SignedTx is one signature of a transfer.
type SignedTx struct {
	TxHash      string `json:"txHash"`
	HashscanURL string `json:"hashscanUrl,omitempty"`
}

// DripView is a drip as the API returns it.
type DripView struct {
	ID             string         `json:"id"`
	Status         string         `json:"status"`
	Address        string         `json:"address"`
	NewAccount     bool           `json:"newAccount"`
	CreatedAt      time.Time      `json:"createdAt"`
	NextEligibleAt time.Time      `json:"nextEligibleAt"`
	Transfers      []TransferView `json:"transfers"`
}

type statusView struct {
	Enabled          bool         `json:"enabled"`
	Reason           string       `json:"reason,omitempty"`
	ChainID          uint64       `json:"chainId"`
	CooldownSeconds  int64        `json:"cooldownSeconds"`
	Amounts          []AmountView `json:"amounts"`
	TurnstileSiteKey string       `json:"turnstileSiteKey,omitempty"`
	Address          *string      `json:"address,omitempty"`
	Eligible         *bool        `json:"eligible,omitempty"`
	EligibleReason   string       `json:"eligibleReason,omitempty"`
	NextEligibleAt   *time.Time   `json:"nextEligibleAt,omitempty"`
	LastDrip         *DripView    `json:"lastDrip,omitempty"`
}

func (s *Service) amounts() []AmountView {
	out := []AmountView{{Asset: s.cfg.NativeSymbol, Amount: units.Format(s.cfg.NativeAmount, nativeDecimals),
		RawAmount: s.cfg.NativeAmount.String(), Decimals: nativeDecimals}}
	for _, t := range s.cfg.Tokens {
		out = append(out, AmountView{Asset: t.Symbol, Token: t.Address.Hex(), Amount: units.Format(t.Amount, t.Decimals),
			RawAmount: t.Amount.String(), Decimals: t.Decimals})
	}
	return out
}

func (s *Service) view(rec *Record) DripView {
	v := DripView{ID: rec.ID, Status: rec.Status, Address: rec.Address.Hex(), NewAccount: rec.NewAccount,
		CreatedAt: rec.CreatedAt.UTC().Truncate(time.Second), NextEligibleAt: rec.CreatedAt.Add(s.cfg.AddressCooldown).UTC().Truncate(time.Second),
		Transfers: []TransferView{}}
	if !rec.counts() {
		v.NextEligibleAt = v.CreatedAt
	}
	for _, l := range rec.Legs {
		t := TransferView{AmountView: AmountView{Asset: l.Asset, Amount: units.Format(l.Amount, l.Decimals), RawAmount: l.Amount.String(), Decimals: l.Decimals},
			Status: l.Status, TxHash: l.TxHash}
		if l.Token != nil {
			t.Token = l.Token.Hex()
		}
		all := l.hashes()
		if t.TxHash == "" && len(all) > 0 && l.Status != LegConfirmed && l.Status != LegReverted {
			t.TxHash = all[len(all)-1] // dropped, then unknown or waiting to be signed again: show the latest signature
		}
		t.HashscanURL = s.explorer(t.TxHash)
		if len(all) > 1 || (l.Status == LegUnknown && len(all) > 0) {
			for _, h := range all {
				t.Signed = append(t.Signed, SignedTx{TxHash: h, HashscanURL: s.explorer(h)})
			}
		}
		v.Transfers = append(v.Transfers, t)
	}
	return v
}

func (s *Service) explorer(hash string) string {
	if hash == "" || s.cfg.ExplorerTxURL == "" {
		return ""
	}
	return s.cfg.ExplorerTxURL + hash
}

func writeRefusal(w http.ResponseWriter, s *Service, r *Refusal) {
	body := map[string]any{"error": r.Code, "message": r.Message}
	if r.RetryAfter > 0 {
		secs := int64(math.Ceil(r.RetryAfter.Seconds()))
		w.Header().Set("Retry-After", strconv.FormatInt(secs, 10))
		body["retryAfterSeconds"] = secs
	}
	if !r.NextEligibleAt.IsZero() {
		body["nextEligibleAt"] = r.NextEligibleAt.UTC().Truncate(time.Second)
	}
	if r.Drip != nil {
		body["drip"] = s.view(r.Drip)
	}
	writeJSON(w, r.HTTPStatus, body)
}

func writeErr(w http.ResponseWriter, status int, code, msg string, retry time.Duration) {
	writeRefusal(w, nil, &Refusal{HTTPStatus: status, Code: code, Message: msg, RetryAfter: retry})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
