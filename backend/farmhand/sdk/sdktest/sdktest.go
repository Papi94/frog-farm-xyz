// Package sdktest builds Snapshots for strategy tests. A builder starts from a healthy Hedera-testnet-like setup (a
// tUSDC stable, a tWBTC asset on the BTC-USD market, a live buy grant of 20 tUSDC per trade and 200 in total, fresh
// oracle prices) and each method changes one thing, so a test states only what it is about.
package sdktest

import (
	"context"
	"math/big"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// Builder makes a Snapshot.
type Builder struct{ s sdk.Snapshot }

// Defaults used by New.
const (
	StableSymbol = "tUSDC"
	AssetSymbol  = "tWBTC"
	Market       = "BTC-USD"
)

// USDC returns an amount of the 6-decimal stable in raw units, such as USDC(20) for 20 tUSDC.
func USDC(v int64) *big.Int { return new(big.Int).Mul(big.NewInt(v), big.NewInt(1_000_000)) }

// New starts a snapshot at now with the asset priced at priceE8 on the vault oracle.
func New(now time.Time, priceE8 int64) *Builder {
	b := &Builder{s: sdk.Snapshot{
		Now: now, ChainID: 296, Vault: "0x00000000000000000000000000000000000000aa", Block: 1, BlockTime: now,
		Stable: sdk.Token{
			Symbol: StableSymbol, Address: "0x00000000000000000000000000000000000000c1", Decimals: 6,
			Balance: USDC(1000), SpreadBps: 100,
			Oracle: &sdk.OraclePrice{PriceE8: 100_000_000, UpdatedAt: now.Add(-time.Hour), Usable: true},
		},
		Book:    sdk.Book{Source: "audit", Readable: true},
		Signals: map[string]sdk.Signal{},
	}}
	b.s.Asset = sdk.Asset{
		Token: sdk.Token{
			Symbol: AssetSymbol, Address: "0x00000000000000000000000000000000000000b7", Decimals: 8,
			Balance: new(big.Int), SpreadBps: 100,
			Oracle: &sdk.OraclePrice{PriceE8: priceE8, UpdatedAt: now.Add(-time.Hour), Usable: true},
		},
		Market: Market,
		Buy: &sdk.Grant{
			ID: big.NewInt(1), Exists: true, TokenIn: b.s.Stable.Address, TokenOut: "0x00000000000000000000000000000000000000b7",
			MaxPerTrade: USDC(20), Budget: USDC(200), Remaining: USDC(200), Expiry: now.Add(14 * 24 * time.Hour),
			AdapterEnabled: true, Window: sdk.Window{Limit: 1, Seconds: 21600, Remaining: 1},
		},
	}
	return b
}

// Grant edits the buy grant.
func (b *Builder) Grant(edit func(g *sdk.Grant)) *Builder { edit(b.s.Asset.Buy); return b }

// SellGrant adds a live sell grant with the given cap and budget in asset raw units.
func (b *Builder) SellGrant(maxPerTrade, budget *big.Int) *Builder {
	b.s.Asset.Sell = &sdk.Grant{
		ID: big.NewInt(2), Exists: true, TokenIn: b.s.Asset.Token.Address, TokenOut: b.s.Stable.Address,
		MaxPerTrade: maxPerTrade, Budget: budget, Remaining: new(big.Int).Set(budget),
		Expiry: b.s.Now.Add(14 * 24 * time.Hour), AdapterEnabled: true, Window: sdk.Window{Limit: 1, Seconds: 21600, Remaining: 1},
	}
	return b
}

// StableBalance sets the vault's stable balance in raw units.
func (b *Builder) StableBalance(v *big.Int) *Builder { b.s.Stable.Balance = v; return b }

// AssetBalance sets the vault's asset balance in raw units.
func (b *Builder) AssetBalance(v *big.Int) *Builder { b.s.Asset.Token.Balance = v; return b }

// Oracle edits the asset's vault oracle reading.
func (b *Builder) Oracle(edit func(o *sdk.OraclePrice)) *Builder {
	edit(b.s.Asset.Token.Oracle)
	return b
}

// Signal sets a raw signal.
func (b *Builder) Signal(key string, at time.Time, maxAge time.Duration, value any) *Builder {
	b.s.Signals[key] = sdk.Signal{Source: key, At: at, FetchedAt: b.s.Now, MaxAge: maxAge, Value: value}
	return b
}

// Ticker sets a Coinbase ticker reading for the default market, age old.
func (b *Builder) Ticker(priceE8 int64, age time.Duration) *Builder {
	return b.Signal(sdk.SignalKey(sdk.RoleCoinbaseTicker, Market), b.s.Now.Add(-age), 5*time.Minute, sdk.Price{PriceE8: priceE8})
}

// Round sets a Chainlink round reading for the default market, age old.
func (b *Builder) Round(priceE8 int64, age time.Duration) *Builder {
	at := b.s.Now.Add(-age)
	return b.Signal(sdk.SignalKey(sdk.RoleChainlinkRound, Market), at, 25*time.Hour,
		sdk.Round{Feed: "0x00000000000000000000000000000000000000f1", RoundID: "1", AnswerE8: priceE8, Decimals: 8, UpdatedAt: at})
}

// Hourly sets completed hourly candles whose closes are given oldest first, the last ending at the current hour.
func (b *Builder) Hourly(closes ...int64) *Builder {
	return b.Signal(sdk.SignalKey(sdk.RoleCoinbaseHourly, Market), b.s.Now.Truncate(time.Hour), 2*time.Hour,
		candles(b.s.Now.Truncate(time.Hour), time.Hour, closes))
}

// Daily sets completed daily candles whose closes (also used as highs) are given oldest first, the last ending at
// the start of today.
func (b *Builder) Daily(closes ...int64) *Builder {
	end := b.s.Now.Truncate(24 * time.Hour)
	return b.Signal(sdk.SignalKey(sdk.RoleCoinbaseDaily, Market), end, 48*time.Hour, candles(end, 24*time.Hour, closes))
}

func candles(end time.Time, step time.Duration, closes []int64) sdk.Candles {
	out := make(sdk.Candles, len(closes))
	for i, c := range closes {
		start := end.Add(-time.Duration(len(closes)-i) * step)
		out[i] = sdk.Candle{Start: start, Interval: step, LowE8: c, HighE8: c, OpenE8: c, CloseE8: c}
	}
	return out
}

// Trade adds a buy to the book, age ago.
func (b *Builder) Trade(age time.Duration, side sdk.Action, amountIn *big.Int) *Builder {
	b.s.Book.Trades = append(b.s.Book.Trades, sdk.Trade{Time: b.s.Now.Add(-age), Side: side, Asset: AssetSymbol, Amount: amountIn})
	return b
}

// Edit applies any other change.
func (b *Builder) Edit(edit func(s *sdk.Snapshot)) *Builder { edit(&b.s); return b }

// Build returns a deep copy of the snapshot.
func (b *Builder) Build() sdk.Snapshot { return b.s.Clone() }

// Evaluate builds an engine for spec with settings and evaluates snap, failing the test if the engine cannot be
// built.
func Evaluate(t testing.TB, spec sdk.Spec, settings string, snap sdk.Snapshot) sdk.Outcome {
	t.Helper()
	e, err := sdk.NewEngine(spec, []byte(settings), sdk.Options{})
	if err != nil {
		t.Fatalf("engine: %v", err)
	}
	return e.Evaluate(context.Background(), snap)
}
