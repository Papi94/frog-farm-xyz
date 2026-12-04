package sources

import (
	"fmt"
	"regexp"
	"sort"
	"sync"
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
	// ClockSkew is how far after now a ticker or round time may be: zero means DefaultClockSkew, negative none.
	ClockSkew time.Duration
}

// Lookbacks for the candle roles. The hourly window covers a 24-hour change with room for missing bars; the daily
// window covers the longest look-back Trench Digger allows, 90 days, with room to spare.
const (
	HourlyLookback = 72 * time.Hour
	DailyLookback  = 120 * 24 * time.Hour
)

// Builder makes the source for one market of a role.
type Builder func(market string, env Env) (sdk.AnySource, error)

var (
	rolesMu sync.RWMutex
	roles   = map[string]Builder{}
)

// RegisterRole adds a source role, so strategies can declare it in their SignalNeeds and the runner can build it.
// Call it from an init function. It panics on a malformed or duplicate role. The source it builds must be named
// sdk.SignalKey(role, market) for per-asset roles, or the role itself.
func RegisterRole(role string, b Builder) {
	if b == nil || (sdk.SignalNeed{Role: role}).Key("") != role || !rolePattern.MatchString(role) {
		panic("sources.RegisterRole: invalid role " + role)
	}
	rolesMu.Lock()
	defer rolesMu.Unlock()
	if _, dup := roles[role]; dup {
		panic("sources.RegisterRole: duplicate role " + role)
	}
	roles[role] = b
}

// Roles lists the registered source roles, sorted.
func Roles() []string {
	rolesMu.RLock()
	defer rolesMu.RUnlock()
	out := make([]string, 0, len(roles))
	for r := range roles {
		out = append(out, r)
	}
	sort.Strings(out)
	return out
}

var rolePattern = regexp.MustCompile(`^[a-z][a-z0-9]*(\.[a-z0-9]+)*$`)

func init() {
	RegisterRole(sdk.RoleCoinbaseTicker, func(market string, env Env) (sdk.AnySource, error) {
		return sdk.Erase[sdk.Price](CoinbaseTicker{HTTP: env.HTTP, Product: market, Now: env.Now, ClockSkew: env.ClockSkew}), nil
	})
	RegisterRole(sdk.RoleCoinbaseHourly, func(market string, env Env) (sdk.AnySource, error) {
		return sdk.Erase[sdk.Candles](CoinbaseCandles{HTTP: env.HTTP, Product: market, Interval: time.Hour, Lookback: HourlyLookback, Now: env.Now}), nil
	})
	RegisterRole(sdk.RoleCoinbaseDaily, func(market string, env Env) (sdk.AnySource, error) {
		return sdk.Erase[sdk.Candles](CoinbaseCandles{HTTP: env.HTTP, Product: market, Interval: 24 * time.Hour, Lookback: DailyLookback, Now: env.Now}), nil
	})
	RegisterRole(sdk.RoleChainlinkRound, func(market string, env Env) (sdk.AnySource, error) {
		feed, ok := env.Feeds[market]
		if !ok || env.Caller == nil || feed == (common.Address{}) {
			return nil, fmt.Errorf("no Chainlink feed configured for %s", market)
		}
		src := NewChainlinkRound(env.Caller, feed, market, 0)
		src.Now, src.ClockSkew = env.Now, env.ClockSkew
		return sdk.Erase[sdk.Round](src), nil
	})
}

// Build makes the registered source for a role and market.
func Build(role, market string, env Env) (sdk.AnySource, error) {
	if env.HTTP == nil {
		env.HTTP = NewHTTP(CoinbaseHost)
	}
	rolesMu.RLock()
	b, ok := roles[role]
	rolesMu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("no source registered for role %q", role)
	}
	return b(market, env)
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
			if n.PerAsset && !ValidMarket(m) {
				return nil, fmt.Errorf("invalid market %q; use a name such as BTC-USD", m)
			}
			if feed, listed := env.Feeds[m]; n.Role == sdk.RoleChainlinkRound && listed && feed == (common.Address{}) {
				// The market's token has no Chainlink feed. The engine waits for no round for a token whose price
				// check is off, and strategies skip their Chainlink cross-check with a typed reason.
				continue
			}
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
