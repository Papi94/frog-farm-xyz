package api_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/accounts"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/auth"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
)

// fakeOwners answers owner() for the gate tests.
type fakeOwners struct {
	mu    sync.Mutex
	owner common.Address
	err   error
	calls int
}

func (f *fakeOwners) Owner(context.Context, common.Address) (common.Address, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	return f.owner, f.err
}

type gateRig struct {
	*fixture
	h      *api.Handler
	owners *fakeOwners
	now    time.Time
}

func newGateRig(t *testing.T, gates ...string) *gateRig {
	t.Helper()
	f := newFixture(t)
	h := f.read.(*api.Handler)
	g := &gateRig{fixture: f, h: h, owners: &fakeOwners{}, now: time.Unix(1798761900, 0)}
	svc, err := auth.New(auth.Config{
		ChainID: indexertest.VectorChainID, Origins: []string{origin}, Now: func() time.Time { return g.now },
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.SetAuth(svc, g.owners, gates); err != nil {
		t.Fatal(err)
	}
	return g
}

func testKey(t *testing.T, phrase string) (*ecdsa.PrivateKey, common.Address) {
	k, err := crypto.ToECDSA(crypto.Keccak256([]byte(phrase)))
	if err != nil {
		t.Fatal(err)
	}
	return k, crypto.PubkeyToAddress(k.PublicKey)
}

// signIn runs the browser flow against the read handler and returns the session cookie header.
func (g *gateRig) signIn(t *testing.T, key *ecdsa.PrivateKey) string {
	t.Helper()
	rec := g.get(t, auth.PathNonce, "Origin", origin)
	var n auth.NonceResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &n); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("nonce: %d %s", rec.Code, rec.Body)
	}
	m := auth.Message{Domain: "app.frog.example", Address: crypto.PubkeyToAddress(key.PublicKey), Statement: n.Statement,
		URI: origin + "/", Version: "1", ChainID: n.ChainID, Nonce: n.Nonce, IssuedAt: n.IssuedAt, ExpirationTime: n.ExpirationTime}
	sig, _ := crypto.Sign(accounts.TextHash([]byte(m.String())), key)
	sig[64] += 27
	body, _ := json.Marshal(map[string]string{"message": m.String(), "signature": hexutil.Encode(sig)})
	req := httptest.NewRequest(http.MethodPost, auth.PathVerify, bytes.NewReader(body))
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(auth.HeaderAuth, auth.HeaderAuthValue)
	out := httptest.NewRecorder()
	g.read.ServeHTTP(out, req)
	if out.Code != http.StatusOK {
		t.Fatalf("verify: %d %s", out.Code, out.Body)
	}
	c := out.Result().Cookies()[0]
	return c.Name + "=" + c.Value
}

// payloads returns every payloadBase64 value in a JSON body.
func payloads(t *testing.T, body []byte) []string {
	t.Helper()
	var v any
	if err := json.Unmarshal(body, &v); err != nil {
		t.Fatal(err)
	}
	var out []string
	var walk func(any)
	walk = func(x any) {
		switch y := x.(type) {
		case map[string]any:
			for k, val := range y {
				if s, ok := val.(string); ok && k == "payloadBase64" {
					out = append(out, s)
				} else {
					walk(val)
				}
			}
		case []any:
			for _, val := range y {
				walk(val)
			}
		}
	}
	walk(v)
	return out
}

var reportRoutes = []string{vaultPath + "/grants/1/reports", vaultPath + "/heartbeat", vaultPath + "/activity"}

// TestGatesOffByDefault: with sign-in on but no gate, every route answers exactly as without sign-in.
func TestGatesOffByDefault(t *testing.T) {
	plain := newFixture(t)
	g := newGateRig(t)
	for _, p := range append(readPaths(), vaultPath+"/heartbeat", vaultPath+"/activity", vaultPath+"/summary") {
		a, b := plain.get(t, p, "Origin", origin), g.get(t, p, "Origin", origin)
		if a.Code != b.Code || !bytes.Equal(a.Body.Bytes(), b.Body.Bytes()) || b.Header().Get("X-Frogfarm-View") != "" ||
			a.Header().Get("Access-Control-Allow-Credentials") != "" || b.Header().Get("Access-Control-Allow-Credentials") != "true" {
			t.Errorf("%s changed with sign-in on and no gate", p)
		}
	}
	if g.owners.calls != 0 {
		t.Fatal("owner reads without a gate")
	}
}

