package sources

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// The fixtures were recorded from the live endpoints on 2026-12-04 at about 08:25 UTC.
var recorded = time.Unix(1796372700, 0).UTC()

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

type server struct {
	mu      sync.Mutex
	queries []string
	handler func(w http.ResponseWriter, r *http.Request, n int)
}

func newServer(t *testing.T, h func(w http.ResponseWriter, r *http.Request, n int)) (*HTTP, *server) {
	t.Helper()
	s := &server{handler: h}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		s.queries = append(s.queries, r.URL.RequestURI())
		n := len(s.queries)
		s.mu.Unlock()
		h(w, r, n)
	}))
	t.Cleanup(ts.Close)
	c := NewHTTP(CoinbaseHost)
	c.Base = map[string]string{CoinbaseHost: ts.URL}
	c.AllowHTTP = true
	c.Sleep = func(context.Context, time.Duration) error { return nil }
	return c, s
}

func jsonBody(body []byte) func(w http.ResponseWriter, r *http.Request, n int) {
	return func(w http.ResponseWriter, _ *http.Request, _ int) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, _ = w.Write(body)
	}
}

func at() time.Time { return recorded }

func TestCoinbaseTickerFixture(t *testing.T) {
	c, s := newServer(t, jsonBody(fixture(t, "coinbase_ticker_btc_usd.json")))
	r, err := CoinbaseTicker{HTTP: c, Product: "BTC-USD", Now: at}.Fetch(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if r.Source != "coinbase.ticker/BTC-USD" || r.Value.PriceE8 != 5_028_618_000_000 || !r.Fresh(recorded) {
		t.Fatalf("reading = %+v", r)
	}
	if r.Fresh(recorded.Add(6 * time.Minute)) {
		t.Fatal("ticker should go stale after 5 minutes")
	}
	if s.queries[0] != "/products/BTC-USD/ticker" {
		t.Fatalf("query = %s", s.queries[0])
	}
}

func TestCoinbaseTickerRejects(t *testing.T) {
	cases := map[string]string{
		"missing price":  `{"time":"2026-12-04T08:24:54Z"}`,
		"numeric price":  `{"price":50286.18,"time":"2026-12-04T08:24:54Z"}`,
		"negative price": `{"price":"-1","time":"2026-12-04T08:24:54Z"}`,
		"zero price":     `{"price":"0","time":"2026-12-04T08:24:54Z"}`,
		"exponent price": `{"price":"5e4","time":"2026-12-04T08:24:54Z"}`,
		"bad time":       `{"price":"1","time":"yesterday"}`,
		"future time":    `{"price":"1","time":"2026-12-04T09:24:54Z"}`,
		"trailing data":  `{"price":"1","time":"2026-12-04T08:24:54Z"} {}`,
		"not an object":  `["1"]`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			c, _ := newServer(t, jsonBody([]byte(body)))
			if _, err := (CoinbaseTicker{HTTP: c, Product: "BTC-USD", Now: at}).Fetch(context.Background()); !errors.Is(err, ErrFetch) {
				t.Fatalf("err = %v", err)
			}
		})
	}
	if _, err := (CoinbaseTicker{HTTP: NewHTTP(CoinbaseHost), Product: "btc/../x"}).Fetch(context.Background()); err == nil {
		t.Fatal("bad product accepted")
	}
}

