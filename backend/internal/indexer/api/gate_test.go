package api_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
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
	// PR #67's proposals list, stood in for until it lands.
	h.HandleForTest("GET /v1/vaults/{vault}/proposals", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"items":[{"headline":"private"}],"nextCursor":null}` + "\n"))
	})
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
	if rec := g.get(t, path, "Origin", origin); rec.Code != http.StatusUnauthorized || code(rec) != "sign-in-required" || strings.Contains(rec.Body.String(), "private") {
		t.Fatalf("anonymous: %d %s", rec.Code, rec.Body)
	}
	stranger := g.signIn(t, strangerKey)
	if rec := g.get(t, path, "Cookie", stranger); rec.Code != http.StatusForbidden || code(rec) != "not-vault-owner" {
		t.Fatalf("stranger: %d %s", rec.Code, rec.Body)
	}
	owner := g.signIn(t, ownerKey)
	if rec := g.get(t, path, "Origin", origin, "Cookie", owner); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "private") ||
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
// without a session, and every pattern except PR #67's proposals list is registered on main.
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
			if got != p && p != "GET /v1/vaults/{vault}/proposals" {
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
