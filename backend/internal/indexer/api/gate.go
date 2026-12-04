package api

// Owner-only data (design.md, "Sign in with your wallet"). The read API stays public by default. Each name listed
// in the config's auth.gate turns on gating for a fixed set of routes:
//
//   - redact: everyone gets the same answer, but unless the request carries a session for the vault's current
//     owner, every "payloadBase64" member is served as "" (withheld). The signed message, its signature, and the
//     authorization stay, so anyone can still check that a signed report exists; only its content is private.
//   - deny: without an owner session the answer is 401 sign-in-required or 403 not-vault-owner.
//
// Ownership is FrogVault.owner() at the latest block, cached briefly (auth.OwnerCache). On-chain facts stay public:
// a gate never covers a route built only from chain data.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/auth"
)

// Gate names for auth.gate.
const (
	// GateReports withholds report payloads (the decision detail and journal) on every route that embeds report
	// records.
	GateReports = "reports"
	// GateProposals restricts the BYO proposals inbox (GET /v1/vaults/{vault}/proposals) to the owner.
	GateProposals = "proposals"
	// GateAgentConfig is reserved for off-chain agent configuration. There is none on main today: Farmhand settings
	// are owner transactions (public on-chain), and the reporter authorization is needed by runners and verifiers
	// without a session (see agentReadable). Listing it is accepted and gates nothing.
	GateAgentConfig = "agent-config"
)

type gateMode int

const (
	gateRedact gateMode = iota + 1
	gateDeny
)

// gateRoutes maps each gate to the mux patterns it covers. Every pattern starts with GET /v1/vaults/{vault}/.
var gateRoutes = map[string]map[string]gateMode{
	GateReports: {
		"GET /v1/vaults/{vault}/grants/{grantId}/reports": gateRedact,
		"GET /v1/vaults/{vault}/heartbeat":                gateRedact,
		"GET /v1/vaults/{vault}/activity":                 gateRedact,
	},
	GateProposals: {
		"GET /v1/vaults/{vault}/proposals": gateDeny,
	},
	GateAgentConfig: {},
}

// agentReadable lists routes that hosted runners and agents read without a session, which no gate may cover:
// runners discover their vaults, re-verify settings, reuse reporter authorizations, and reconcile fills before they
// trade. Agents authenticate with EIP-712 signatures and never hold a cookie.
var agentReadable = []string{
	"GET /v1/status",
	"GET /v1/operators/{operator}/vaults",
	"GET /v1/vaults/{vault}/settings",
	"GET /v1/vaults/{vault}/grants/{grantId}/authorization",
	"GET /v1/vaults/{vault}/fills",
	"GET /v1/vaults/{vault}/executions",
	"GET /v1/vaults/{vault}/summary",
}

// GateNames lists the accepted auth.gate values.
func GateNames() []string {
	names := make([]string, 0, len(gateRoutes))
	for n := range gateRoutes {
		names = append(names, n)
	}
	slices.Sort(names)
	return names
}

// ValidGate reports whether name is an accepted auth.gate value.
func ValidGate(name string) bool {
	_, ok := gateRoutes[name]
	return ok
}

// OwnerSource returns a vault's current owner.
type OwnerSource interface {
	Owner(ctx context.Context, vault common.Address) (common.Address, error)
}

// SetAuth serves the sign-in endpoints from svc and gates the routes of the named gates. Call it before serving.
// Every sign-in origin must also be a CORS origin.
func (h *Handler) SetAuth(svc *auth.Service, owners OwnerSource, gates []string) error {
	if svc == nil || owners == nil {
		return errors.New("api: sign-in needs a service and an owner source")
	}
	gated := map[string]gateMode{}
	for _, g := range gates {
		routes, ok := gateRoutes[g]
		if !ok {
			return fmt.Errorf("api: unknown gate %q", g)
		}
		for p, m := range routes {
			gated[p] = m
		}
	}
	h.auth, h.owners, h.gated = svc, owners, gated
	return nil
}

// gateFor returns the gate mode of the route r would be served by, or 0.
func (h *Handler) gateFor(r *http.Request) gateMode {
	if len(h.gated) == 0 {
		return 0
	}
	_, pattern := h.mux.Handler(r)
	return h.gated[pattern]
}

// viewerOwns reports whether the request's session belongs to v's current owner. Requests without a session, and
// vaults the indexer does not know, cost no RPC call.
func (h *Handler) viewerOwns(r *http.Request, v common.Address) (bool, bool, error) {
	sess, ok := h.auth.SessionFrom(r)
	if !ok || sess.ChainID != h.st.Meta().ChainID {
		return false, false, nil
	}
	if !h.st.HasVault(v) {
		return true, false, nil
	}
	owner, err := h.owners.Owner(r.Context(), v)
	if err != nil {
		return true, false, err
	}
	return true, owner == sess.Address, nil
}

