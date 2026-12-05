// Package api serves the indexer's public read API for the web UI. Its only write endpoints are the optional sign-in
// routes under /v1/auth/ (SetAuth), which change nothing but sessions; any other method than GET, HEAD, or a CORS
// preflight OPTIONS is refused before routing.
//
// Responses are built only from chain facts and stored signed reports. Nothing in them comes from another request's
// connection, so the read API never exposes a report sender's network address.
package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/auth"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// Pagination limits.
const (
	DefaultLimit = 50
	MaxLimit     = 200
)

// MaxFillGrants is the most grant IDs one fills request may list.
const MaxFillGrants = 16

// Handler serves the read API.
type Handler struct {
	st      *store.Store
	origins map[string]bool
	mux     *http.ServeMux
	now     func() time.Time
	// summary configures /summary and /history (SetSummaryConfig).
	summary           store.SummaryConfig
	verifiedSummaries verifiedSummaryCache
	// auth, owners, and gated are set by SetAuth (gate.go). Nil auth means no sign-in routes and nothing gated.
	auth   *auth.Service
	owners OwnerSource
	gated  map[string]gateMode
}

// New returns the read API. corsOrigins is the exact list of browser origins allowed to read it.
func New(st *store.Store, corsOrigins []string) (*Handler, error) {
	h := &Handler{st: st, origins: map[string]bool{}, mux: http.NewServeMux(), now: time.Now}
	for _, o := range corsOrigins {
		if err := ValidateOrigin(o); err != nil {
			return nil, err
		}
		h.origins[o] = true
	}
	h.mux.HandleFunc("GET /v1/status", h.status)
	h.mux.HandleFunc("GET /v1/owners/{owner}/vaults", h.vaultsByOwner)
	h.mux.HandleFunc("GET /v1/operators/{operator}/vaults", h.vaultsByOperator)
	h.mux.HandleFunc("GET /v1/vaults/{vault}", h.vault)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/tokens", h.tokens)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/grants", h.grants)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/grants/{grantId}", h.grant)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/grants/{grantId}/authorization", h.authorization)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/grants/{grantId}/reports", h.reports)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/executions", h.executions)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/fills", h.fills)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/owner-calls", h.ownerCalls)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/settings", h.settings)
	h.registerPlanRoutes()
	h.registerSummaryRoutes()
	h.mux.HandleFunc("GET /v1/vaults/{vault}/proposals", h.proposals)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/adapters", h.adapters)
	h.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { fail(w, http.StatusNotFound, "not-found") })
	return h, nil
}

var originPattern = regexp.MustCompile(`^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$`)

// ValidateOrigin accepts a scheme://host[:port] browser origin. Wildcards are not allowed.
func ValidateOrigin(o string) error {
	if !originPattern.MatchString(o) {
		return errors.New("CORS origin must be scheme://host[:port] without a path or wildcard")
	}
	u, err := url.Parse(o)
	if err != nil || u.Host == "" {
		return errors.New("CORS origin is not a valid URL")
	}
	if u.Scheme == "http" && u.Hostname() != "localhost" && u.Hostname() != "127.0.0.1" {
		return errors.New("CORS origin must use https except for localhost")
	}
	return nil
}

// ServeHTTP applies CORS and the method allowlist, then routes.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	hdr := w.Header()
	hdr.Add("Vary", "Origin")
	hdr.Set("X-Content-Type-Options", "nosniff")
	hdr.Set("Referrer-Policy", "no-referrer")
	if h.auth != nil && strings.HasPrefix(r.URL.Path, auth.PathPrefix) {
		h.auth.ServeHTTP(w, r)
		return
	}
	origin := r.Header.Get("Origin")
	allowed := origin != "" && h.origins[origin]
	if allowed {
		hdr.Set("Access-Control-Allow-Origin", origin)
		// A sign-in origin may read with credentials anywhere, so the web app can send its session cookie on every
		// read once signed in, whichever routes are gated.
		if h.auth != nil && h.auth.AllowedOrigin(origin) {
			hdr.Set("Access-Control-Allow-Credentials", "true")
		}
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		if mode := h.gateFor(r); mode != 0 {
			h.serveGated(w, r, mode)
			return
		}
		h.mux.ServeHTTP(w, r)
	case http.MethodOptions:
		if allowed && r.Header.Get("Access-Control-Request-Method") == http.MethodGet {
			hdr.Set("Access-Control-Allow-Methods", "GET")
			hdr.Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		fail(w, http.StatusForbidden, "cors-not-allowed")
	default:
		hdr.Set("Allow", "GET, HEAD, OPTIONS")
		fail(w, http.StatusMethodNotAllowed, "method-not-allowed")
	}
}