func TestReportsGateWithholdsPayloads(t *testing.T) {
	g := newGateRig(t, api.GateReports)
	ownerKey, ownerAddr := testKey(t, "gate owner")
	strangerKey, _ := testKey(t, "gate stranger")
	g.owners.owner = ownerAddr
	recordSchema := compile(t, "reports/envelopes/report-record.v1.schema.json")

	full := map[string][]byte{}
	ownerCookie := g.signIn(t, ownerKey)
	for _, p := range reportRoutes {
		rec := g.get(t, p, "Origin", origin, "Cookie", ownerCookie)
		if rec.Code != http.StatusOK || rec.Header().Get("X-Frogfarm-View") != "owner" ||
			rec.Header().Get("Cache-Control") != "private, no-store" || rec.Header().Get("Access-Control-Allow-Credentials") != "true" ||
			!slices.Contains(rec.Header().Values("Vary"), "Cookie") {
			t.Fatalf("owner %s: %d %v", p, rec.Code, rec.Header())
		}
		ps := payloads(t, rec.Body.Bytes())
		if len(ps) == 0 || slices.Contains(ps, "") {
			t.Fatalf("owner %s: payloads %v %s", p, ps, rec.Body)
		}
		full[p] = rec.Body.Bytes()
	}

	strangerCookie := g.signIn(t, strangerKey)
	for name, hdr := range map[string][]string{
		"anonymous": {"Origin", origin},
		"stranger":  {"Origin", origin, "Cookie", strangerCookie},
		"forged":    {"Origin", origin, "Cookie", "__Host-ff_session_8453=not-a-session"},
	} {
		for _, p := range reportRoutes {
			rec := g.get(t, p, hdr...)
			if rec.Code != http.StatusOK || rec.Header().Get("X-Frogfarm-View") != "public" || rec.Header().Get("Cache-Control") != "private, no-cache" {
				t.Fatalf("%s %s: %d %v", name, p, rec.Code, rec.Header())
			}
			ps := payloads(t, rec.Body.Bytes())
			if len(ps) != len(payloads(t, full[p])) {
				t.Fatalf("%s %s: %d records, owner sees %d", name, p, len(ps), len(payloads(t, full[p])))
			}
			for _, s := range ps {
				if s != "" {
					t.Fatalf("%s %s: payload served", name, p)
				}
			}
			// Everything else is the owner's answer: the signed message and signatures stay public.
			if !bytes.Contains(rec.Body.Bytes(), []byte(`"payloadHash"`)) || !bytes.Contains(rec.Body.Bytes(), []byte(`"signature"`)) {
				t.Fatalf("%s %s: the signed envelope was dropped", name, p)
			}
		}
	}
	// A withheld record still matches report-record.v1.
	var page struct {
		Items []json.RawMessage `json:"items"`
	}
	json.Unmarshal(g.get(t, reportRoutes[0]).Body.Bytes(), &page)
	for _, it := range page.Items {
		inst, _ := jsonschema.UnmarshalJSON(bytes.NewReader(it))
		if err := recordSchema.Validate(inst); err != nil {
			t.Fatalf("withheld record: %v", err)
		}
	}
	// The withheld view has its own ETag; the owner's ETag does not match it.
	pub := g.get(t, vaultPath+"/heartbeat")
	own := g.get(t, vaultPath+"/heartbeat", "Cookie", ownerCookie)
	if pub.Header().Get("ETag") == "" || pub.Header().Get("ETag") == own.Header().Get("ETag") {
		t.Fatal("views share an ETag")
	}
	if nm := g.get(t, vaultPath+"/heartbeat", "If-None-Match", pub.Header().Get("ETag")); nm.Code != http.StatusNotModified {
		t.Fatalf("public 304: %d", nm.Code)
	}
	if nm := g.get(t, vaultPath+"/heartbeat", "If-None-Match", own.Header().Get("ETag")); nm.Code != http.StatusOK || len(payloads(t, nm.Body.Bytes())) == 0 {
		t.Fatalf("owner ETag on a public request: %d", nm.Code)
	}
	// An owner check that fails withholds.
	g.owners.err = errors.New("rpc down")
	if rec := g.get(t, reportRoutes[0], "Cookie", ownerCookie); rec.Header().Get("X-Frogfarm-View") != "public" {
		t.Fatal("RPC failure served the owner view")
	}
	g.owners.err = nil
	// A transfer moves the view at once.
	g.owners.owner = crypto.PubkeyToAddress(strangerKey.PublicKey)
	if rec := g.get(t, reportRoutes[0], "Cookie", ownerCookie); rec.Header().Get("X-Frogfarm-View") != "public" {
		t.Fatal("old owner still sees payloads")
	}
	if rec := g.get(t, reportRoutes[0], "Cookie", strangerCookie); rec.Header().Get("X-Frogfarm-View") != "owner" {
		t.Fatal("new owner does not")
	}
	// Errors pass through: unknown vaults cost no owner read.
	calls := g.owners.calls
	if rec := g.get(t, "/v1/vaults/0x00000000000000000000000000000000000000ff/heartbeat", "Cookie", ownerCookie); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown vault: %d", rec.Code)
	}
	if rec := g.get(t, "/v1/vaults/0x12/heartbeat"); rec.Code != http.StatusBadRequest {
		t.Fatalf("bad address: %d", rec.Code)
	}
	if g.owners.calls != calls {
		t.Fatal("owner read for an unknown vault")
	}
	// Anonymous requests never read the owner.
	calls = g.owners.calls
	g.get(t, reportRoutes[0])
	if g.owners.calls != calls {
		t.Fatal("owner read without a session")
	}
	// Ungated routes are unchanged.
	if rec := g.get(t, vaultPath+"/grants/1/authorization"); rec.Header().Get("X-Frogfarm-View") != "" {
		t.Fatal("authorization route gated")
	}
}

