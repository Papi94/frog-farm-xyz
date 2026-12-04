package signals

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"sort"
	"strconv"
	"time"
)

// Public, keyless endpoints. Each is documented by its operator as a public market-data API.
const (
	CoinbaseHost    = "api.exchange.coinbase.com"
	KrakenHost      = "api.kraken.com"
	HyperliquidHost = "api.hyperliquid.xyz"
	DeribitHost     = "www.deribit.com"
)

// Hosts lists every market-data host the signals client may call.
var Hosts = []string{CoinbaseHost, KrakenHost, HyperliquidHost, DeribitHost}

// Candle is one OHLC bar. Start is the bar's open time; it covers [Start, Start+Interval).
type Candle struct {
	Start                  time.Time     `json:"start"`
	Interval               time.Duration `json:"-"`
	Open, High, Low, Close float64
}

// End is when the bar closes.
func (c Candle) End() time.Time { return c.Start.Add(c.Interval) }

func num(n json.Number) (float64, error) {
	f, err := strconv.ParseFloat(string(n), 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, fmt.Errorf("%w: bad number", ErrFetch)
	}
	return f, nil
}

func numStr(s string) (float64, error) { return num(json.Number(s)) }

// MaxClockSkew is how far after the caller's time a bar may open (the fetch runs after the tick time is fixed).
const MaxClockSkew = 10 * time.Minute

// validCandles checks bars: positive, consistent prices, aligned starts, strictly increasing, none opening more than
// MaxClockSkew after now. Bars that have not closed by now are ignored later by lastCompleted.
func validCandles(cs []Candle, interval time.Duration, now time.Time) error {
	for i, c := range cs {
		if c.Low <= 0 || c.High < c.Low || c.Open < c.Low || c.Open > c.High || c.Close < c.Low || c.Close > c.High {
			return fmt.Errorf("%w: inconsistent candle", ErrFetch)
		}
		if c.Start.Unix()%int64(interval/time.Second) != 0 || c.Start.After(now.Add(MaxClockSkew)) {
			return fmt.Errorf("%w: misaligned or future candle", ErrFetch)
		}
		if i > 0 && !c.Start.After(cs[i-1].Start) {
			return fmt.Errorf("%w: duplicate or unordered candles", ErrFetch)
		}
	}
	return nil
}

// CoinbaseCandles fetches BTC-USD (or another product) candles from Coinbase Exchange's public candles endpoint
// for [start, end), oldest first. Coinbase returns at most 300 bars per request.
func (c *Client) CoinbaseCandles(ctx context.Context, product string, interval time.Duration, start, end, now time.Time) ([]Candle, error) {
	g := int64(interval / time.Second)
	switch g {
	case 60, 300, 900, 3600, 21600, 86400:
	default:
		return nil, fmt.Errorf("%w: unsupported granularity", ErrFetch)
	}
	q := url.Values{"granularity": {strconv.FormatInt(g, 10)}, "start": {start.UTC().Format(time.RFC3339)},
		"end": {end.UTC().Format(time.RFC3339)}}
	data, err := c.Get(ctx, c.url(CoinbaseHost, "/products/"+url.PathEscape(product)+"/candles?"+q.Encode()), "application/json")
	if err != nil {
		return nil, err
	}
	var rows [][]json.Number
	if err := decodeJSON(data, &rows); err != nil {
		return nil, err
	}
	if len(rows) > 300 {
		return nil, fmt.Errorf("%w: too many candles", ErrFetch)
	}
	out := make([]Candle, 0, len(rows))
	for _, r := range rows {
		// [time, low, high, open, close, volume]
		if len(r) != 6 {
			return nil, fmt.Errorf("%w: candle has %d fields", ErrFetch, len(r))
		}
		ts, err := strconv.ParseInt(string(r[0]), 10, 64)
		if err != nil {
			return nil, fmt.Errorf("%w: candle time", ErrFetch)
		}
		var v [5]float64
		for i := range v {
			if v[i], err = num(r[i+1]); err != nil {
				return nil, err
			}
		}
		out = append(out, Candle{Start: time.Unix(ts, 0).UTC(), Interval: interval, Low: v[0], High: v[1], Open: v[2], Close: v[3]})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Start.Before(out[j].Start) })
	if err := validCandles(out, interval, now); err != nil {
		return nil, err
	}
	return out, nil
}

// CoinbaseRange fetches candles over a longer range in pages of at most 300 bars.
func (c *Client) CoinbaseRange(ctx context.Context, product string, interval time.Duration, start, end, now time.Time) ([]Candle, error) {
	var out []Candle
	page := 290 * interval
	for s := start; s.Before(end); s = s.Add(page) {
		e := s.Add(page)
		if e.After(end) {
			e = end
		}
		cs, err := c.CoinbaseCandles(ctx, product, interval, s, e, now)
		if err != nil {
			return nil, err
		}
		for _, x := range cs {
			// Pages share their boundary bar.
			if len(out) == 0 || x.Start.After(out[len(out)-1].Start) {
				out = append(out, x)
			}
		}
	}
	return out, validCandles(out, interval, now)
}

