package signals

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

var now = time.Date(2026, 12, 4, 8, 0, 30, 0, time.UTC)

// testClient routes every host to one test server.
func testClient(t *testing.T, h http.HandlerFunc) *Client {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	c := NewClient()
	c.AllowHTTP = true
	c.Base = map[string]string{CoinbaseHost: srv.URL, KrakenHost: srv.URL, HyperliquidHost: srv.URL, DeribitHost: srv.URL}
	return c
}

func jsonReply(body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}
}

func TestCoinbaseCandlesStrict(t *testing.T) {
	// Newest first, as Coinbase returns them: [time, low, high, open, close, volume].
	good := `[[1796371200,50000,50400,50100,50300,1.5],[1796371140,49900,50200,50000,50100,2]]`
	c := testClient(t, jsonReply(good))
	cs, err := c.CoinbaseCandles(context.Background(), "BTC-USD", time.Minute, now.Add(-time.Hour), now, now)
	if err != nil || len(cs) != 2 || !cs[0].Start.Before(cs[1].Start) || cs[1].Close != 50300 || cs[1].Low != 50000 {
		t.Fatalf("candles %+v %v", cs, err)
	}
	bad := map[string]string{
		"short row":        `[[1796371200,50000,50400,50100,50300]]`,
		"string price":     `[[1796371200,"x",50400,50100,50300,1]]`,
		"close above high": `[[1796371200,50000,50400,50100,50500,1]]`,
		"misaligned":       `[[1796371201,50000,50400,50100,50300,1]]`,
		"duplicate":        `[[1796371200,50000,50400,50100,50300,1],[1796371200,50000,50400,50100,50300,1]]`,
		"future":           `[[1796400000,50000,50400,50100,50300,1]]`,
		"not json":         `<html>`,
		"trailing":         `[] []`,
	}
	for name, body := range bad {
		c := testClient(t, jsonReply(body))
		if _, err := c.CoinbaseCandles(context.Background(), "BTC-USD", time.Minute, now.Add(-time.Hour), now, now); !errors.Is(err, ErrFetch) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
}

func TestClientBounds(t *testing.T) {
	// Status, content type, size, and redirects all fail closed.
	cases := map[string]http.HandlerFunc{
		"status": func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTooManyRequests) },
		"content type": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("[]"))
		},
		"size": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("[" + strings.Repeat("0,", 600) + "0]"))
		},
		"redirect": func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "https://example.com/", http.StatusFound)
		},
	}
	for name, h := range cases {
		c := testClient(t, h)
		c.MaxBytes = 1000
		if _, err := c.CoinbaseCandles(context.Background(), "BTC-USD", time.Minute, now.Add(-time.Hour), now, now); !errors.Is(err, ErrFetch) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	// The allowlist refuses other hosts and plain HTTP.
	c := NewClient(CoinbaseHost)
	if _, err := c.Get(context.Background(), "https://example.com/x"); !errors.Is(err, ErrFetch) {
		t.Error("host outside the allowlist")
	}
	if _, err := c.Get(context.Background(), "http://"+CoinbaseHost+"/x"); !errors.Is(err, ErrFetch) {
		t.Error("plain http")
	}
	// A slow server times out.
	slow := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(2 * time.Second):
		}
	})
	slow.Timeout = 50 * time.Millisecond
	if _, err := slow.Get(context.Background(), slow.url(CoinbaseHost, "/x")); !errors.Is(err, ErrFetch) {
		t.Errorf("timeout: %v", err)
	}
}