func TestProposalsGateDenies(t *testing.T) {
	g := newGateRig(t, api.GateProposals)
	ownerKey, ownerAddr := testKey(t, "gate owner")
	strangerKey, _ := testKey(t, "gate stranger")
	g.owners.owner = ownerAddr
	path := vaultPath + "/proposals"
	code := func(rec *httptest.ResponseRecorder) string {
		var e map[string]string
		json.Unmarshal(rec.Body.Bytes(), &e)
		return e["error"]
	}
	if rec := g.get(t, path, "Origin", origin); rec.Code != http.StatusUnauthorized || code(rec) != "sign-in-required" || strings.Contains(rec.Body.String(), "items") {
		t.Fatalf("anonymous: %d %s", rec.Code, rec.Body)
	}
	stranger := g.signIn(t, strangerKey)
	if rec := g.get(t, path, "Cookie", stranger); rec.Code != http.StatusForbidden || code(rec) != "not-vault-owner" {
		t.Fatalf("stranger: %d %s", rec.Code, rec.Body)
	}
	owner := g.signIn(t, ownerKey)
	if rec := g.get(t, path, "Origin", origin, "Cookie", owner); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items"`) ||
		rec.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("owner: %d %s %v", rec.Code, rec.Body, rec.Header())
	}
	g.owners.err = errors.New("rpc down")
	if rec := g.get(t, path, "Cookie", owner); rec.Code != http.StatusServiceUnavailable || code(rec) != "owner-check-unavailable" {
		t.Fatalf("rpc down: %d %s", rec.Code, rec.Body)
	}
	// The reports gate is off here: report payloads stay public.
	if ps := payloads(t, g.get(t, reportRoutes[0]).Body.Bytes()); len(ps) == 0 || ps[0] == "" {
		t.Fatal("reports withheld without the reports gate")
	}
}