func TestHTTPRetriesAndLimits(t *testing.T) {
	ticker := fixture(t, "coinbase_ticker_btc_usd.json")
	// Two 503s, then success: retried with backoff.
	c, s := newServer(t, func(w http.ResponseWriter, r *http.Request, n int) {
		if n <= 2 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		jsonBody(ticker)(w, r, n)
	})
	var waits []time.Duration
	c.Sleep = func(_ context.Context, d time.Duration) error { waits = append(waits, d); return nil }
	if _, err := (CoinbaseTicker{HTTP: c, Product: "BTC-USD", Now: at}).Fetch(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(s.queries) != 3 || len(waits) != 2 || waits[0] != DefaultBackoff || waits[1] != 2*DefaultBackoff {
		t.Fatalf("queries %d waits %v", len(s.queries), waits)
	}

	// 429 honours Retry-After, capped, and gives up after the retries.
	c, s = newServer(t, func(w http.ResponseWriter, _ *http.Request, _ int) {
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(http.StatusTooManyRequests)
	})
	waits = nil
	c.Sleep = func(_ context.Context, d time.Duration) error { waits = append(waits, d); return nil }
	if _, err := (CoinbaseTicker{HTTP: c, Product: "BTC-USD", Now: at}).Fetch(context.Background()); !errors.Is(err, ErrFetch) {
		t.Fatal(err)
	}
	if len(s.queries) != 1+DefaultRetries || waits[0] != MaxBackoff {
		t.Fatalf("queries %d waits %v", len(s.queries), waits)
	}

	// A 404 is not retried; a redirect is not followed; a wrong content type and an oversized body fail.
	for name, h := range map[string]func(w http.ResponseWriter, r *http.Request, n int){
		"404": func(w http.ResponseWriter, _ *http.Request, _ int) { w.WriteHeader(http.StatusNotFound) },
		"redirect": func(w http.ResponseWriter, r *http.Request, _ int) {
			http.Redirect(w, r, "https://example.invalid/", http.StatusFound)
		},
		"html": func(w http.ResponseWriter, _ *http.Request, _ int) {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write(ticker)
		},
		"huge": func(w http.ResponseWriter, _ *http.Request, _ int) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`"` + strings.Repeat("x", 2<<20) + `"`))
		},
	} {
		t.Run(name, func(t *testing.T) {
			c, s := newServer(t, h)
			if _, err := (CoinbaseTicker{HTTP: c, Product: "BTC-USD", Now: at}).Fetch(context.Background()); !errors.Is(err, ErrFetch) {
				t.Fatalf("err = %v", err)
			}
			if len(s.queries) != 1 {
				t.Fatalf("%d attempts", len(s.queries))
			}
		})
	}

	// A host outside the allowlist is refused before any request.
	if _, err := NewHTTP(CoinbaseHost).GetJSON(context.Background(), "evil.example", "/"); !errors.Is(err, ErrFetch) {
		t.Fatal(err)
	}
}