// list is a paginated response. NextOffset is null on the last page.
type list[T any] struct {
	Items      []T  `json:"items"`
	Total      int  `json:"total"`
	NextOffset *int `json:"nextOffset"`
}

func page[T any](items []T, total int, p store.Page) list[T] {
	l := list[T]{Items: items, Total: total}
	if next := p.Offset + len(items); next < total && len(items) > 0 {
		l.NextOffset = &next
	}
	return l
}

func (h *Handler) status(w http.ResponseWriter, r *http.Request) {
	ok(w, h.st.Status())
}

func (h *Handler) vaultsByOwner(w http.ResponseWriter, r *http.Request) {
	owner, good := address(w, r.PathValue("owner"))
	if !good {
		return
	}
	p, good := ownerPagination(w, r)
	if !good {
		return
	}
	items, total, next := h.st.VaultsByOwner(owner, p)
	ok(w, cursorList[store.Vault]{Items: items, Total: total, NextCursor: next})
}

// SetClock replaces the clock that ?active=true compares grant expiries with. For tests.
func (h *Handler) SetClock(now func() time.Time) { h.now = now }

// vaultsByOperator serves the vaults that gave an operator grants, each with only that operator's grants, paged by
// creation-index cursor like the owner list. With active=true it keeps only grants that are not revoked and have not
// expired by the server's clock, and only vaults that still have one: the hosted Farmhand runner's discovery list.
// It is advisory; the runner re-reads every grant and the settings on-chain before it trades.
func (h *Handler) vaultsByOperator(w http.ResponseWriter, r *http.Request) {
	op, good := address(w, r.PathValue("operator"))
	if !good {
		return
	}
	p, good := ownerPagination(w, r)
	if !good {
		return
	}
	var activeAt uint64
	switch q := r.URL.Query(); q.Get("active") {
	case "":
		if q.Has("active") {
			fail(w, http.StatusBadRequest, "bad-active")
			return
		}
	case "true":
		activeAt = uint64(h.now().Unix())
	case "false":
	default:
		fail(w, http.StatusBadRequest, "bad-active")
		return
	}
	items, total, next := h.st.VaultsByOperator(op, activeAt, p)
	ok(w, cursorList[store.OperatorVault]{Items: items, Total: total, NextCursor: next})
}

// cursorList is a page of a list that is not append-only. NextCursor is null on the last page.
type cursorList[T any] struct {
	Items      []T  `json:"items"`
	Total      int  `json:"total"`
	NextCursor *int `json:"nextCursor"`
}

// ownerPagination reads cursor and limit. Offsets are refused, because an owner's list shifts when a vault is
// transferred and an offset would then skip or repeat vaults.
func ownerPagination(w http.ResponseWriter, r *http.Request) (store.OwnerPage, bool) {
	q := r.URL.Query()
	if q.Has("offset") {
		fail(w, http.StatusBadRequest, "bad-offset")
		return store.OwnerPage{}, false
	}
	p, good := pagination(w, r)
	if !good {
		return store.OwnerPage{}, false
	}
	op := store.OwnerPage{Limit: p.Limit}
	if s := q.Get("cursor"); q.Has("cursor") {
		n, err := strconv.Atoi(s)
		if err != nil || n < 0 || n > 1<<30 || strings.HasPrefix(s, "+") {
			fail(w, http.StatusBadRequest, "bad-cursor")
			return op, false
		}
		op.From = n
	}
	return op, true
}

func (h *Handler) vault(w http.ResponseWriter, r *http.Request) {
	v, good := address(w, r.PathValue("vault"))
	if !good {
		return
	}
	info, found := h.st.Vault(v)
	if !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	ok(w, info)
}