// TestGateTables pins what each gate covers: every pattern is a vault route, none is a route runners and agents read
// without a session, and every pattern is registered.
func TestGateTables(t *testing.T) {
	f := newFixture(t)
	h := f.read.(*api.Handler)
	for g, patterns := range api.GatedPatterns() {
		if !api.ValidGate(g) {
			t.Fatal(g)
		}
		for _, p := range patterns {
			if !strings.HasPrefix(p, "GET /v1/vaults/{vault}/") {
				t.Errorf("%s: %s is not a vault route", g, p)
			}
			if slices.Contains(api.AgentReadable(), p) {
				t.Errorf("%s gates %s, which agents read without a session", g, p)
			}
			concrete := strings.NewReplacer("{vault}", indexertest.VectorVault.Hex(), "{grantId}", "1").Replace(strings.TrimPrefix(p, "GET "))
			got := h.PatternFor(httptest.NewRequest(http.MethodGet, concrete, nil))
			if got != p {
				t.Errorf("%s: %s resolves to %q", g, p, got)
			}
		}
	}
	if len(api.GatedPatterns()[api.GateAgentConfig]) != 0 {
		t.Error("agent-config gates a route; update design.md")
	}
	if err := h.SetAuth(nil, nil, nil); err == nil {
		t.Error("SetAuth without a service")
	}
}

func TestSignInRoutesOnTheReadAPI(t *testing.T) {
	plain := newFixture(t)
	if rec := plain.get(t, auth.PathNonce); rec.Code != http.StatusNotFound {
		t.Fatalf("sign-in routes without auth: %d", rec.Code)
	}
	g := newGateRig(t)
	req := httptest.NewRequest(http.MethodOptions, auth.PathVerify, nil)
	req.Header.Set("Origin", origin)
	req.Header.Set("Access-Control-Request-Method", "POST")
	rec := httptest.NewRecorder()
	g.read.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent || rec.Header().Get("Access-Control-Allow-Credentials") != "true" {
		t.Fatalf("auth preflight %d %v", rec.Code, rec.Header())
	}
	// Only sign-in origins read with credentials.
	if rec := g.get(t, "/v1/status", "Origin", "https://evil.example"); rec.Header().Get("Access-Control-Allow-Credentials") != "" ||
		rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("foreign origin: %v", rec.Header())
	}
	// Writes elsewhere are still refused.
	for _, p := range readPaths() {
		rec := httptest.NewRecorder()
		g.read.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, p, strings.NewReader("{}")))
		if rec.Code != http.StatusMethodNotAllowed {
			t.Errorf("POST %s: %d", p, rec.Code)
		}
	}
}

// encodeAll percent-encodes every byte of s.
func encodeAll(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		fmt.Fprintf(&b, "%%%02X", s[i])
	}
	return b.String()
}

