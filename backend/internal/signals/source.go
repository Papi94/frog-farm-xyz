package signals

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/chainlink"
)

// Reading is one typed fetch result with its provenance: the source name, the time the data describes, when it was
// fetched, and how long it stays fresh. Fetchers return data only; strategy logic (scoring, bands, rules) lives with
// the strategy.
type Reading[T any] struct {
	Source    string        `json:"source"`
	At        time.Time     `json:"at"`
	FetchedAt time.Time     `json:"fetchedAt"`
	MaxAge    time.Duration `json:"maxAge"`
	Value     T             `json:"value"`
}

// Fresh reports whether the reading's data is at most MaxAge old at now (and not from the future).
func (r Reading[T]) Fresh(now time.Time) bool {
	return !r.At.IsZero() && !r.At.After(now) && now.Sub(r.At) <= r.MaxAge
}

// Source fetches one kind of reading. Implementations bound their own time, size, and parsing, and return an error
// rather than a partial reading.
type Source[T any] interface {
	Name() string
	Fetch(ctx context.Context) (Reading[T], error)
}

// ErrEmpty marks a fetch that returned no data.
var ErrEmpty = errors.New("source returned no data")

// Clock returns the current time; sources take one so tests and replays can fix it.
type Clock func() time.Time

func (c Clock) now() time.Time {
	if c == nil {
		return time.Now().UTC()
	}
	return c()
}

// CandleSource fetches candles from Coinbase Exchange (Venue "coinbase", any granularity and lookback) or Kraken
// (Venue "kraken", 1-minute bars). The reading's time is the end of the latest completed bar.
type CandleSource struct {
	Client   *Client
	Venue    string
	Product  string
	Interval time.Duration
	Lookback time.Duration
	MaxAge   time.Duration
	Now      Clock
}

func (s CandleSource) Name() string { return fmt.Sprintf("%s:%s:%s", s.Venue, s.Product, s.Interval) }

func (s CandleSource) Fetch(ctx context.Context) (Reading[[]Candle], error) {
	now := s.Now.now()
	var cs []Candle
	var err error
	switch s.Venue {
	case "coinbase":
		start := now.Add(-s.Lookback).Truncate(s.Interval)
		cs, err = s.Client.CoinbaseRange(ctx, s.Product, s.Interval, start, now, now)
	case "kraken":
		if s.Interval != time.Minute {
			return Reading[[]Candle]{}, fmt.Errorf("%w: kraken source serves 1-minute bars", ErrFetch)
		}
		cs, err = s.Client.KrakenMinuteCandles(ctx, s.Product, now)
	default:
		return Reading[[]Candle]{}, fmt.Errorf("%w: unknown venue", ErrFetch)
	}
	if err != nil {
		return Reading[[]Candle]{}, err
	}
	done := lastCompleted(cs, now)
	if len(done) == 0 {
		return Reading[[]Candle]{}, ErrEmpty
	}
	return Reading[[]Candle]{Source: s.Name(), At: done[len(done)-1].End(), FetchedAt: now, MaxAge: s.MaxAge, Value: cs}, nil
}

// FundingSource fetches Hyperliquid hourly funding since Lookback ago. The reading's time is the latest point.
type FundingSource struct {
	Client   *Client
	Coin     string
	Lookback time.Duration
	MaxAge   time.Duration
	Now      Clock
}

func (s FundingSource) Name() string { return "hyperliquid:funding:" + s.Coin }

func (s FundingSource) Fetch(ctx context.Context) (Reading[[]FundingPoint], error) {
	now := s.Now.now()
	pts, err := s.Client.HyperliquidFunding(ctx, s.Coin, now.Add(-s.Lookback), now)
	if err != nil {
		return Reading[[]FundingPoint]{}, err
	}
	if len(pts) == 0 {
		return Reading[[]FundingPoint]{}, ErrEmpty
	}
	return Reading[[]FundingPoint]{Source: s.Name(), At: pts[len(pts)-1].Time, FetchedAt: now, MaxAge: s.MaxAge, Value: pts}, nil
}

// DVOLSource fetches Deribit's hourly volatility index bars. The reading's time is the latest bar's start.
type DVOLSource struct {
	Client   *Client
	Currency string
	Lookback time.Duration
	MaxAge   time.Duration
	Now      Clock
}

func (s DVOLSource) Name() string { return "deribit:dvol:" + s.Currency }

func (s DVOLSource) Fetch(ctx context.Context) (Reading[[]Candle], error) {
	now := s.Now.now()
	bars, err := s.Client.DeribitDVOL(ctx, s.Currency, now.Add(-s.Lookback), now, now)
	if err != nil {
		return Reading[[]Candle]{}, err
	}
	if len(bars) == 0 {
		return Reading[[]Candle]{}, ErrEmpty
	}
	return Reading[[]Candle]{Source: s.Name(), At: bars[len(bars)-1].Start, FetchedAt: now, MaxAge: s.MaxAge, Value: bars}, nil
}

// RoundSource reads a Chainlink feed's latest round. The reading's time is the round's updatedAt.
type RoundSource struct {
	Rounds *chainlink.Reader
	Chain  string
	Pair   string
	Feed   common.Address
	MaxAge time.Duration
	Now    Clock
}

func (s RoundSource) Name() string { return "chainlink:" + s.Chain + ":" + s.Pair }

func (s RoundSource) Fetch(ctx context.Context) (Reading[chainlink.Round], error) {
	now := s.Now.now()
	rd, err := s.Rounds.Latest(ctx, s.Feed)
	if err != nil {
		return Reading[chainlink.Round]{}, err
	}
	return Reading[chainlink.Round]{Source: s.Name(), At: rd.UpdatedAt, FetchedAt: now, MaxAge: s.MaxAge, Value: rd}, nil
}

// MarketSources are the sources FetchMarket reads.
type MarketSources struct {
	CoinbaseMinute, KrakenMinute, CoinbaseDaily, CoinbaseHourly Source[[]Candle]
	Funding                                                     Source[[]FundingPoint]
	DVOL                                                        Source[[]Candle]
}

// DefaultMarketSources are Weathervane's BTC sources on the client.
func DefaultMarketSources(c *Client, now Clock) MarketSources {
	return MarketSources{
		CoinbaseMinute: CandleSource{Client: c, Venue: "coinbase", Product: "BTC-USD", Interval: time.Minute, Lookback: 30 * time.Minute, MaxAge: 15 * time.Minute, Now: now},
		KrakenMinute:   CandleSource{Client: c, Venue: "kraken", Product: "XBTUSD", Interval: time.Minute, MaxAge: 15 * time.Minute, Now: now},
		CoinbaseDaily:  CandleSource{Client: c, Venue: "coinbase", Product: "BTC-USD", Interval: 24 * time.Hour, Lookback: 40 * 24 * time.Hour, MaxAge: 48 * time.Hour, Now: now},
		CoinbaseHourly: CandleSource{Client: c, Venue: "coinbase", Product: "BTC-USD", Interval: time.Hour, Lookback: 32 * 24 * time.Hour, MaxAge: 2 * time.Hour, Now: now},
		Funding:        FundingSource{Client: c, Coin: "BTC", Lookback: 25 * time.Hour, MaxAge: 2 * time.Hour, Now: now},
		DVOL:           DVOLSource{Client: c, Currency: "BTC", Lookback: 3 * time.Hour, MaxAge: 2 * time.Hour, Now: now},
	}
}
