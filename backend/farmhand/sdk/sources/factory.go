package sources

import (
	"fmt"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// Env is what the factory needs to build the built-in sources.
type Env struct {
	// HTTP is shared by the Coinbase sources. NewHTTP(CoinbaseHost) when nil.
	HTTP *HTTP
	// Caller and Feeds serve chainlink.round: Feeds maps a market, such as "BTC-USD", to its USD feed.
	Caller Caller
	Feeds  map[string]common.Address
	Now    func() time.Time
}

// Lookbacks for the candle roles. The hourly window covers a 24-hour change with room for missing bars; the daily
// window covers the longest look-back Trench Digger allows, 90 days, with room to spare.
const (
	HourlyLookback = 72 * time.Hour
	DailyLookback  = 120 * 24 * time.Hour
)

// Build makes the built-in source for a role and market.
func Build(role, market string, env Env) (sdk.AnySource, error) {
	if env.HTTP == nil {
		env.HTTP = NewHTTP(CoinbaseHost)
	}
	switch role {
	case sdk.RoleCoinbaseTicker:
		return sdk.Erase[sdk.Price](CoinbaseTicker{HTTP: env.HTTP, Product: market, Now: env.Now}), nil
	case sdk.RoleCoinbaseHourly:
		return sdk.Erase[sdk.Candles](CoinbaseCandles{HTTP: env.HTTP, Product: market, Interval: time.Hour, Lookback: HourlyLookback, Now: env.Now}), nil
	case sdk.RoleCoinbaseDaily:
		return sdk.Erase[sdk.Candles](CoinbaseCandles{HTTP: env.HTTP, Product: market, Interval: 24 * time.Hour, Lookback: DailyLookback, Now: env.Now}), nil
	case sdk.RoleChainlinkRound:
		feed, ok := env.Feeds[market]
		if !ok || env.Caller == nil {
			return nil, fmt.Errorf("no Chainlink feed configured for %s", market)
		}
		src := NewChainlinkRound(env.Caller, feed, market, 0)
		src.Now = env.Now
		return sdk.Erase[sdk.Round](src), nil
	}
	return nil, fmt.Errorf("no built-in source for role %q", role)
}

// ForNeeds builds one source per need and market. Per-asset needs get one source per market; other needs get one
// source named by the role. It fails if any need has no built-in source, so a misconfigured Farmhand stops at
// startup instead of holding on every tick.
func ForNeeds(needs []sdk.SignalNeed, markets []string, env Env) ([]sdk.AnySource, error) {
	var out []sdk.AnySource
	seen := map[string]bool{}
	for _, n := range needs {
		ms := markets
		if !n.PerAsset {
			ms = []string{""}
		}
		for _, m := range ms {
			src, err := Build(n.Role, m, env)
			if err != nil {
				return nil, err
			}
			if want := n.Key(m); src.Name() != want {
				return nil, fmt.Errorf("source for %s is named %s", want, src.Name())
			}
			if !seen[src.Name()] {
				seen[src.Name()] = true
				out = append(out, src)
			}
		}
	}
	return out, nil
}