// TestGateAddressEncodings: however the {vault} segment is spelled, a gated route either withholds (the same vault,
// decoded as the mux decodes it), refuses, or does not route; it never serves payloads to a stranger.
func TestGateAddressEncodings(t *testing.T) {
	g := newGateRig(t, api.GateReports, api.GateProposals)
	ownerKey, ownerAddr := testKey(t, "gate owner")
	g.owners.owner = ownerAddr
	owner := g.signIn(t, ownerKey)
	hex := indexertest.VectorVault.Hex()
	lower, upper := strings.ToLower(hex), "0x"+strings.ToUpper(hex[2:])
	cases := []struct {
		vault, suffix string
		want          int // the stranger's status
	}{
		{hex, "/heartbeat", http.StatusOK},
		{lower, "/heartbeat", http.StatusOK},
		{upper, "/activity", http.StatusOK},
		{encodeAll(hex), "/heartbeat", http.StatusOK},
		{"0x" + encodeAll(hex[2:]), "/grants/1/reports", http.StatusOK},
		{"0X" + hex[2:], "/heartbeat", http.StatusBadRequest},
		{hex[2:], "/heartbeat", http.StatusBadRequest},
		{hex + "0", "/heartbeat", http.StatusBadRequest},
		{"0x0" + hex[2:], "/heartbeat", http.StatusBadRequest},
		{hex[:41], "/heartbeat", http.StatusBadRequest},
		{"%20" + hex, "/heartbeat", http.StatusBadRequest},
		{hex + "%20", "/heartbeat", http.StatusBadRequest},
		{hex + "%00", "/heartbeat", http.StatusBadRequest},
		{hex + "%2F", "/heartbeat", http.StatusBadRequest},
		{hex + "%2Fgrants%2F1", "/reports", http.StatusNotFound},
		{hex, "/heartbeat/", http.StatusNotFound},
		{hex, "/grants/1/reports/", http.StatusNotFound},
		{hex, "/grants/01/reports", http.StatusBadRequest},
		{hex, "/proposals", http.StatusUnauthorized},
		{upper, "/proposals", http.StatusUnauthorized},
		{encodeAll(hex), "/proposals", http.StatusUnauthorized},
		{"0X" + hex[2:], "/proposals", http.StatusBadRequest},
	}
	for _, c := range cases {
		path := "/v1/vaults/" + c.vault + c.suffix
		rec := g.get(t, path)
		if rec.Code != c.want {
			t.Errorf("%s: HTTP %d, want %d: %s", path, rec.Code, c.want, rec.Body)
		}
		if rec.Code == http.StatusOK {
			if rec.Header().Get("X-Frogfarm-View") != "public" {
				t.Errorf("%s: served ungated", path)
			}
			for _, p := range payloads(t, rec.Body.Bytes()) {
				if p != "" {
					t.Errorf("%s: payload served to a stranger", path)
				}
			}
			// The owner gets the owner view through the same spelling.
			if own := g.get(t, path, "Cookie", owner); own.Header().Get("X-Frogfarm-View") != "owner" {
				t.Errorf("%s: owner view %q", path, own.Header().Get("X-Frogfarm-View"))
			}
		}
	}
	// Unclean paths resolve to a gated pattern but carry no readable vault segment: refused, with no data.
	for _, path := range []string{"/v1/vaults//" + hex + "/heartbeat", "/v1/vaults/x/../" + hex + "/heartbeat", "/v1/./vaults/" + hex + "/activity"} {
		rec := g.get(t, path)
		if (rec.Code != http.StatusBadRequest && rec.Code != http.StatusMovedPermanently) || strings.Contains(rec.Body.String(), "payloadBase64") {
			t.Errorf("%s: HTTP %d %s", path, rec.Code, rec.Body)
		}
	}
}

// payloadFacts are the payloads the fixture's reports carry, from the owner's view: the base64 text, the raw bytes,
// the member names, and the free-text and numeric values inside.
type payloadFacts struct {
	base64, raw, keys, values []string
}

func collectPayloads(t *testing.T, g *gateRig, ownerCookie string) payloadFacts {
	t.Helper()
	var f payloadFacts
	seen := map[string]bool{}
	add := func(list *[]string, s string) {
		if !seen[s] {
			seen[s] = true
			*list = append(*list, s)
		}
	}
	for _, p := range payloads(t, g.get(t, reportRoutes[0], "Cookie", ownerCookie).Body.Bytes()) {
		b, err := base64.StdEncoding.DecodeString(p)
		if err != nil || len(b) == 0 {
			t.Fatalf("owner payload %q", p)
		}
		add(&f.base64, p)
		add(&f.raw, string(b))
		var v any
		if err := json.Unmarshal(b, &v); err != nil {
			t.Fatal(err)
		}
		var walk func(any)
		walk = func(x any) {
			switch y := x.(type) {
			case map[string]any:
				for k, val := range y {
					add(&f.keys, k)
					walk(val)
				}
			case []any:
				for _, val := range y {
					walk(val)
				}
			case string:
				add(&f.values, y)
			case float64:
				add(&f.values, strconv.FormatFloat(y, 'f', -1, 64))
			}
		}
		walk(v)
	}
	if len(f.raw) < 3 {
		t.Fatalf("fixture has %d payloads", len(f.raw))
	}
	return f
}

