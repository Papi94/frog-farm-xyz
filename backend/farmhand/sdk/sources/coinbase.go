package sources

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// CoinbaseHost is Coinbase Exchange's public REST API. Its market data endpoints need no key. Coinbase limits public
// endpoints to 10 requests per second per IP, with bursts to 15; a Farmhand tick makes at most a few requests per
// asset, and candles are paged at most 300 per request, the documented maximum.
const CoinbaseHost = "api.exchange.coinbase.com"

// MaxCandlesPerRequest is Coinbase's documented per-request maximum.
const MaxCandlesPerRequest = 300

// maxCandlePages bounds the requests one candle fetch makes.
const maxCandlePages = 10

// DefaultClockSkew is how far in the future a source timestamp may be before it is rejected: a few seconds of drift
// between the source's clock and ours is normal. It matches sdk.FutureSkew.
const DefaultClockSkew = sdk.FutureSkew

// skewOr returns the effective clock skew for a configured value: zero means DefaultClockSkew, a negative value
// none, and the result is capped at sdk.MaxFutureSkew.
func skewOr(d time.Duration) time.Duration {
	switch {
	case d == 0:
		return DefaultClockSkew
	case d < 0:
		return 0
	default:
		return min(d, sdk.MaxFutureSkew)
	}
}

var productPattern = regexp.MustCompile(`^[A-Z0-9]{2,10}-[A-Z]{2,6}$`)

// ValidMarket reports whether m is a well-formed market name, such as "BTC-USD".
func ValidMarket(m string) bool { return productPattern.MatchString(m) }

// CoinbaseTicker reads a product's last trade price from GET /products/{id}/ticker. The reading's time is the trade
// time, so a market without recent trades goes stale.
type CoinbaseTicker struct {
	HTTP    *HTTP
	Product string
	// MaxAge defaults to 5 minutes.
	MaxAge time.Duration
	// ClockSkew is how far after now the trade time may be: zero means DefaultClockSkew, negative none.
	ClockSkew time.Duration
	Now       func() time.Time
}

// Name is the signal key, such as "coinbase.ticker/BTC-USD".
func (s CoinbaseTicker) Name() string { return sdk.SignalKey(sdk.RoleCoinbaseTicker, s.Product) }

// Fetch reads the ticker.
func (s CoinbaseTicker) Fetch(ctx context.Context) (sdk.Reading[sdk.Price], error) {
	if !productPattern.MatchString(s.Product) || s.HTTP == nil {
		return sdk.Reading[sdk.Price]{}, fmt.Errorf("%w: invalid product", ErrFetch)
	}
	now := clock(s.Now)
	body, err := s.HTTP.GetJSON(ctx, CoinbaseHost, "/products/"+s.Product+"/ticker")
	if err != nil {
		return sdk.Reading[sdk.Price]{}, err
	}
	p, at, err := ParseCoinbaseTickerSkew(body, now, skewOr(s.ClockSkew))
	if err != nil {
		return sdk.Reading[sdk.Price]{}, err
	}
	return sdk.Reading[sdk.Price]{Source: s.Name(), At: at, FetchedAt: now, MaxAge: orDefault(s.MaxAge, 5*time.Minute), Value: p}, nil
}

// ParseCoinbaseTicker parses a ticker body: an object whose price is a positive decimal string and whose time is an
// RFC 3339 timestamp no later than now plus DefaultClockSkew. Other members are ignored.
func ParseCoinbaseTicker(body []byte, now time.Time) (sdk.Price, time.Time, error) {
	return ParseCoinbaseTickerSkew(body, now, DefaultClockSkew)
}

// ParseCoinbaseTickerSkew is ParseCoinbaseTicker with a given clock skew. A time within the skew after now is read as
// now; one further ahead is an error.
func ParseCoinbaseTickerSkew(body []byte, now time.Time, skew time.Duration) (sdk.Price, time.Time, error) {
	var w struct {
		Price *string `json:"price"`
		Time  *string `json:"time"`
	}
	if err := decodeOne(body, &w); err != nil {
		return sdk.Price{}, time.Time{}, err
	}
	if w.Price == nil || w.Time == nil {
		return sdk.Price{}, time.Time{}, fmt.Errorf("%w: ticker without price or time", ErrFetch)
	}
	pe8, err := sdk.ParseE8(*w.Price)
	if err != nil || pe8 <= 0 {
		return sdk.Price{}, time.Time{}, fmt.Errorf("%w: ticker price is not a positive decimal", ErrFetch)
	}
	at, err := time.Parse(time.RFC3339Nano, *w.Time)
	if err != nil {
		return sdk.Price{}, time.Time{}, fmt.Errorf("%w: ticker time is not RFC 3339", ErrFetch)
	}
	if at.After(now.Add(max(skew, 0))) {
		return sdk.Price{}, time.Time{}, fmt.Errorf("%w: ticker time is in the future", ErrFetch)
	}
	if at.After(now) {
		at = now
	}
	return sdk.Price{PriceE8: pe8}, at.UTC(), nil
}

