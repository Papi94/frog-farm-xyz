package newsgate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"sort"
	"sync"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sources"
)

// Hosts the gate reads, all public and keyless.
const (
	DefiLlamaHost = "api.llama.fi"
	GDELTHost     = "api.gdeltproject.org"
)

// Poll intervals: the gate's sources change slowly, so each is fetched at most this often and the last good
// reading is served in between. A reading is still judged by its own maximum age.
const (
	hacksEvery   = 15 * time.Minute
	gdeltEvery   = 30 * time.Minute
	hacksMaxAge  = 2 * time.Hour
	gdeltMaxAge  = 36 * time.Hour
	usdtLookback = 96 * time.Hour
)

func init() {
	sources.RegisterRole(RoleCalendar, func(_ string, env sources.Env) (sdk.AnySource, error) {
		return sdk.Erase[Calendar](CalendarSource{Now: env.Now}), nil
	})
	sources.RegisterRole(RoleHacks, func(_ string, env sources.Env) (sdk.AnySource, error) {
		h := sources.NewHTTP(DefiLlamaHost)
		h.MaxBytes = 8 << 20 // the full hack list is about 0.8 MB and grows
		return sdk.Erase[Hacks](NewCached[Hacks](HacksSource{HTTP: h, Now: env.Now}, hacksEvery, env.Now)), nil
	})
	sources.RegisterRole(RoleUSDT, func(_ string, env sources.Env) (sdk.AnySource, error) {
		h := env.HTTP
		if h == nil {
			h = sources.NewHTTP(sources.CoinbaseHost)
		}
		src := sources.CoinbaseCandles{HTTP: h, Product: "USDT-USD", Interval: time.Hour, Lookback: usdtLookback, Now: env.Now}
		return sdk.Erase[sdk.Candles](Renamed[sdk.Candles]{Src: src, As: RoleUSDT}), nil
	})
	sources.RegisterRole(RoleGDELT, func(_ string, env sources.Env) (sdk.AnySource, error) {
		h := sources.NewHTTP(GDELTHost)
		h.Retries = 0 // GDELT throttles retries harder; the cache serves the last reading instead
		h.Timeout = 40 * time.Second
		if tr, ok := h.Client.Transport.(*http.Transport); ok {
			tr.ResponseHeaderTimeout = h.Timeout // GDELT's 100-day timelines take longer than the default to start
		}
		// GDELT's two slow requests do not fit a tick's fetch timeout, so they run in the background and the tick
		// reads the last result.
		c := NewCached[Panic](GDELTSource{HTTP: h, Pause: 6 * time.Second, Now: env.Now}, gdeltEvery, env.Now)
		c.Background = 2 * time.Minute
		return sdk.Erase[Panic](c), nil
	})
}

func clock(now func() time.Time) time.Time {
	if now == nil {
		return time.Now().UTC()
	}
	return now().UTC()
}

// CalendarSource serves the official calendar. It fails once the calendar no longer covers a future FOMC statement
// and CPI release, so the gate holds buys until the table is extended.
type CalendarSource struct{ Now func() time.Time }

func (CalendarSource) Name() string { return RoleCalendar }

func (s CalendarSource) Fetch(context.Context) (sdk.Reading[Calendar], error) {
	now := clock(s.Now)
	c := Official()
	if !c.Covers(now) {
		return sdk.Reading[Calendar]{}, errors.New("the release calendar has no future FOMC or CPI date")
	}
	return sdk.Reading[Calendar]{Source: RoleCalendar, At: now, FetchedAt: now, MaxAge: time.Hour, Value: c}, nil
}

// HacksSource reads DefiLlama's public hack list and keeps only the date, the amount, and whether the target is a
// CEX. Names and descriptions are never kept.
type HacksSource struct {
	HTTP *sources.HTTP
	Now  func() time.Time
}

func (HacksSource) Name() string { return RoleHacks }

func (s HacksSource) Fetch(ctx context.Context) (sdk.Reading[Hacks], error) {
	now := clock(s.Now)
	if s.HTTP == nil {
		return sdk.Reading[Hacks]{}, fmt.Errorf("%w: no client", sources.ErrFetch)
	}
	body, err := s.HTTP.GetJSON(ctx, DefiLlamaHost, "/hacks")
	if err != nil {
		return sdk.Reading[Hacks]{}, err
	}
	h, err := ParseHacks(body, now)
	if err != nil {
		return sdk.Reading[Hacks]{}, err
	}
	return sdk.Reading[Hacks]{Source: RoleHacks, At: now, FetchedAt: now, MaxAge: hacksMaxAge, Value: h}, nil
}