// A stranger may see a payload-derived value only as a catalog reason code or plan state, which the activity and
// heartbeat skeletons carry by design (design.md, "What is gated"), or when it is also a chain fact or a signed
// envelope field: an address, hash, or decimal. Everything else inside a payload, such as the strategy and provider
// names, the model, the confidence, and every free-text summary and note, must not appear.
var chainValue = regexp.MustCompile(`^(0x[0-9a-fA-F]+|[0-9]+)$`)

// TestWithheldViewsCarryNoPayloadContent walks every gated response a stranger gets and checks that nothing of any
// payload remains: no base64 text or raw bytes under any member, no payload member name the envelope does not also
// use, and no payload value other than the public skeleton above.
func TestWithheldViewsCarryNoPayloadContent(t *testing.T) {
	g := newGateRig(t, api.GateReports)
	ownerKey, ownerAddr := testKey(t, "gate owner")
	g.owners.owner = ownerAddr
	ownerCookie := g.signIn(t, ownerKey)
	facts := collectPayloads(t, g, ownerCookie)

	// Member names a served record or projection uses for its own fields; a payload key outside this set must never
	// appear in a public body.
	envelope := map[string]bool{"schemaVersion": true, "kind": true, "txHash": true, "grantId": true, "vault": true,
		"operator": true, "reporter": true, "sequence": true, "state": true, "reasonCode": true, "settingsHash": true,
		"amountIn": true, "amountOut": true, "minAmountOut": true, "tokenIn": true, "tokenOut": true, "checks": true,
		"nonce": true, "expiresAt": true}
	paths := append([]string{}, reportRoutes...)
	paths = append(paths, vaultPath+"/activity?limit=1", vaultPath+"/grants/1/reports?offset=1&limit=1")
	var sawHold bool
	for _, p := range paths {
		body := g.get(t, p).Body.Bytes()
		text := string(body)
		for _, b := range facts.base64 {
			if strings.Contains(text, b) {
				t.Errorf("%s: payload base64 served", p)
			}
		}
		for _, r := range facts.raw {
			if strings.Contains(text, r) {
				t.Errorf("%s: raw payload served", p)
			}
		}
		var v any
		if err := json.Unmarshal(body, &v); err != nil {
			t.Fatal(err)
		}
		keys := map[string]bool{}
		values := map[string]bool{}
		skeleton := map[string]bool{}
		var walk func(string, any)
		walk = func(parent string, x any) {
			switch y := x.(type) {
			case map[string]any:
				for k, val := range y {
					keys[k] = true
					walk(k, val)
				}
			case []any:
				for _, val := range y {
					walk(parent, val)
				}
			case string:
				values[y] = true
				// side is the grant's on-chain role (buy or sell), which can equal a payload's choice.
				if parent == "reasonCode" || parent == "state" || parent == "side" {
					skeleton[y] = true
				}
			case float64:
				values[strconv.FormatFloat(y, 'f', -1, 64)] = true
			}
		}
		walk("", v)
		for _, k := range facts.keys {
			if keys[k] && !envelope[k] {
				t.Errorf("%s: payload member %q served", p, k)
			}
		}
		for _, val := range facts.values {
			if values[val] && !chainValue.MatchString(val) && !skeleton[val] {
				t.Errorf("%s: payload value %q served", p, val)
			}
		}
		if values["market-hours"] {
			sawHold = true
		}
	}
	// The free text the fixture's payloads carry, spelled out, so a regression names it.
	for _, s := range []string{"market closed", "submitted after a passing simulation", "jev-1.14.0", "0.82"} {
		found := false
		for _, val := range facts.values {
			found = found || strings.Contains(val, s)
		}
		if !found {
			t.Fatalf("fixture lost %q", s)
		}
		for _, p := range paths {
			if strings.Contains(g.get(t, p).Body.String(), s) {
				t.Errorf("%s serves %q", p, s)
			}
		}
	}
	// The owner's view does carry the payloads, so the walk above is not vacuous.
	if own := g.get(t, reportRoutes[0], "Cookie", ownerCookie).Body.String(); !strings.Contains(own, facts.base64[0]) {
		t.Error("owner view lacks the payload")
	}
	if !sawHold {
		t.Error("no hold reason code in any skeleton; the skeleton assertion did not run")
	}
}
