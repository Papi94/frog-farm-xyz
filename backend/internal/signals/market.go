package signals

import (
	"context"
	"math"
	"sort"
	"time"
)

// Market is Weathervane's market signal set for one tick. A zero price or false Known flag means unknown. Prices are
// USD with 8 decimals.
type Market struct {
	At time.Time `json:"at"`
	// REF (X3) is the median of the Coinbase and Kraken 1-minute closes; RefAt is the older of the two bar ends.
	RefE8         int64     `json:"refE8"`
	RefAt         time.Time `json:"refAt,omitzero"`
	CoinbaseRefE8 int64     `json:"coinbaseRefE8"`
	KrakenRefE8   int64     `json:"krakenRefE8"`
	// DayAgoE8 is the Coinbase hourly close 24 hours before the latest completed hour (for T4).
	DayAgoE8 int64 `json:"dayAgoE8"`
	// MA7E8 and MA30E8 average the last 7 and 30 completed UTC daily closes (T1, T2).
	MA7E8  int64 `json:"ma7E8"`
	MA30E8 int64 `json:"ma30E8"`
	// CandlesAt is the end of the latest completed hourly bar; R1 needs it within 2 hours.
	CandlesAt time.Time `json:"candlesAt,omitzero"`
	// RV is the realised volatility of the last 24 hourly log returns, scaled to a day; RVMedian the median of the
	// prior 30 days' daily values (X9).
	RV       float64 `json:"rv"`
	RVMedian float64 `json:"rvMedian"`
	RVKnown  bool    `json:"rvKnown"`
	// DVOL is Deribit's BTC volatility index, nil when unknown (weather can then never be calm).
	DVOL *float64 `json:"dvol,omitempty"`
	// FundingE2 is the 8-hour-equivalent Hyperliquid funding rate in hundredths of a bp, nil when unknown (T5).
	FundingE2 *int64 `json:"fundingE2,omitempty"`
	// TypicalMoveBps (X11) is the median absolute two-day move over the last 30 days.
	TypicalMoveBps int64 `json:"typicalMoveBps"`
	TypicalKnown   bool  `json:"typicalKnown"`
	// Errors lists the sources that failed, by fixed name.
	Errors []string `json:"errors,omitempty"`
}

// E8 converts a price to 8 decimals.
func E8(p float64) int64 {
	if p <= 0 || math.IsNaN(p) || math.IsInf(p, 0) || p > 9e10 {
		return 0
	}
	return int64(math.Round(p * 1e8))
}

// lastCompleted returns the bars that closed at or before now.
func lastCompleted(cs []Candle, now time.Time) []Candle {
	i := len(cs)
	for i > 0 && cs[i-1].End().After(now) {
		i--
	}
	return cs[:i]
}

// Reference is the median (for two, the mean) of the latest completed 1-minute closes from both venues. Both must
// be present and at most maxAge old; otherwise REF is unknown.
func Reference(coinbase, kraken []Candle, now time.Time, maxAge time.Duration) (refE8, cbE8, krE8 int64, at time.Time) {
	cb, kr := lastCompleted(coinbase, now), lastCompleted(kraken, now)
	if len(cb) == 0 || len(kr) == 0 {
		return 0, 0, 0, time.Time{}
	}
	a, b := cb[len(cb)-1], kr[len(kr)-1]
	at = a.End()
	if b.End().Before(at) {
		at = b.End()
	}
	if now.Sub(at) > maxAge {
		return 0, E8(a.Close), E8(b.Close), at
	}
	cbE8, krE8 = E8(a.Close), E8(b.Close)
	if cbE8 == 0 || krE8 == 0 {
		return 0, cbE8, krE8, at
	}
	return (cbE8 + krE8) / 2, cbE8, krE8, at
}