func (h *Handler) tokens(w http.ResponseWriter, r *http.Request) {
	v, p, good := vaultAndPage(w, r)
	if !good {
		return
	}
	items, total, found := h.st.Tokens(v, p)
	if !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	ok(w, page(items, total, p))
}

func (h *Handler) grants(w http.ResponseWriter, r *http.Request) {
	v, p, good := vaultAndPage(w, r)
	if !good {
		return
	}
	items, total, found := h.st.Grants(v, p)
	if !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	ok(w, page(items, total, p))
}

func (h *Handler) grantView(w http.ResponseWriter, r *http.Request) (store.GrantView, bool) {
	v, good := address(w, r.PathValue("vault"))
	if !good {
		return store.GrantView{}, false
	}
	id, good := grantID(w, r.PathValue("grantId"))
	if !good {
		return store.GrantView{}, false
	}
	g, found := h.st.Grant(v, id)
	if !found {
		fail(w, http.StatusNotFound, "unknown-grant")
		return store.GrantView{}, false
	}
	return g, true
}

func (h *Handler) grant(w http.ResponseWriter, r *http.Request) {
	if g, good := h.grantView(w, r); good {
		ok(w, g)
	}
}

func (h *Handler) authorization(w http.ResponseWriter, r *http.Request) {
	g, good := h.grantView(w, r)
	if !good {
		return
	}
	if g.CurrentAuthorization == nil {
		fail(w, http.StatusNotFound, "no-authorization")
		return
	}
	ok(w, g.CurrentAuthorization)
}

func (h *Handler) reports(w http.ResponseWriter, r *http.Request) {
	v, p, good := vaultAndPage(w, r)
	if !good {
		return
	}
	id, good := grantID(w, r.PathValue("grantId"))
	if !good {
		return
	}
	if _, found := h.st.Vault(v); !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	// The same answer as the single-grant endpoint, so a client can tell an unknown grant from one without reports.
	if _, found := h.st.Grant(v, id); !found {
		fail(w, http.StatusNotFound, "unknown-grant")
		return
	}
	items, total := h.st.Reports(v, id, p)
	ok(w, page(items, total, p))
}

func (h *Handler) executions(w http.ResponseWriter, r *http.Request) {
	v, p, good := vaultAndPage(w, r)
	if !good {
		return
	}
	id := ""
	if q := r.URL.Query(); q.Has("grantId") {
		if id, good = grantID(w, q.Get("grantId")); !good {
			return
		}
	}
	items, total, found := h.st.Executions(v, id, p)
	if !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	ok(w, page(items, total, p))
}

// fills serves a grant set's fills on one vault as a costbasis.Ledger: GET /v1/vaults/{vault}/fills?grants=1,2. A
// Farmhand runner reconciles its own book against the sums, count, and fingerprint before a take-profit sell, and
// the UI lists the fills behind a cost basis. grants is required: 1 to MaxFillGrants distinct canonical decimal
// uint256 IDs separated by commas. The ledger lists them sorted ascending by value. Every fill is returned, unpaged,
// because the fingerprint covers all of them.
func (h *Handler) fills(w http.ResponseWriter, r *http.Request) {
	v, good := address(w, r.PathValue("vault"))
	if !good {
		return
	}
	ids, good := fillGrants(r.URL.Query()["grants"])
	if !good {
		fail(w, http.StatusBadRequest, "bad-grants")
		return
	}
	q := r.URL.Query()
	list := q.Get("fills")
	if len(q["fills"]) > 1 || (q.Has("fills") && list != "none" && list != "page") {
		fail(w, http.StatusBadRequest, "bad-fills")
		return
	}
	var p store.Page
	if list != "none" {
		if p, good = pagination(w, r); !good {
			return
		}
	} else if q.Has("offset") || q.Has("limit") {
		fail(w, http.StatusBadRequest, "bad-fills")
		return
	}
	l, found := h.st.Fills(v, ids)
	if !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	// The totals always cover every fill. The list is one page (fills=page, the default) or empty (fills=none), so a
	// long history never makes the answer unbounded.
	if list == "none" {
		l.Fills = []costbasis.LedgerFill{}
	} else {
		l.Fills, _ = window(l.Fills, p)
		if next := p.Offset + len(l.Fills); next < l.Count && len(l.Fills) > 0 {
			l.NextOffset = &next
		}
	}
	ok(w, l)
}