// CoinbaseCandles reads completed candles from GET /products/{id}/candles, paging at most 300 per request. The
// reading's time is the end of the newest completed candle; the still-open candle is dropped.
type CoinbaseCandles struct {
	HTTP    *HTTP
	Product string
	// Interval is one of Coinbase's granularities: 1m, 5m, 15m, 1h, 6h, or 1d.
	Interval time.Duration
	// Lookback is how far back to read. At most 10 pages of 300 candles.
	Lookback time.Duration
	// MaxAge defaults to two intervals.
	MaxAge time.Duration
	Now    func() time.Time
	// Role overrides the signal role, for a registered role that reads the same candles over a longer look-back.
	// Empty uses CandleRole(Interval).
	Role string
}

// Name is the signal key, such as "coinbase.candles.1h/BTC-USD".
func (s CoinbaseCandles) Name() string {
	role := s.Role
	if role == "" {
		role = CandleRole(s.Interval)
	}
	return sdk.SignalKey(role, s.Product)
}

// CandleRole is the signal role for a candle interval.
func CandleRole(interval time.Duration) string {
	switch interval {
	case time.Hour:
		return sdk.RoleCoinbaseHourly
	case 24 * time.Hour:
		return sdk.RoleCoinbaseDaily
	}
	return "coinbase.candles." + strconv.FormatInt(int64(interval/time.Second), 10) + "s"
}

var granularities = map[time.Duration]bool{
	time.Minute: true, 5 * time.Minute: true, 15 * time.Minute: true, time.Hour: true, 6 * time.Hour: true, 24 * time.Hour: true,
}

// Fetch reads the candles.
func (s CoinbaseCandles) Fetch(ctx context.Context) (sdk.Reading[sdk.Candles], error) {
	var zero sdk.Reading[sdk.Candles]
	if !productPattern.MatchString(s.Product) || s.HTTP == nil || !granularities[s.Interval] {
		return zero, fmt.Errorf("%w: invalid product or interval", ErrFetch)
	}
	if s.Lookback < s.Interval || s.Lookback > maxCandlePages*MaxCandlesPerRequest*s.Interval {
		return zero, fmt.Errorf("%w: lookback out of range", ErrFetch)
	}
	now := clock(s.Now)
	start := now.Add(-s.Lookback).Truncate(s.Interval)
	step := MaxCandlesPerRequest * s.Interval
	var all sdk.Candles
	for from := start; from.Before(now); from = from.Add(step) {
		to := from.Add(step)
		if to.After(now) {
			to = now
		}
		q := url.Values{}
		q.Set("granularity", strconv.FormatInt(int64(s.Interval/time.Second), 10))
		q.Set("start", strconv.FormatInt(from.Unix(), 10))
		// Coinbase includes both ends of the range, so a full page ends one interval before the next page starts;
		// otherwise a 300-interval page returns 301 candles and fails the size check.
		end := to
		if to.Sub(from) == step {
			end = to.Add(-s.Interval)
		}
		q.Set("end", strconv.FormatInt(end.Unix(), 10))
		body, err := s.HTTP.GetJSON(ctx, CoinbaseHost, "/products/"+s.Product+"/candles?"+q.Encode())
		if err != nil {
			return zero, err
		}
		page, err := ParseCoinbaseCandles(body, s.Interval)
		if err != nil {
			return zero, err
		}
		all = append(all, page...)
	}
	done, err := completed(all, start, now)
	if err != nil {
		return zero, err
	}
	last, _ := done.Last()
	return sdk.Reading[sdk.Candles]{Source: s.Name(), At: last.End(), FetchedAt: now, MaxAge: orDefault(s.MaxAge, 2*s.Interval), Value: done}, nil
}