// KrakenMinuteCandles fetches Kraken's 1-minute OHLC for XBTUSD (the last 720 bars), oldest first.
func (c *Client) KrakenMinuteCandles(ctx context.Context, pair string, now time.Time) ([]Candle, error) {
	data, err := c.Get(ctx, c.url(KrakenHost, "/0/public/OHLC?"+url.Values{"pair": {pair}, "interval": {"1"}}.Encode()), "application/json")
	if err != nil {
		return nil, err
	}
	var env struct {
		Error  []string                   `json:"error"`
		Result map[string]json.RawMessage `json:"result"`
	}
	if err := decodeJSON(data, &env); err != nil {
		return nil, err
	}
	if len(env.Error) != 0 || len(env.Result) != 2 {
		return nil, fmt.Errorf("%w: kraken error or unexpected result", ErrFetch)
	}
	var out []Candle
	for k, raw := range env.Result {
		if k == "last" {
			continue
		}
		var rows [][]any
		if err := decodeJSON(raw, &rows); err != nil {
			return nil, err
		}
		for _, r := range rows {
			// [time, open, high, low, close, vwap, volume, count]
			if len(r) != 8 {
				return nil, fmt.Errorf("%w: kraken bar has %d fields", ErrFetch, len(r))
			}
			ts, ok := r[0].(json.Number)
			if !ok {
				return nil, fmt.Errorf("%w: kraken bar time", ErrFetch)
			}
			t, err := strconv.ParseInt(string(ts), 10, 64)
			if err != nil {
				return nil, fmt.Errorf("%w: kraken bar time", ErrFetch)
			}
			var v [4]float64
			for i := range v {
				s, ok := r[i+1].(string)
				if !ok {
					return nil, fmt.Errorf("%w: kraken price is not a string", ErrFetch)
				}
				if v[i], err = numStr(s); err != nil {
					return nil, err
				}
			}
			out = append(out, Candle{Start: time.Unix(t, 0).UTC(), Interval: time.Minute, Open: v[0], High: v[1], Low: v[2], Close: v[3]})
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: no kraken bars", ErrFetch)
	}
	return out, validCandles(out, time.Minute, now)
}

// FundingPoint is one hourly funding rate.
type FundingPoint struct {
	Time time.Time
	Rate float64
}

// HyperliquidFunding fetches the coin's hourly funding history since start from Hyperliquid's public info API.
func (c *Client) HyperliquidFunding(ctx context.Context, coin string, start, now time.Time) ([]FundingPoint, error) {
	data, err := c.PostJSON(ctx, c.url(HyperliquidHost, "/info"),
		map[string]any{"type": "fundingHistory", "coin": coin, "startTime": start.UnixMilli()}, "application/json")
	if err != nil {
		return nil, err
	}
	var rows []struct {
		Coin        string      `json:"coin"`
		FundingRate string      `json:"fundingRate"`
		Premium     string      `json:"premium"`
		Time        json.Number `json:"time"`
	}
	if err := decodeJSON(data, &rows); err != nil {
		return nil, err
	}
	if len(rows) > 1000 {
		return nil, fmt.Errorf("%w: too many funding points", ErrFetch)
	}
	out := make([]FundingPoint, 0, len(rows))
	for _, r := range rows {
		ms, err := strconv.ParseInt(string(r.Time), 10, 64)
		if err != nil || r.Coin != coin {
			return nil, fmt.Errorf("%w: funding point", ErrFetch)
		}
		rate, err := numStr(r.FundingRate)
		if err != nil || math.Abs(rate) > 0.05 {
			return nil, fmt.Errorf("%w: funding rate out of range", ErrFetch)
		}
		t := time.UnixMilli(ms).UTC()
		if t.Before(start.Add(-time.Hour)) || t.After(now.Add(time.Minute)) {
			return nil, fmt.Errorf("%w: funding time out of range", ErrFetch)
		}
		out = append(out, FundingPoint{Time: t, Rate: rate})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Time.Before(out[j].Time) })
	return out, nil
}

// DeribitDVOL fetches hourly DVOL index bars for the currency over [start, end].
func (c *Client) DeribitDVOL(ctx context.Context, currency string, start, end, now time.Time) ([]Candle, error) {
	q := url.Values{"currency": {currency}, "resolution": {"3600"},
		"start_timestamp": {strconv.FormatInt(start.UnixMilli(), 10)}, "end_timestamp": {strconv.FormatInt(end.UnixMilli(), 10)}}
	data, err := c.Get(ctx, c.url(DeribitHost, "/api/v2/public/get_volatility_index_data?"+q.Encode()), "application/json")
	if err != nil {
		return nil, err
	}
	var env struct {
		JSONRPC string `json:"jsonrpc"`
		Result  *struct {
			Data [][]json.Number `json:"data"`
		} `json:"result"`
		Error json.RawMessage `json:"error"`
	}
	if err := decodeJSON(data, &env); err != nil {
		return nil, err
	}
	if env.JSONRPC != "2.0" || env.Result == nil || len(env.Error) > 0 || len(env.Result.Data) > 1000 {
		return nil, fmt.Errorf("%w: deribit error or unexpected result", ErrFetch)
	}
	var out []Candle
	for _, r := range env.Result.Data {
		if len(r) != 5 {
			return nil, fmt.Errorf("%w: dvol bar has %d fields", ErrFetch, len(r))
		}
		ms, err := strconv.ParseInt(string(r[0]), 10, 64)
		if err != nil {
			return nil, fmt.Errorf("%w: dvol time", ErrFetch)
		}
		var v [4]float64
		for i := range v {
			if v[i], err = num(r[i+1]); err != nil {
				return nil, err
			}
		}
		if v[3] <= 0 || v[3] > 500 {
			return nil, fmt.Errorf("%w: dvol out of range", ErrFetch)
		}
		out = append(out, Candle{Start: time.UnixMilli(ms).UTC(), Interval: time.Hour, Open: v[0], High: v[1], Low: v[2], Close: v[3]})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Start.Before(out[j].Start) })
	return out, validCandles(out, time.Hour, now)
}