// window returns the page p of items.
func window[T any](items []T, p store.Page) ([]T, int) {
	if p.Offset >= len(items) {
		return []T{}, len(items)
	}
	end := min(p.Offset+p.Limit, len(items))
	return items[p.Offset:end], len(items)
}

var canonicalUint = regexp.MustCompile(`^(0|[1-9][0-9]{0,77})$`)

var maxUint256 = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 256), big.NewInt(1))

// fillGrants validates the grants parameter: present once, 1 to MaxFillGrants comma-separated IDs, each a canonical
// decimal that fits uint256, with no duplicates.
func fillGrants(vals []string) ([]string, bool) {
	if len(vals) != 1 || vals[0] == "" {
		return nil, false
	}
	ids := strings.Split(vals[0], ",")
	if len(ids) > MaxFillGrants {
		return nil, false
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if !canonicalUint.MatchString(id) || seen[id] {
			return nil, false
		}
		if n, _ := new(big.Int).SetString(id, 10); n.Cmp(maxUint256) > 0 {
			return nil, false
		}
		seen[id] = true
	}
	return ids, true
}

func (h *Handler) ownerCalls(w http.ResponseWriter, r *http.Request) {
	v, p, good := vaultAndPage(w, r)
	if !good {
		return
	}
	items, total, found := h.st.OwnerCalls(v, p)
	if !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	ok(w, page(items, total, p))
}

// settings serves the vault's Farmhand settings: the latest valid record per Farmhand and every settings
// transaction in chain order, each with its settingsHash, transaction, block, and status or error code. Settings come
// only from owner transactions on the chain; there is no write endpoint.
//
// The history is paged with offset and limit like the other lists; the default page is the first 50 records. Each
// record carries its index, so a runner can read only the records after the current one.
func (h *Handler) settings(w http.ResponseWriter, r *http.Request) {
	v, p, good := vaultAndPage(w, r)
	if !good {
		return
	}
	vs, found := h.st.Settings(v, p)
	if !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	ok(w, vs)
}

func vaultAndPage(w http.ResponseWriter, r *http.Request) (common.Address, store.Page, bool) {
	v, good := address(w, r.PathValue("vault"))
	if !good {
		return common.Address{}, store.Page{}, false
	}
	p, good := pagination(w, r)
	return v, p, good
}

var hexAddress = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)

func address(w http.ResponseWriter, s string) (common.Address, bool) {
	if !hexAddress.MatchString(s) {
		fail(w, http.StatusBadRequest, "bad-address")
		return common.Address{}, false
	}
	return common.HexToAddress(s), true
}

var decimalID = regexp.MustCompile(`^[1-9][0-9]{0,77}$`)

func grantID(w http.ResponseWriter, s string) (string, bool) {
	if !decimalID.MatchString(s) {
		fail(w, http.StatusBadRequest, "bad-grant-id")
		return "", false
	}
	return s, true
}

func pagination(w http.ResponseWriter, r *http.Request) (store.Page, bool) {
	q := r.URL.Query()
	p := store.Page{Limit: DefaultLimit}
	if s := q.Get("offset"); q.Has("offset") {
		n, err := strconv.Atoi(s)
		if err != nil || n < 0 || n > 1<<30 || strings.HasPrefix(s, "+") {
			fail(w, http.StatusBadRequest, "bad-offset")
			return p, false
		}
		p.Offset = n
	}
	if s := q.Get("limit"); q.Has("limit") {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > MaxLimit || strings.HasPrefix(s, "+") {
			fail(w, http.StatusBadRequest, "bad-limit")
			return p, false
		}
		p.Limit = n
	}
	return p, true
}

func ok(w http.ResponseWriter, v any) {
	w.Header().Set("Cache-Control", "no-cache")
	writeJSON(w, http.StatusOK, v)
}

