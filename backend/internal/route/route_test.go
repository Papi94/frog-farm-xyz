package route

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

var (
	usdc     = common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
	nvdac    = common.HexToAddress("0xb20000000000000000000078ee7ce2fE4908108C")
	weth     = common.HexToAddress("0x4200000000000000000000000000000000000006")
	vaultA   = common.HexToAddress("0x1000000000000000000000000000000000000001")
	buyPath  = common.FromHex("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913000bb8b20000000000000000000078ee7ce2fe4908108c")
	sellPath = common.FromHex("0xb20000000000000000000078ee7ce2fe4908108c000bb8833589fcd6edb6e08f4c7c32d4f71b54bda02913")
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestParseClassicV3Fixture(t *testing.T) {
	q, err := ParseQuote(fixture(t, "quote-classic-v3.json"))
	if err != nil {
		t.Fatal(err)
	}
	p, err := V3Path(q, usdc, nvdac)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(p, buyPath) {
		t.Fatalf("path %x, want %x", p, buyPath)
	}
	if q.AmountOut().Cmp(big.NewInt(13702144)) != 0 {
		t.Fatalf("advisory amount %s", q.AmountOut())
	}
	// The same quote does not connect the reverse pair.
	if _, err := V3Path(q, nvdac, usdc); err == nil {
		t.Fatal("reverse pair accepted")
	}
}

func TestRejectsNonClassicAndV4(t *testing.T) {
	if _, err := ParseQuote(fixture(t, "quote-dutch-v2.json")); !errors.Is(err, ErrNotClassic) {
		t.Fatalf("dutch: %v", err)
	}
	q, err := ParseQuote(fixture(t, "quote-classic-v4.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := V3Path(q, usdc, nvdac); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("v4: %v", err)
	}
}

func hop(in, out common.Address, fee string) Hop {
	return Hop{Type: "v3-pool", TokenIn: Token{in.Hex()}, TokenOut: Token{out.Hex()}, Fee: json.RawMessage(fee)}
}

func TestV3PathValidation(t *testing.T) {
	multi := Quote{Routing: "CLASSIC", Quote: &QuoteBody{Route: [][]Hop{{hop(usdc, weth, `"500"`), hop(weth, nvdac, `3000`)}}}}
	p, err := V3Path(multi, usdc, nvdac)
	if err != nil || len(p) != 20+2*23 || !V3PathConnects(p, usdc, nvdac) {
		t.Fatalf("multi-hop: %x %v", p, err)
	}
	bad := map[string]Quote{
		"split route":  {Quote: &QuoteBody{Route: [][]Hop{{hop(usdc, nvdac, `"3000"`)}, {hop(usdc, nvdac, `"500"`)}}}},
		"gap in path":  {Quote: &QuoteBody{Route: [][]Hop{{hop(usdc, weth, `"500"`), hop(usdc, nvdac, `"3000"`)}}}},
		"zero fee":     {Quote: &QuoteBody{Route: [][]Hop{{hop(usdc, nvdac, `"0"`)}}}},
		"fee overflow": {Quote: &QuoteBody{Route: [][]Hop{{hop(usdc, nvdac, `"16777216"`)}}}},
		"wrong end":    {Quote: &QuoteBody{Route: [][]Hop{{hop(usdc, weth, `"500"`)}}}},
		"v2 hop":       {Quote: &QuoteBody{Route: [][]Hop{{{Type: "v2-pool", TokenIn: Token{usdc.Hex()}, TokenOut: Token{nvdac.Hex()}}}}}},
		"too many hops": {Quote: &QuoteBody{Route: [][]Hop{{hop(usdc, weth, `"500"`), hop(weth, usdc, `"500"`),
			hop(usdc, weth, `"500"`), hop(weth, usdc, `"500"`), hop(usdc, nvdac, `"500"`)}}}},
		"empty": {Quote: &QuoteBody{}},
	}
	for name, q := range bad {
		if _, err := V3Path(q, usdc, nvdac); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

type fakeQuoter struct {
	q   Quote
	err error
}

func (f fakeQuoter) Quote(context.Context, QuoteRequest) (Quote, error) { return f.q, f.err }

func TestResolverFallsBackToStatic(t *testing.T) {
	static := []Static{{TokenIn: usdc, TokenOut: nvdac, Encoding: EncodingV3Path, Path: buyPath}, {TokenIn: nvdac, TokenOut: usdc, Encoding: EncodingV3Path, Path: sellPath}}
	r := &Resolver{ChainID: 8453, Static: static}
	c, notes := r.Candidates(context.Background(), usdc, nvdac, big.NewInt(1), vaultA)
	if len(c) != 1 || c[0].Source != SourceStatic || !bytes.Equal(c[0].Path, buyPath) || len(notes) == 0 {
		t.Fatalf("no-key candidates %+v %v", c, notes)
	}

	v4, _ := ParseQuote(fixture(t, "quote-classic-v4.json"))
	r.API = fakeQuoter{q: v4}
	c, _ = r.Candidates(context.Background(), usdc, nvdac, big.NewInt(1), vaultA)
	if len(c) != 1 || c[0].Source != SourceStatic {
		t.Fatalf("v4 quote should fall back to static: %+v", c)
	}

	v3, _ := ParseQuote(fixture(t, "quote-classic-v3.json"))
	r.API = fakeQuoter{q: v3}
	c, _ = r.Candidates(context.Background(), usdc, nvdac, big.NewInt(1), vaultA)
	if len(c) != 1 || c[0].Source != SourceUniswapAPI {
		t.Fatalf("identical API and static paths should dedupe to the API candidate: %+v", c)
	}

	r.API = fakeQuoter{err: errors.New("boom")}
	c, notes = r.Candidates(context.Background(), usdc, nvdac, big.NewInt(1), vaultA)
	if len(c) != 1 || c[0].Source != SourceStatic || !strings.Contains(strings.Join(notes, ";"), "boom") {
		t.Fatalf("API error should fall back: %+v %v", c, notes)
	}
}

func TestUniswapClientQuoteOnly(t *testing.T) {
	key := strings.Repeat("un", 12)
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.Path)
		if r.Header.Get("x-api-key") != key {
			t.Error("missing api key header")
		}
		var body map[string]any
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &body)
		if body["type"] != "EXACT_INPUT" || body["swapper"] != vaultA.Hex() || body["tokenInChainId"] != float64(8453) {
			t.Errorf("unexpected body %s", b)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(fixture(t, "quote-classic-v3.json"))
	}))
	defer srv.Close()
	c, err := NewUniswap(srv.URL, redact.NewSecret(key), time.Second, nil)
	if err != nil {
		t.Fatal(err)
	}
	q, err := c.Quote(context.Background(), QuoteRequest{ChainID: 8453, TokenIn: usdc, TokenOut: nvdac, Amount: big.NewInt(25_000_000), Swapper: vaultA})
	if err != nil {
		t.Fatal(err)
	}
	if q.Routing != "CLASSIC" || len(paths) != 1 || paths[0] != "/v1/quote" {
		t.Fatalf("routing %q paths %v", q.Routing, paths)
	}
	if _, err := NewUniswap("http://trade-api.example.com", redact.NewSecret(key), time.Second, nil); err == nil {
		t.Fatal("plain http accepted")
	}
}

func TestUniswapClientErrors(t *testing.T) {
	big1 := strings.Repeat("x", DefaultMaxResponseBytes+10)
	for name, h := range map[string]http.HandlerFunc{
		"status":   func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(429) },
		"oversize": func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, big1) },
		"garbage":  func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "nope") },
	} {
		srv := httptest.NewServer(h)
		c, _ := NewUniswap(srv.URL, redact.NewSecret(strings.Repeat("un", 12)), time.Second, nil)
		if _, err := c.Quote(context.Background(), QuoteRequest{ChainID: 8453, TokenIn: usdc, TokenOut: nvdac, Amount: big.NewInt(1), Swapper: vaultA}); err == nil {
			t.Errorf("%s: accepted", name)
		}
		srv.Close()
	}
}