// ParseHacks reads the hack list: an array of records with a unix date, an amount in dollars or null, and a target
// type. It keeps records from the last 7 days and fails on an empty or malformed list.
func ParseHacks(body []byte, now time.Time) (Hacks, error) {
	var rows []struct {
		Date       *json.Number `json:"date"`
		Amount     *json.Number `json:"amount"`
		TargetType *string      `json:"targetType"`
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	if err := dec.Decode(&rows); err != nil {
		return Hacks{}, fmt.Errorf("%w: hack list does not parse", sources.ErrFetch)
	}
	if len(rows) == 0 {
		return Hacks{}, fmt.Errorf("%w: empty hack list", sources.ErrFetch)
	}
	var out Hacks
	for _, r := range rows {
		if r.Date == nil {
			return Hacks{}, fmt.Errorf("%w: hack without a date", sources.ErrFetch)
		}
		sec, err := r.Date.Int64()
		if err != nil || sec <= 0 {
			return Hacks{}, fmt.Errorf("%w: hack date", sources.ErrFetch)
		}
		day := time.Unix(sec, 0).UTC().Truncate(24 * time.Hour)
		h := Hack{Day: day, CEX: r.TargetType != nil && *r.TargetType == "CEX"}
		if r.Amount != nil {
			f, err := r.Amount.Float64()
			if err != nil || math.IsNaN(f) || f < 0 || f > 1e13 {
				return Hacks{}, fmt.Errorf("%w: hack amount", sources.ErrFetch)
			}
			h.AmountUSD = int64(f)
		}
		if now.Sub(day) > 7*24*time.Hour || day.After(now.Add(24*time.Hour)) {
			continue
		}
		out.Items = append(out.Items, h)
	}
	return out, nil
}

// GDELTSource measures broad crypto news panic from GDELT DOC 2.0 daily timelines for "(bitcoin OR ethereum)": a
// completed day panics when it had at least 50 articles, its coverage share was at least 2.5 times the median of the
// prior 90 days, and its average tone was at least one standard deviation below the prior 90 days' mean. These are
// the study's thresholds. Two requests, Pause apart, because GDELT allows about one request every 5 seconds.
type GDELTSource struct {
	HTTP  *sources.HTTP
	Pause time.Duration
	Now   func() time.Time
}

func (GDELTSource) Name() string { return RoleGDELT }

const gdeltQuery = "(bitcoin OR ethereum)"

// GDELTPoint is one daily bucket of a GDELT timeline.
type GDELTPoint struct {
	Date  string   `json:"date"`
	Value float64  `json:"value"`
	Norm  *float64 `json:"norm"`
}

func (s GDELTSource) get(ctx context.Context, mode string) ([]GDELTPoint, error) {
	q := url.Values{"query": {gdeltQuery}, "mode": {mode}, "timespan": {"100d"}, "format": {"json"}}
	body, err := s.HTTP.GetJSON(ctx, GDELTHost, "/api/v2/doc/doc?"+q.Encode())
	if err != nil {
		return nil, err
	}
	var tl struct {
		Timeline []struct {
			Data []GDELTPoint `json:"data"`
		} `json:"timeline"`
	}
	if err := json.Unmarshal(body, &tl); err != nil || len(tl.Timeline) == 0 {
		return nil, fmt.Errorf("%w: gdelt timeline", sources.ErrFetch)
	}
	return tl.Timeline[0].Data, nil
}

func (s GDELTSource) Fetch(ctx context.Context) (sdk.Reading[Panic], error) {
	now := clock(s.Now)
	if s.HTTP == nil {
		return sdk.Reading[Panic]{}, fmt.Errorf("%w: no client", sources.ErrFetch)
	}
	vol, err := s.get(ctx, "timelinevolraw")
	if err != nil {
		return sdk.Reading[Panic]{}, err
	}
	select {
	case <-ctx.Done():
		return sdk.Reading[Panic]{}, ctx.Err()
	case <-time.After(s.Pause):
	}
	tone, err := s.get(ctx, "timelinetone")
	if err != nil {
		return sdk.Reading[Panic]{}, err
	}
	p, last, err := PanicOf(vol, tone, now)
	if err != nil {
		return sdk.Reading[Panic]{}, err
	}
	return sdk.Reading[Panic]{Source: RoleGDELT, At: last, FetchedAt: now, MaxAge: gdeltMaxAge, Value: p}, nil
}

// PanicOf applies the panic test to every completed day with enough history and returns the panic days, oldest
// first, and the end of the newest completed day.
func PanicOf(vol, tone []GDELTPoint, now time.Time) (Panic, time.Time, error) {
	today := now.UTC().Truncate(24 * time.Hour)
	type day struct {
		share, raw, tone float64
		hasTone          bool
	}
	days := map[int64]*day{}
	parse := func(p GDELTPoint) (int64, bool) {
		t, err := time.Parse("20060102T150405Z", p.Date)
		if err != nil || math.IsNaN(p.Value) || math.IsInf(p.Value, 0) {
			return 0, false
		}
		d := t.UTC().Truncate(24 * time.Hour)
		if !d.Before(today) {
			return 0, false // the still-forming day is never used
		}
		return d.Unix(), true
	}
	for _, p := range vol {
		k, ok := parse(p)
		if !ok {
			continue
		}
		norm := 1.0
		if p.Norm != nil && *p.Norm > 1 {
			norm = *p.Norm
		}
		days[k] = &day{share: p.Value / norm * 1e6, raw: p.Value}
	}
	for _, p := range tone {
		if k, ok := parse(p); ok && days[k] != nil {
			days[k].tone, days[k].hasTone = p.Value, true
		}
	}
	keys := make([]int64, 0, len(days))
	for k := range days {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	if len(keys) < 61 {
		return Panic{}, time.Time{}, fmt.Errorf("%w: too few gdelt days", sources.ErrFetch)
	}
	var out Panic
	for i := 60; i < len(keys); i++ {
		d := days[keys[i]]
		lo := max(0, i-90)
		var shares, tones []float64
		for _, k := range keys[lo:i] {
			shares = append(shares, days[k].share)
			if days[k].hasTone {
				tones = append(tones, days[k].tone)
			}
		}
		sort.Float64s(shares)
		med := shares[len(shares)/2]
		if len(shares)%2 == 0 {
			med = (shares[len(shares)/2-1] + shares[len(shares)/2]) / 2
		}
		if med <= 0 || !d.hasTone || len(tones) < 30 {
			continue
		}
		m := 0.0
		for _, t := range tones {
			m += t
		}
		m /= float64(len(tones))
		sd := 0.0
		for _, t := range tones {
			sd += (t - m) * (t - m)
		}
		sd = math.Sqrt(sd / float64(len(tones)-1))
		ratio := d.share / med
		if sd > 1e-6 && d.raw >= 50 && ratio >= 2.5 && (d.tone-m)/sd <= -1 {
			out.Days = append(out.Days, PanicDay{Day: time.Unix(keys[i], 0).UTC(), RatioBps: int64(ratio * 10_000)})
		}
	}
	return out, time.Unix(keys[len(keys)-1], 0).UTC().Add(24 * time.Hour), nil
}

// Cached serves a source's last good reading between fetches, fetching at most every Every. A failed fetch returns
// the last good reading when there is one, so a throttled host degrades to slightly older data; the reading's own
// maximum age still decides whether the gate may use it.
type Cached[T any] struct {
	src   sdk.SignalSource[T]
	every time.Duration
	now   func() time.Time
	// Background, when set, refreshes in a goroutine bounded by this timeout instead of on the tick: Fetch returns
	// the last good reading at once, or an error until the first refresh lands.
	Background time.Duration

	mu       sync.Mutex
	last     *sdk.Reading[T]
	at       time.Time
	inFlight bool
}

// NewCached wraps src.
func NewCached[T any](src sdk.SignalSource[T], every time.Duration, now func() time.Time) *Cached[T] {
	return &Cached[T]{src: src, every: every, now: now}
}

func (c *Cached[T]) Name() string { return c.src.Name() }

func (c *Cached[T]) Fetch(ctx context.Context) (sdk.Reading[T], error) {
	if c.Background > 0 {
		return c.fetchBackground()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	now := clock(c.now)
	if c.last != nil && now.Sub(c.at) < c.every {
		return *c.last, nil
	}
	r, err := c.src.Fetch(ctx)
	if err != nil {
		if c.last != nil {
			// Wait a full interval before asking a failing host again.
			c.at = now
			return *c.last, nil
		}
		return r, err
	}
	c.last, c.at = &r, now
	return r, nil
}

func (c *Cached[T]) fetchBackground() (sdk.Reading[T], error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := clock(c.now)
	if !c.inFlight && (c.at.IsZero() || now.Sub(c.at) >= c.every) {
		c.inFlight, c.at = true, now
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), c.Background)
			defer cancel()
			r, err := c.src.Fetch(ctx)
			c.mu.Lock()
			defer c.mu.Unlock()
			c.inFlight = false
			if err == nil {
				c.last = &r
			}
		}()
	}
	if c.last == nil {
		return sdk.Reading[T]{}, fmt.Errorf("%w: first reading pending", sources.ErrFetch)
	}
	return *c.last, nil
}

// Renamed serves a source under another signal name.
type Renamed[T any] struct {
	Src sdk.SignalSource[T]
	As  string
}

func (r Renamed[T]) Name() string { return r.As }

func (r Renamed[T]) Fetch(ctx context.Context) (sdk.Reading[T], error) {
	v, err := r.Src.Fetch(ctx)
	v.Source = r.As
	return v, err
}