func fail(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, status, map[string]string{"error": code})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// ---------------------------------------------------------------------------------------------------------------
// Plan reads (PLAN 2.7, B3): GET /v1/vaults/{vault}/heartbeat and /activity. Both send Cache-Control: no-cache and a
// strong ETag over the exact body, and answer a matching If-None-Match with 304. B5 adds /summary and /history in
// its own block below this one.
// ---------------------------------------------------------------------------------------------------------------

func (h *Handler) registerPlanRoutes() {
	h.mux.HandleFunc("GET /v1/vaults/{vault}/heartbeat", h.heartbeat)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/activity", h.activity)
}

// heartbeat serves the vault's plan liveness, the newest signed report per plan grant, and the latest execution
// (heartbeat.v1). The browser polls it every 2 s after a hire and every 5 s while visible.
func (h *Handler) heartbeat(w http.ResponseWriter, r *http.Request) {
	v, good := address(w, r.PathValue("vault"))
	if !good {
		return
	}
	hb, found := h.st.Heartbeat(v, uint64(max(h.now().Unix(), 0)))
	if !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	okETag(w, r, hb)
}

// activity serves one page of the vault's grouped activity, newest first (activity.v1). limit defaults to 30 and is
// at most 100; cursor is the previous page's nextCursor.
func (h *Handler) activity(w http.ResponseWriter, r *http.Request) {
	v, good := address(w, r.PathValue("vault"))
	if !good {
		return
	}
	q := r.URL.Query()
	if q.Has("offset") {
		fail(w, http.StatusBadRequest, "bad-offset")
		return
	}
	limit := store.ActivityDefaultLimit
	if s := q.Get("limit"); q.Has("limit") {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > store.ActivityMaxLimit || strings.HasPrefix(s, "+") {
			fail(w, http.StatusBadRequest, "bad-limit")
			return
		}
		limit = n
	}
	cursor := q.Get("cursor")
	if q.Has("cursor") && cursor == "" {
		fail(w, http.StatusBadRequest, "bad-cursor")
		return
	}
	page, found, err := h.st.Activity(v, cursor, limit)
	if err != nil {
		fail(w, http.StatusBadRequest, "bad-cursor")
		return
	}
	if !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	okETag(w, r, page)
}

// okETag writes v with a strong ETag over its JSON body, or 304 Not Modified when If-None-Match names that ETag.
func okETag(w http.ResponseWriter, r *http.Request, v any) {
	body, err := encodeETag(v)
	if err != nil {
		fail(w, http.StatusInternalServerError, "internal")
		return
	}
	body.write(w, r)
}

type etagBody struct {
	data []byte
	tag  string
}

func encodeETag(v any) (etagBody, error) {
	body, err := json.Marshal(v)
	if err != nil {
		return etagBody{}, err
	}
	body = append(body, '\n')
	sum := sha256.Sum256(body)
	etag := `"` + hex.EncodeToString(sum[:16]) + `"`
	return etagBody{data: body, tag: etag}, nil
}

func (body etagBody) write(w http.ResponseWriter, r *http.Request) {
	hdr := w.Header()
	hdr.Set("Cache-Control", "no-cache")
	hdr.Set("ETag", body.tag)
	if etagMatch(r.Header.Get("If-None-Match"), body.tag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	hdr.Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body.data)
}