func TestCoinbaseCandlesFixtures(t *testing.T) {
	c, s := newServer(t, jsonBody(fixture(t, "coinbase_candles_1h_btc_usd.json")))
	r, err := CoinbaseCandles{HTTP: c, Product: "BTC-USD", Interval: time.Hour, Lookback: 30 * time.Hour, Now: at}.Fetch(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	cs := r.Value
	// 31 rows; the 08:00 bar is still open and is dropped.
	if len(cs) != 30 || r.Source != "coinbase.candles.1h/BTC-USD" || !r.Fresh(recorded) {
		t.Fatalf("got %d candles, %+v", len(cs), r.Source)
	}
	last, _ := cs.Last()
	if !last.End().Equal(time.Unix(1796371200, 0)) || last.CloseE8 != 5_050_895_000_000 || !r.At.Equal(last.End()) {
		t.Fatalf("last = %+v", last)
	}
	for i := 1; i < len(cs); i++ {
		if !cs[i].Start.After(cs[i-1].Start) {
			t.Fatal("not sorted")
		}
	}
	q := s.queries[0]
	if !strings.HasPrefix(q, "/products/BTC-USD/candles?") || !strings.Contains(q, "granularity=3600") {
		t.Fatalf("query = %s", q)
	}

	c, _ = newServer(t, jsonBody(fixture(t, "coinbase_candles_1d_btc_usd.json")))
	r, err = CoinbaseCandles{HTTP: c, Product: "BTC-USD", Interval: 24 * time.Hour, Lookback: 40 * 24 * time.Hour, Now: at}.Fetch(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Value) != 40 || r.Source != "coinbase.candles.1d/BTC-USD" || !r.At.Equal(time.Unix(1796342400, 0)) {
		t.Fatalf("daily: %d candles at %s", len(r.Value), r.At)
	}
}

func TestCoinbaseCandlesPaging(t *testing.T) {
	c, s := newServer(t, jsonBody([]byte(`[]`)))
	_, err := CoinbaseCandles{HTTP: c, Product: "BTC-USD", Interval: time.Hour, Lookback: 700 * time.Hour, Now: at}.Fetch(context.Background())
	if !errors.Is(err, ErrFetch) {
		t.Fatalf("empty pages should fail: %v", err)
	}
	if len(s.queries) != 3 {
		t.Fatalf("%d pages", len(s.queries))
	}
	// Coinbase includes both ends of a range, so a full page ends one hour before the next one starts, and no page
	// spans more than 300 candles.
	var prevEnd int64
	for _, q := range s.queries {
		u := q[strings.Index(q, "?")+1:]
		vals := map[string]string{}
		for _, kv := range strings.Split(u, "&") {
			k, v, _ := strings.Cut(kv, "=")
			vals[k] = v
		}
		start, _ := strconv.ParseInt(vals["start"], 10, 64)
		end, _ := strconv.ParseInt(vals["end"], 10, 64)
		if end-start > (MaxCandlesPerRequest-1)*3600 || (prevEnd != 0 && start != prevEnd+3600) {
			t.Fatalf("page %s", q)
		}
		prevEnd = end
	}
	if _, err := (CoinbaseCandles{HTTP: c, Product: "BTC-USD", Interval: 7 * time.Minute, Lookback: time.Hour}).Fetch(context.Background()); err == nil {
		t.Fatal("unsupported granularity accepted")
	}
	if _, err := (CoinbaseCandles{HTTP: c, Product: "BTC-USD", Interval: time.Minute, Lookback: 100 * time.Hour}).Fetch(context.Background()); err == nil {
		t.Fatal("too many pages accepted")
	}
}

func TestParseCoinbaseCandlesRejects(t *testing.T) {
	bad := map[string]string{
		"five values": `[[1796367600,1,2,1,1]]`,
		"unaligned":   `[[1796367601,1,2,1,1,0]]`,
		"low above":   `[[1796367600,3,4,2,3,0]]`,
		"high below":  `[[1796367600,1,2,3,1,0]]`,
		"string":      `[[1796367600,"1",2,1,1,0]]`,
		"negative":    `[[1796367600,-1,2,1,1,0]]`,
		"zero low":    `[[1796367600,0,2,1,1,0]]`,
		"object":      `{"candles":[]}`,
	}
	for name, body := range bad {
		if _, err := ParseCoinbaseCandles([]byte(body), time.Hour); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	if _, err := ParseCoinbaseCandles([]byte(`[[1796367600,1,2,1,1,-5]]`), time.Hour); err == nil {
		t.Error("negative volume accepted")
	}
	// A volume too large for the price scale is fine.
	if _, err := ParseCoinbaseCandles([]byte(`[[1796367600,1,2,1,1,123456789012345678901234567890]]`), time.Hour); err != nil {
		t.Errorf("huge volume rejected: %v", err)
	}
	cs, err := ParseCoinbaseCandles([]byte(`[[1796367600,1.2e-5,2.5e-5,2e-5,2e-5,1e3]]`), time.Hour)
	if err != nil || cs[0].LowE8 != 1200 || cs[0].HighE8 != 2500 {
		t.Fatalf("exponents: %+v %v", cs, err)
	}
	if _, err := completed(sdk.Candles{cs[0], cs[0]}, time.Time{}, recorded); err == nil {
		t.Fatal("duplicate candles accepted")
	}
}

type fakeCaller struct {
	mu       sync.Mutex
	round    []byte
	decimals []byte
	fail     int
	calls    map[string]int
}

func (f *fakeCaller) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.calls == nil {
		f.calls = map[string]int{}
	}
	f.calls[hex.EncodeToString(msg.Data)]++
	if f.fail > 0 {
		f.fail--
		return nil, errors.New("dial https://rpc.example/secret-key: connection refused")
	}
	if hex.EncodeToString(msg.Data) == "313ce567" {
		return f.decimals, nil
	}
	return f.round, nil
}

func chainlinkFixture(t *testing.T, name string) *fakeCaller {
	var f struct{ LatestRoundData, Decimals string }
	if err := json.Unmarshal(fixture(t, name), &f); err != nil {
		t.Fatal(err)
	}
	return &fakeCaller{round: common.FromHex(f.LatestRoundData), decimals: common.FromHex(f.Decimals)}
}

func TestChainlinkFixtures(t *testing.T) {
	for name, want := range map[string]int64{
		"chainlink_ethereum_btc_usd.json":       5_013_591_218_157, // 0x48f5152d7ed
		"chainlink_hedera_testnet_btc_usd.json": 5_037_577_343_964, // 0x494e70213dc
	} {
		t.Run(name, func(t *testing.T) {
			fc := chainlinkFixture(t, name)
			fc.fail = 1
			src := NewChainlinkRound(fc, common.HexToAddress("0x01"), "BTC-USD", 0)
			src.Now, src.Sleep = at, func(context.Context, time.Duration) error { return nil }
			r, err := src.Fetch(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if r.Value.AnswerE8 != want || r.Source != "chainlink.round/BTC-USD" || !r.Fresh(recorded) || r.Value.Decimals != 8 {
				t.Fatalf("reading = %+v", r)
			}
			if _, err := src.Fetch(context.Background()); err != nil {
				t.Fatal(err)
			}
			if fc.calls["313ce567"] != 2 { // one failed attempt, one success, then cached
				t.Fatalf("decimals calls = %d", fc.calls["313ce567"])
			}
		})
	}
}

func TestChainlinkRejects(t *testing.T) {
	good := chainlinkFixture(t, "chainlink_ethereum_btc_usd.json").round
	edit := func(word int, v *big.Int) []byte {
		b := append([]byte(nil), good...)
		w := make([]byte, 32)
		v.FillBytes(w)
		copy(b[word*32:], w)
		return b
	}
	neg := make([]byte, 160)
	copy(neg, good)
	for i := 32; i < 64; i++ {
		neg[i] = 0xff
	}
	cases := map[string][]byte{
		"short":           good[:128],
		"zero round":      edit(0, big.NewInt(0)),
		"zero answer":     edit(1, big.NewInt(0)),
		"negative answer": neg,
		"no update":       edit(3, big.NewInt(0)),
		"future":          edit(3, big.NewInt(recorded.Add(time.Hour).Unix())),
		"answered before": edit(4, big.NewInt(1)),
		"round too big":   edit(0, new(big.Int).Lsh(big.NewInt(1), 90)),
	}
	for name, b := range cases {
		if _, err := ParseLatestRoundData(b, 8, recorded); !errors.Is(err, ErrFetch) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := ParseDecimals(make([]byte, 31)); err == nil {
		t.Error("short decimals accepted")
	}
	if _, err := ParseDecimals(edit(0, big.NewInt(77))[:32]); err == nil {
		t.Error("decimals 77 accepted")
	}
	// RPC errors keep only the category, never the URL.
	fc := chainlinkFixture(t, "chainlink_ethereum_btc_usd.json")
	fc.fail = 10
	src := NewChainlinkRound(fc, common.HexToAddress("0x01"), "BTC-USD", 0)
	src.Sleep = func(context.Context, time.Duration) error { return nil }
	_, err := src.Fetch(context.Background())
	if err == nil || strings.Contains(err.Error(), "secret") || strings.Contains(err.Error(), "rpc.example") {
		t.Fatalf("err = %v", err)
	}
	if fc.calls["313ce567"] != 1+DefaultRetries {
		t.Fatalf("attempts = %d", fc.calls["313ce567"])
	}
}

func TestForNeeds(t *testing.T) {
	needs := []sdk.SignalNeed{
		{Role: sdk.RoleCoinbaseTicker, PerAsset: true, Required: true},
		{Role: sdk.RoleCoinbaseHourly, PerAsset: true},
		{Role: sdk.RoleCoinbaseDaily, PerAsset: true},
		{Role: sdk.RoleChainlinkRound, PerAsset: true, Required: true},
	}
	env := Env{Caller: &fakeCaller{}, Feeds: map[string]common.Address{"BTC-USD": common.HexToAddress("0x01"), "ETH-USD": common.HexToAddress("0x02")}}
	srcs, err := ForNeeds(needs, []string{"BTC-USD", "ETH-USD"}, env)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, s := range srcs {
		names = append(names, s.Name())
	}
	want := "coinbase.ticker/BTC-USD coinbase.ticker/ETH-USD coinbase.candles.1h/BTC-USD coinbase.candles.1h/ETH-USD coinbase.candles.1d/BTC-USD coinbase.candles.1d/ETH-USD chainlink.round/BTC-USD chainlink.round/ETH-USD"
	if strings.Join(names, " ") != want {
		t.Fatalf("names = %v", names)
	}
	if _, err := ForNeeds(needs, []string{"SOL-USD"}, env); err == nil {
		t.Fatal("missing feed accepted")
	}
	// A market listed with the zero feed has no Chainlink feed: no round source is built for it, and the engine and
	// strategies do without it for a token whose price check is off.
	env.Feeds["SOL-USD"] = common.Address{}
	srcs, err = ForNeeds(needs, []string{"SOL-USD"}, env)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range srcs {
		if strings.HasPrefix(s.Name(), "chainlink.round") {
			t.Fatalf("round source built without a feed: %s", s.Name())
		}
	}
	if _, err := ForNeeds(needs, []string{"btc/usd"}, env); err == nil {
		t.Fatal("malformed market accepted")
	}
	if _, err := ForNeeds([]sdk.SignalNeed{{Role: "binance.ticker"}}, nil, env); err == nil {
		t.Fatal("unknown role accepted")
	}
}

func TestRegisterRole(t *testing.T) {
	RegisterRole("test.constant", func(market string, _ Env) (sdk.AnySource, error) {
		return sdk.Erase[sdk.Price](fixedPrice{name: sdk.SignalKey("test.constant", market)}), nil
	})
	srcs, err := ForNeeds([]sdk.SignalNeed{{Role: "test.constant", PerAsset: true}}, []string{"BTC-USD"}, Env{})
	if err != nil || len(srcs) != 1 || srcs[0].Name() != "test.constant/BTC-USD" {
		t.Fatalf("%v %v", srcs, err)
	}
	for _, bad := range []string{"test.constant", "Bad Role", ""} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("RegisterRole(%q) did not panic", bad)
				}
			}()
			RegisterRole(bad, func(string, Env) (sdk.AnySource, error) { return nil, nil })
		}()
	}
	if !strings.Contains(strings.Join(Roles(), " "), "chainlink.round") {
		t.Fatal(Roles())
	}
}