// pathVault returns the {vault} segment of a /v1/vaults/{vault}/... request, decoded the way ServeMux matches it:
// the escaped path split on "/", each segment unescaped. So the gate sees exactly the value the routed handler would
// see as r.PathValue("vault"), however the client encoded it.
func pathVault(r *http.Request) (common.Address, bool) {
	segs := strings.Split(r.URL.EscapedPath(), "/")
	if len(segs) < 5 || segs[0] != "" {
		return common.Address{}, false
	}
	var dec [4]string
	for i := 1; i < 4; i++ {
		s, err := url.PathUnescape(segs[i])
		if err != nil {
			return common.Address{}, false
		}
		dec[i] = s
	}
	if dec[1] != "v1" || dec[2] != "vaults" || !hexAddress.MatchString(dec[3]) {
		return common.Address{}, false
	}
	return common.HexToAddress(dec[3]), true
}

// serveGated serves a gated route. The handler's answer is buffered so a withheld view gets its own ETag and an
// If-None-Match is checked against what this viewer is actually sent.
func (h *Handler) serveGated(w http.ResponseWriter, r *http.Request, mode gateMode) {
	hdr := w.Header()
	hdr.Add("Vary", "Cookie")
	hdr.Set("Access-Control-Expose-Headers", "X-Frogfarm-View")
	// Every gated pattern is /v1/vaults/{vault}/...; a vault segment the gate cannot read is refused here, never
	// handed to the ungated handler.
	v, good := pathVault(r)
	if !good {
		fail(w, http.StatusBadRequest, "bad-address")
		return
	}
	signedIn, owns, err := h.viewerOwns(r, v)
	if mode == gateDeny && h.st.HasVault(v) && !owns {
		switch {
		case !signedIn:
			fail(w, http.StatusUnauthorized, "sign-in-required")
		case err != nil:
			fail(w, http.StatusServiceUnavailable, "owner-check-unavailable")
		default:
			fail(w, http.StatusForbidden, "not-vault-owner")
		}
		return
	}
	inner := r.Clone(r.Context())
	inner.Header.Del("If-None-Match")
	c := &capture{hdr: http.Header{}}
	h.mux.ServeHTTP(c, inner)
	body := c.buf.Bytes()
	if c.status == http.StatusOK && !owns {
		if body, err = redactPayloads(body); err != nil {
			fail(w, http.StatusInternalServerError, "internal")
			return
		}
	}
	for k, vals := range c.hdr {
		hdr[k] = vals
	}
	view := "public"
	if owns {
		view = "owner"
	}
	hdr.Set("X-Frogfarm-View", view)
	if c.status != http.StatusOK {
		w.WriteHeader(c.status)
		_, _ = w.Write(body)
		return
	}
	// Owner data is never stored by a browser or an edge cache; the withheld view may be revalidated by ETag.
	if owns {
		hdr.Set("Cache-Control", "private, no-store")
	} else {
		hdr.Set("Cache-Control", "private, no-cache")
	}
	if hdr.Get("ETag") != "" {
		sum := sha256.Sum256(body)
		etag := `"` + hex.EncodeToString(sum[:16]) + `"`
		hdr.Set("ETag", etag)
		if etagMatch(r.Header.Get("If-None-Match"), etag) {
			hdr.Del("Content-Type")
			w.WriteHeader(http.StatusNotModified)
			return
		}
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

// capture buffers a handler's answer.
type capture struct {
	hdr    http.Header
	status int
	buf    bytes.Buffer
}

func (c *capture) Header() http.Header { return c.hdr }

func (c *capture) WriteHeader(status int) {
	if c.status == 0 {
		c.status = status
	}
}

func (c *capture) Write(b []byte) (int, error) {
	if c.status == 0 {
		c.status = http.StatusOK
	}
	return c.buf.Write(b)
}

// redactPayloads replaces the value of every "payloadBase64" string member, at any depth, with "". It matches by
// member name rather than by Go type, so a report record embedded in a new projection is withheld too.
func redactPayloads(body []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	withhold(v)
	out, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return append(out, '\n'), nil
}

func withhold(v any) {
	switch x := v.(type) {
	case map[string]any:
		for k, val := range x {
			if _, isString := val.(string); isString && k == "payloadBase64" {
				x[k] = ""
				continue
			}
			withhold(val)
		}
	case []any:
		for _, val := range x {
			withhold(val)
		}
	}
}