func TestKrakenHyperliquidDeribit(t *testing.T) {
	kr := `{"error":[],"result":{"XXBTZUSD":[[1796371140,"50100.0","50300.0","50000.0","50200.0","50150.0","1.2",10],[1796371200,"50200.0","50400.0","50100.0","50350.0","50250.0","1.1",9]],"last":1796371200}}`
	c := testClient(t, jsonReply(kr))
	cs, err := c.KrakenMinuteCandles(context.Background(), "XBTUSD", now)
	if err != nil || len(cs) != 2 || cs[1].Close != 50350 {
		t.Fatalf("kraken %+v %v", cs, err)
	}
	for _, body := range []string{`{"error":["EGeneral:Too many requests"],"result":{}}`,
		`{"error":[],"result":{"XXBTZUSD":[[1796371140,50100,"1","1","1","1","1",1]],"last":1}}`} {
		if _, err := testClient(t, jsonReply(body)).KrakenMinuteCandles(context.Background(), "XBTUSD", now); !errors.Is(err, ErrFetch) {
			t.Errorf("kraken bad body accepted: %s", body)
		}
	}

	var rows []string
	for i := range 24 {
		rows = append(rows, fmt.Sprintf(`{"coin":"BTC","fundingRate":"0.0000125","premium":"0.0","time":%d}`, now.Add(-time.Duration(i)*time.Hour).UnixMilli()))
	}
	hl := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("hyperliquid request %s %s", r.Method, r.Header.Get("Content-Type"))
		}
		jsonReply("["+strings.Join(rows, ",")+"]")(w, r)
	})
	pts, err := hl.HyperliquidFunding(context.Background(), "BTC", now.Add(-25*time.Hour), now)
	if err != nil || len(pts) != 24 {
		t.Fatalf("funding %v %v", len(pts), err)
	}
	// 0.00125% per hour x 8 = 1.0 bp = 100 hundredths of a bp.
	if f := Funding8hE2(pts, now); f == nil || *f != 100 {
		t.Fatalf("funding8h = %v", f)
	}
	if f := Funding8hE2(pts[:19], now); f != nil {
		t.Fatal("funding with too few points must be unknown")
	}
	if _, err := testClient(t, jsonReply(`[{"coin":"ETH","fundingRate":"0.0001","premium":"0","time":1796371200000}]`)).
		HyperliquidFunding(context.Background(), "BTC", now.Add(-25*time.Hour), now); !errors.Is(err, ErrFetch) {
		t.Error("funding for another coin accepted")
	}

	dv := testClient(t, jsonReply(`{"jsonrpc":"2.0","result":{"data":[[1796364000000,79.07,80.37,77.39,80.37],[1796367600000,80.37,94.7,80.37,94.7]],"continuation":null},"usIn":1,"usOut":2,"usDiff":1,"testnet":false}`))
	bars, err := dv.DeribitDVOL(context.Background(), "BTC", now.Add(-3*time.Hour), now, now)
	if err != nil || len(bars) != 2 {
		t.Fatalf("dvol %v %v", bars, err)
	}
	if v := LatestDVOL(bars, now, 2*time.Hour); v == nil || *v != 94.7 {
		t.Fatalf("latest dvol %v", v)
	}
	if v := LatestDVOL(bars, now.Add(3*time.Hour), 2*time.Hour); v != nil {
		t.Fatal("stale dvol must be unknown")
	}
}

func daily(n int, f func(i int) float64) []Candle {
	start := now.Truncate(24 * time.Hour).Add(-time.Duration(n) * 24 * time.Hour)
	var out []Candle
	for i := range n + 1 { // the last bar is today's, still open
		p := f(i)
		out = append(out, Candle{Start: start.Add(time.Duration(i) * 24 * time.Hour), Interval: 24 * time.Hour, Open: p, High: p, Low: p, Close: p})
	}
	return out
}

func TestDailySignals(t *testing.T) {
	d := daily(40, func(i int) float64 { return 100 + float64(i) })
	// Completed closes are 100..139; MA7 = mean(133..139) = 136, MA30 = mean(110..139) = 124.5.
	ma7, ma30, ok := MovingAverages(d, now)
	if !ok || ma7 != 136_00000000 || ma30 != 124_50000000 {
		t.Fatalf("ma7 %d ma30 %d %v", ma7, ma30, ok)
	}
	if _, _, ok := MovingAverages(d[len(d)-20:], now); ok {
		t.Fatal("too few days must be unknown")
	}
	// Alternating +-1% days: every two-day move is about 0.
	flat := daily(40, func(i int) float64 { return 100 * (1 + 0.01*float64(i%2)) })
	if typ, ok := TypicalMove(flat, now); !ok || typ != 0 {
		t.Fatalf("typical %d %v", typ, ok)
	}
	// Steady 1%/day growth: every two-day move is about 201 bps.
	g := daily(40, func(i int) float64 { return 100 * math.Pow(1.01, float64(i)) })
	if typ, ok := TypicalMove(g, now); !ok || typ != 201 {
		t.Fatalf("typical %d", typ)
	}
	gap := append(append([]Candle{}, g[:20]...), g[21:]...)
	if _, ok := TypicalMove(gap, now); ok {
		t.Fatal("a missing day must make the typical move unknown")
	}
}