// MovingAverages averages the last 7 and 30 completed daily closes. It needs 30 consecutive days.
func MovingAverages(daily []Candle, now time.Time) (ma7, ma30 int64, ok bool) {
	d := lastCompleted(daily, now)
	if len(d) < 30 || !consecutive(d[len(d)-30:], 24*time.Hour) {
		return 0, 0, false
	}
	avg := func(cs []Candle) int64 {
		s := 0.0
		for _, c := range cs {
			s += c.Close
		}
		return E8(s / float64(len(cs)))
	}
	ma7, ma30 = avg(d[len(d)-7:]), avg(d[len(d)-30:])
	return ma7, ma30, ma7 > 0 && ma30 > 0
}

func consecutive(cs []Candle, step time.Duration) bool {
	for i := 1; i < len(cs); i++ {
		if cs[i].Start.Sub(cs[i-1].Start) != step {
			return false
		}
	}
	return true
}

// TypicalMove is X11: the median over k = 1..30 of |D[d-k] / D[d-k-2] - 1| in bps, where D are completed daily
// closes and d is today. It needs 32 consecutive completed days.
func TypicalMove(daily []Candle, now time.Time) (int64, bool) {
	d := lastCompleted(daily, now)
	if len(d) < 32 || !consecutive(d[len(d)-32:], 24*time.Hour) {
		return 0, false
	}
	n := len(d)
	moves := make([]float64, 0, 30)
	for k := 1; k <= 30; k++ {
		a, b := d[n-k].Close, d[n-k-2].Close
		moves = append(moves, math.Abs(a/b-1)*1e4)
	}
	return int64(math.Round(median(moves))), true
}

func median(xs []float64) float64 {
	s := append([]float64(nil), xs...)
	sort.Float64s(s)
	n := len(s)
	if n == 0 {
		return math.NaN()
	}
	if n%2 == 1 {
		return s[n/2]
	}
	return (s[n/2-1] + s[n/2]) / 2
}

// stdev is the sample standard deviation.
func stdev(xs []float64) float64 {
	if len(xs) < 2 {
		return math.NaN()
	}
	m := 0.0
	for _, x := range xs {
		m += x
	}
	m /= float64(len(xs))
	v := 0.0
	for _, x := range xs {
		v += (x - m) * (x - m)
	}
	return math.Sqrt(v / float64(len(xs)-1))
}

// dayRV is the realised volatility of 24 consecutive hourly closes after a starting close: the sample stdev of the
// 24 log returns times sqrt(24).
func dayRV(prev float64, closes []Candle) float64 {
	rets := make([]float64, 0, len(closes))
	p := prev
	for _, c := range closes {
		rets = append(rets, math.Log(c.Close/p))
		p = c.Close
	}
	return stdev(rets) * math.Sqrt(24)
}

// Volatility is X9's inputs: rv over the last 24 completed hours, and the median of the daily rv of each of the 30
// completed UTC days before today. It needs every hourly bar in that span.
func Volatility(hourly []Candle, now time.Time) (rv, med float64, candlesAt time.Time, ok bool) {
	h := lastCompleted(hourly, now)
	if len(h) < 25 || !consecutive(h[len(h)-25:], time.Hour) {
		return 0, 0, time.Time{}, false
	}
	candlesAt = h[len(h)-1].End()
	rv = dayRV(h[len(h)-25].Close, h[len(h)-24:])
	today := now.UTC().Truncate(24 * time.Hour)
	byStart := make(map[int64]int, len(h))
	for i, c := range h {
		byStart[c.Start.Unix()] = i
	}
	var daily []float64
	for k := 30; k >= 1; k-- {
		day := today.Add(-time.Duration(k) * 24 * time.Hour)
		i0, ok := byStart[day.Unix()]
		if !ok || i0 == 0 || i0+24 > len(h) || !consecutive(h[i0-1:i0+24], time.Hour) {
			return rv, 0, candlesAt, false
		}
		daily = append(daily, dayRV(h[i0-1].Close, h[i0:i0+24]))
	}
	med = median(daily)
	return rv, med, candlesAt, !math.IsNaN(rv) && !math.IsNaN(med) && med > 0
}