// etagMatch implements If-None-Match's weak comparison against a list of entity tags or "*".
func etagMatch(header, etag string) bool {
	for _, t := range strings.Split(header, ",") {
		t = strings.TrimSpace(t)
		if t == "*" || strings.TrimPrefix(t, "W/") == etag {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------------------------------------------------------
// Money reads (PLAN 2.7, B5): GET /v1/vaults/{vault}/summary and /history. Like the plan reads they send
// Cache-Control: no-cache and a strong ETag over the exact body, and answer a matching If-None-Match with 304. The
// summary's body changes only with the indexed block, a stored report, a new Chainlink round, or a plan state edge,
// so a poll every 15 s is mostly 304s.
// ---------------------------------------------------------------------------------------------------------------

// SetSummaryConfig sets the chain facts and head reads the summary and history use. Call it before serving.
func (h *Handler) SetSummaryConfig(c store.SummaryConfig) { h.summary = c }

func (h *Handler) registerSummaryRoutes() {
	h.mux.HandleFunc("GET /v1/vaults/{vault}/summary", h.vaultSummary)
	h.mux.HandleFunc("GET /v1/vaults/{vault}/history", h.vaultHistory)
}

// vaultSummary serves the vault's money, its plan with the plan's own book, earlier plans, and any overlap
// (summary.v1).
func (h *Handler) vaultSummary(w http.ResponseWriter, r *http.Request) {
	v, good := address(w, r.PathValue("vault"))
	if !good {
		return
	}
	if r.URL.Query().Get("verify") == "1" {
		h.vaultVerifiedSummary(w, r, v)
		return
	}
	cfg := h.summary
	cfg.IncludeVerification = false
	sum, found, err := h.st.Summary(r.Context(), v, uint64(max(h.now().Unix(), 0)), cfg)
	switch {
	case !found:
		fail(w, http.StatusNotFound, "unknown-vault")
	case err != nil:
		fail(w, http.StatusInternalServerError, "internal")
	default:
		okETag(w, r, sum)
	}
}

// vaultHistory serves the vault's value over range=24h|7d|30d|all (default 7d): at most 240 points and the event
// markers (history.v1).
func (h *Handler) vaultHistory(w http.ResponseWriter, r *http.Request) {
	v, good := address(w, r.PathValue("vault"))
	if !good {
		return
	}
	rng := store.Range7d
	if q := r.URL.Query(); q.Has("range") {
		if len(q["range"]) != 1 || !store.ValidRange(q.Get("range")) {
			fail(w, http.StatusBadRequest, "bad-range")
			return
		}
		rng = q.Get("range")
	}
	hist, found, err := h.st.History(r.Context(), v, rng, uint64(max(h.now().Unix(), 0)), h.summary)
	switch {
	case !found:
		fail(w, http.StatusNotFound, "unknown-vault")
	case err != nil:
		fail(w, http.StatusInternalServerError, "internal")
	default:
		okETag(w, r, hist)
	}
}

// proposals serves the vault's BYO agent proposals, newest first (proposals.v1): status=pending (the default) or all,
// limit up to store.ProposalMaxLimit, and cursor from the previous page. Like the plan reads it sends a strong ETag
// and answers a matching If-None-Match with 304; the inbox polls it every 15 s.
func (h *Handler) proposals(w http.ResponseWriter, r *http.Request) {
	v, good := address(w, r.PathValue("vault"))
	if !good {
		return
	}
	q := r.URL.Query()
	pendingOnly := true
	if q.Has("status") {
		switch {
		case len(q["status"]) == 1 && q.Get("status") == "pending":
		case len(q["status"]) == 1 && q.Get("status") == "all":
			pendingOnly = false
		default:
			fail(w, http.StatusBadRequest, "bad-status")
			return
		}
	}
	if q.Has("offset") {
		fail(w, http.StatusBadRequest, "bad-offset")
		return
	}
	limit := store.ProposalDefaultLimit
	if s := q.Get("limit"); q.Has("limit") {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > store.ProposalMaxLimit || strings.HasPrefix(s, "+") {
			fail(w, http.StatusBadRequest, "bad-limit")
			return
		}
		limit = n
	}
	cursor := q.Get("cursor")
	if q.Has("cursor") && cursor == "" {
		fail(w, http.StatusBadRequest, "bad-cursor")
		return
	}
	page, found, err := h.st.Proposals(v, pendingOnly, uint64(max(h.now().Unix(), 0)), cursor, limit)
	switch {
	case !found:
		fail(w, http.StatusNotFound, "unknown-vault")
	case err != nil:
		fail(w, http.StatusBadRequest, "bad-cursor")
	default:
		okETag(w, r, page)
	}
}

// adapters serves the adapters the vault has enabled with the indexer's codehash watch (adapters.v1). It sends a
// strong ETag and answers a matching If-None-Match with 304.
func (h *Handler) adapters(w http.ResponseWriter, r *http.Request) {
	v, good := address(w, r.PathValue("vault"))
	if !good {
		return
	}
	page, found := h.st.Adapters(v)
	if !found {
		fail(w, http.StatusNotFound, "unknown-vault")
		return
	}
	okETag(w, r, page)
}