type fixedPrice struct{ name string }

func (f fixedPrice) Name() string { return f.name }
func (f fixedPrice) Fetch(context.Context) (sdk.Reading[sdk.Price], error) {
	return sdk.Reading[sdk.Price]{Source: f.name, At: recorded, MaxAge: time.Minute, Value: sdk.Price{PriceE8: 1}}, nil
}

// A ticker trade or Chainlink round a few seconds ahead of our clock is clock skew and is accepted; one further ahead
// than the skew is rejected as from the future. The skew is configurable, and negative is strict.
func TestSourcesTolerateSmallClockSkew(t *testing.T) {
	ticker := func(ahead time.Duration) []byte {
		return []byte(`{"price":"1","time":"` + recorded.Add(ahead).Format(time.RFC3339) + `"}`)
	}
	good := chainlinkFixture(t, "chainlink_ethereum_btc_usd.json").round
	round := func(ahead time.Duration) []byte {
		b := append([]byte(nil), good...)
		w := make([]byte, 32)
		big.NewInt(recorded.Add(ahead).Unix()).FillBytes(w)
		copy(b[3*32:], w)
		return b
	}
	cases := []struct {
		name  string
		ahead time.Duration
		skew  time.Duration
		ok    bool
	}{
		{"2s ahead, default", 2 * time.Second, 0, true},
		{"30s ahead, default", 30 * time.Second, 0, true},
		{"31s ahead, default", 31 * time.Second, 0, false},
		{"2s ahead, strict", 2 * time.Second, -1, false},
		{"50s ahead, 60s skew", 50 * time.Second, time.Minute, true},
		{"skew is capped", sdk.MaxFutureSkew + time.Second, time.Hour, false},
	}
	for _, tc := range cases {
		_, at, err := ParseCoinbaseTickerSkew(ticker(tc.ahead), recorded, skewOr(tc.skew))
		if (err == nil) != tc.ok {
			t.Errorf("ticker %s: %v", tc.name, err)
		}
		if err == nil && !at.Equal(recorded) {
			t.Errorf("ticker %s: a time within the skew reads as now, got %s", tc.name, at)
		}
		if _, err := ParseLatestRoundDataSkew(round(tc.ahead), 8, recorded, skewOr(tc.skew)); (err == nil) != tc.ok {
			t.Errorf("round %s: %v", tc.name, err)
		}
	}
	// The source fields reach the parsers.
	c, _ := newServer(t, jsonBody(ticker(10*time.Second)))
	if _, err := (CoinbaseTicker{HTTP: c, Product: "BTC-USD", Now: at, ClockSkew: -1}).Fetch(context.Background()); !errors.Is(err, ErrFetch) {
		t.Fatalf("strict ticker accepted a future time: %v", err)
	}
	c, _ = newServer(t, jsonBody(ticker(10*time.Second)))
	if _, err := (CoinbaseTicker{HTTP: c, Product: "BTC-USD", Now: at}).Fetch(context.Background()); err != nil {
		t.Fatalf("default ticker rejected 10s of skew: %v", err)
	}
}