// DayAgo is the hourly close 24 hours before the latest completed hour.
func DayAgo(hourly []Candle, now time.Time) int64 {
	h := lastCompleted(hourly, now)
	if len(h) == 0 {
		return 0
	}
	want := h[len(h)-1].Start.Add(-24 * time.Hour)
	for i := len(h) - 1; i >= 0; i-- {
		if h[i].Start.Equal(want) {
			return E8(h[i].Close)
		}
	}
	return 0
}

// Funding8hE2 is T5's input: the mean hourly funding rate over the last 24 hours times 8, in hundredths of a bp. It
// needs at least 20 hourly points in that window; otherwise funding is unknown.
func Funding8hE2(points []FundingPoint, now time.Time) *int64 {
	sum, n := 0.0, 0
	for _, p := range points {
		if p.Time.After(now.Add(-24*time.Hour)) && !p.Time.After(now) {
			sum += p.Rate
			n++
		}
	}
	if n < 20 {
		return nil
	}
	v := int64(math.Round(sum / float64(n) * 8 * 1e6))
	return &v
}

// LatestDVOL is the latest DVOL close from a bar that ended within maxAge of now.
func LatestDVOL(bars []Candle, now time.Time, maxAge time.Duration) *float64 {
	for i := len(bars) - 1; i >= 0; i-- {
		b := bars[i]
		if b.Start.After(now) {
			continue
		}
		if now.Sub(b.Start) > maxAge {
			return nil
		}
		v := b.Close
		return &v
	}
	return nil
}

// FetchMarket fetches and computes every market signal with the default BTC sources at a fixed time.
func (c *Client) FetchMarket(ctx context.Context, now time.Time) Market {
	return ComputeMarket(ctx, DefaultMarketSources(c, func() time.Time { return now }), now)
}

// ComputeMarket reads each source and computes the signals. A failed or stale source leaves its signals unknown and
// is named in Errors; ComputeMarket itself never fails. The signal math (REF, moving averages, typical move,
// volatility, funding, DVOL) is in the pure functions above; the sources only fetch.
func ComputeMarket(ctx context.Context, src MarketSources, now time.Time) Market {
	m := Market{At: now}
	fail := func(name string) { m.Errors = append(m.Errors, name) }
	candles := func(name string, s Source[[]Candle]) []Candle {
		r, err := s.Fetch(ctx)
		if err != nil || !r.Fresh(now) {
			fail(name)
			return nil
		}
		return r.Value
	}
	cbMin := candles("coinbase-1m", src.CoinbaseMinute)
	krMin := candles("kraken-1m", src.KrakenMinute)
	m.RefE8, m.CoinbaseRefE8, m.KrakenRefE8, m.RefAt = Reference(cbMin, krMin, now, 15*time.Minute)

	if daily := candles("coinbase-1d", src.CoinbaseDaily); daily != nil {
		m.MA7E8, m.MA30E8, _ = MovingAverages(daily, now)
		m.TypicalMoveBps, m.TypicalKnown = TypicalMove(daily, now)
	}
	if hourly := candles("coinbase-1h", src.CoinbaseHourly); hourly != nil {
		m.RV, m.RVMedian, m.CandlesAt, m.RVKnown = Volatility(hourly, now)
		m.DayAgoE8 = DayAgo(hourly, now)
	}
	if r, err := src.Funding.Fetch(ctx); err != nil || !r.Fresh(now) {
		fail("hyperliquid-funding")
	} else {
		m.FundingE2 = Funding8hE2(r.Value, now)
	}
	if bars := candles("deribit-dvol", src.DVOL); bars != nil {
		m.DVOL = LatestDVOL(bars, now, 2*time.Hour)
	}
	return m
}