// ParseCoinbaseCandles parses one candles body: an array of [time, low, high, open, close, volume] rows. Every row
// must have exactly six numbers, a start aligned to the interval, positive prices with low and high bounding open and
// close, and a non-negative volume. Rows come back newest first; the result is sorted oldest first.
func ParseCoinbaseCandles(body []byte, interval time.Duration) (sdk.Candles, error) {
	if len(body) > MaxCandleBodyBytes {
		return nil, fmt.Errorf("%w: candles body over %d bytes", ErrFetch, MaxCandleBodyBytes)
	}
	var raw [][]json.RawMessage
	if err := decodeOne(body, &raw); err != nil {
		return nil, err
	}
	if len(raw) > MaxCandlesPerRequest {
		return nil, fmt.Errorf("%w: more than %d candles", ErrFetch, MaxCandlesPerRequest)
	}
	secs := int64(interval / time.Second)
	out := make(sdk.Candles, 0, len(raw))
	for _, row := range raw {
		if len(row) != 6 {
			return nil, fmt.Errorf("%w: candle row without six values", ErrFetch)
		}
		r := make([]json.Number, 6)
		for i, v := range row {
			// Numbers only: encoding/json would also accept a quoted number as a json.Number.
			if len(v) == 0 || !(v[0] == '-' || (v[0] >= '0' && v[0] <= '9')) {
				return nil, fmt.Errorf("%w: candle value is not a number", ErrFetch)
			}
			r[i] = json.Number(v)
		}
		ts, err := strconv.ParseInt(r[0].String(), 10, 64)
		if err != nil || ts <= 0 || secs <= 0 || ts%secs != 0 {
			return nil, fmt.Errorf("%w: candle time is not an aligned unix time", ErrFetch)
		}
		var v [4]int64
		for i := 1; i < 5; i++ {
			if v[i-1], err = numberE8(r[i]); err != nil {
				return nil, err
			}
		}
		// Volume is only checked to be a bounded, non-negative number: it can exceed what prices fit in, and is not
		// used, so it is never converted.
		if !boundedNumber(string(r[5])) {
			return nil, fmt.Errorf("%w: malformed volume", ErrFetch)
		}
		low, high, open, cls := v[0], v[1], v[2], v[3]
		if low <= 0 || low > open || low > cls || high < open || high < cls {
			return nil, fmt.Errorf("%w: candle prices out of order", ErrFetch)
		}
		out = append(out, sdk.Candle{Start: time.Unix(ts, 0).UTC(), Interval: interval, LowE8: low, HighE8: high, OpenE8: open, CloseE8: cls})
	}
	return out, nil
}

// completed sorts candles, rejects duplicates, and keeps those that start at or after start and have closed by now.
func completed(cs sdk.Candles, start, now time.Time) (sdk.Candles, error) {
	sort.Slice(cs, func(i, j int) bool { return cs[i].Start.Before(cs[j].Start) })
	out := make(sdk.Candles, 0, len(cs))
	for i, c := range cs {
		if i > 0 && c.Start.Equal(cs[i-1].Start) {
			return nil, fmt.Errorf("%w: duplicate candle", ErrFetch)
		}
		if c.Start.Before(start) || c.End().After(now) {
			continue
		}
		out = append(out, c)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: no completed candles", ErrFetch)
	}
	return out, nil
}

// numberE8 converts a JSON number to an integer with 8 decimals, truncating toward zero. It accepts exponents, which
// Coinbase may use for very small prices, and rejects negative values and values that do not fit.
func numberE8(n json.Number) (int64, error) {
	// Check the shape first: big.Rat would expand an exponent such as 1e99999999 into a huge integer.
	if !boundedNumber(n.String()) {
		return 0, fmt.Errorf("%w: malformed number", ErrFetch)
	}
	r, ok := new(big.Rat).SetString(n.String())
	if !ok || r.Sign() < 0 {
		return 0, fmt.Errorf("%w: malformed number", ErrFetch)
	}
	r.Mul(r, new(big.Rat).SetInt64(100_000_000))
	q := new(big.Int).Quo(r.Num(), r.Denom())
	if !q.IsInt64() {
		return 0, fmt.Errorf("%w: number out of range", ErrFetch)
	}
	return q.Int64(), nil
}

// MaxCandleBodyBytes bounds one candles response. A full page of 300 bars is about 30 KB.
const MaxCandleBodyBytes = 128 << 10

// maxExponent bounds a number's decimal exponent, so converting it stays cheap.
const maxExponent = 30

var numberShape = regexp.MustCompile(`^[0-9]{1,40}(\.[0-9]{1,40})?([eE][-+]?[0-9]{1,3})?$`)

// boundedNumber reports whether s is a non-negative JSON number of at most 40 integer and 40 fractional digits and an
// exponent of at most 30 in magnitude. It never converts s.
func boundedNumber(s string) bool {
	m := numberShape.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	if exp := m[2]; exp != "" {
		e, err := strconv.Atoi(strings.TrimLeft(exp[1:], "+"))
		if err != nil || e > maxExponent || e < -maxExponent {
			return false
		}
	}
	return true
}

// decodeOne decodes exactly one JSON value, using json.Number for numbers.
func decodeOne(body []byte, v any) error {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("%w: malformed JSON", ErrFetch)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return fmt.Errorf("%w: trailing data", ErrFetch)
	}
	return nil
}

func clock(now func() time.Time) time.Time {
	if now == nil {
		return time.Now().UTC()
	}
	return now().UTC()
}

func orDefault(d, def time.Duration) time.Duration {
	if d <= 0 {
		return def
	}
	return d
}