func TestVolatilityAndReference(t *testing.T) {
	start := now.Truncate(24 * time.Hour).Add(-32 * 24 * time.Hour)
	var hourly []Candle
	p := 100.0
	for i := range 32*24 + 8 {
		// Alternate +-0.5% so every day has the same realised volatility.
		if i%2 == 0 {
			p *= 1.005
		} else {
			p /= 1.005
		}
		hourly = append(hourly, Candle{Start: start.Add(time.Duration(i) * time.Hour), Interval: time.Hour, Open: p, High: p, Low: p, Close: p})
	}
	rv, med, at, ok := Volatility(hourly, now)
	if !ok || math.Abs(rv-med) > 1e-9 || rv <= 0 || !at.Equal(now.Truncate(time.Hour)) {
		t.Fatalf("rv %v med %v at %v ok %v", rv, med, at, ok)
	}
	if DayAgo(hourly, now) == 0 {
		t.Fatal("day-ago close missing")
	}
	holed := append(append([]Candle{}, hourly[:100]...), hourly[101:]...)
	if _, _, _, ok := Volatility(holed, now); ok {
		t.Fatal("a missing hour in the 30-day span must make the weather unknown")
	}

	bar := func(start time.Time, c float64) Candle {
		return Candle{Start: start, Interval: time.Minute, Open: c, High: c, Low: c, Close: c}
	}
	m := now.Truncate(time.Minute)
	cb := []Candle{bar(m.Add(-2*time.Minute), 50000), bar(m.Add(-time.Minute), 50100), bar(m, 50200)} // the last is open
	kr := []Candle{bar(m.Add(-time.Minute), 50300)}
	ref, cbE8, krE8, at2 := Reference(cb, kr, now, 15*time.Minute)
	if ref != 50200_00000000 || cbE8 != 50100_00000000 || krE8 != 50300_00000000 || !at2.Equal(m) {
		t.Fatalf("ref %d cb %d kr %d at %v", ref, cbE8, krE8, at2)
	}
	if ref, _, _, _ := Reference(cb, nil, now, 15*time.Minute); ref != 0 {
		t.Fatal("REF needs both venues")
	}
	if ref, _, _, _ := Reference(cb, kr, now.Add(20*time.Minute), 15*time.Minute); ref != 0 {
		t.Fatal("stale REF must be unknown")
	}
}

// FetchMarket never fails: a dead source leaves its signals unknown and is named.
func TestFetchMarketFailsClosed(t *testing.T) {
	c := testClient(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) })
	m := c.FetchMarket(context.Background(), now)
	if m.RefE8 != 0 || m.MA7E8 != 0 || m.RVKnown || m.TypicalKnown || m.FundingE2 != nil || m.DVOL != nil || len(m.Errors) != 6 {
		t.Fatalf("market %+v", m)
	}
}

// A stale reading counts as a failure.
func TestReadingFreshness(t *testing.T) {
	r := Reading[int]{At: now.Add(-3 * time.Hour), MaxAge: 2 * time.Hour}
	if r.Fresh(now) || !(Reading[int]{At: now.Add(-time.Hour), MaxAge: 2 * time.Hour}).Fresh(now) ||
		(Reading[int]{At: now.Add(time.Minute), MaxAge: time.Hour}).Fresh(now) || (Reading[int]{MaxAge: time.Hour}).Fresh(now) {
		t.Fatal("freshness")
	}
	var _ Source[[]Candle] = CandleSource{}
	var _ Source[[]FundingPoint] = FundingSource{}
	var _ Source[[]Candle] = DVOLSource{}
	var _ Source[struct{}] = staticSource{}
}

type staticSource struct{}

func (staticSource) Name() string { return "static" }
func (staticSource) Fetch(context.Context) (Reading[struct{}], error) {
	return Reading[struct{}]{Source: "static", At: now, MaxAge: time.Hour}, nil
}

// A bar that opened a few seconds after the tick time is tolerated (and ignored as open); one far ahead is not.
func TestClockSkew(t *testing.T) {
	m := now.Truncate(time.Minute)
	near := []Candle{{Start: m.Add(time.Minute), Interval: time.Minute, Open: 1, High: 1, Low: 1, Close: 1}}
	if err := validCandles(near, time.Minute, now); err != nil {
		t.Fatal(err)
	}
	far := []Candle{{Start: m.Add(time.Hour), Interval: time.Minute, Open: 1, High: 1, Low: 1, Close: 1}}
	if err := validCandles(far, time.Minute, now); err == nil {
		t.Fatal("bar an hour ahead accepted")
	}
}
