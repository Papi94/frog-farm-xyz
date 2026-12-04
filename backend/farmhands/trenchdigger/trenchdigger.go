// Package trenchdigger is Trench Digger, the reference Farmhand built only on the SDK. It buys when the market dips by
// the amounts the owner sets, and never sells:
//
//   - drop24hPct: the price is down at least X% over 24 hours;
//   - belowHighPct: the price is at least Y% below its N-day high;
//   - belowAvgPct: the price is at least Z% below its N-day average.
//
// Any one trigger firing makes a buy due. The buy is buySize of the stable, and with deeperDipMultiplier set, a dip at
// least twice the firing trigger's threshold buys buySize x m and three times buys buySize x m x m. The engine clamps
// every size to the permit. A cooldown and a daily limit pace the buys.
//
// Prices: the triggers read Coinbase's public market data by default, and the current price is always cross-checked
// against the asset's Chainlink round. When the two differ by maxSourceGapPct or more, it holds. With priceSource
// chainlink, the current price is the Chainlink round and Coinbase is the cross-check; the history behind the
// look-back triggers always comes from Coinbase candles.
//
// Every skip has a typed reason, and every reason has a plain-language journal line.
package trenchdigger

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/guards"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate"
)

// Registry key, version, and rulebook.
const (
	Name     = "trench-digger"
	Version  = "1.0.0"
	Rulebook = "trench-digger-1.0.0"
)

// Reason codes.
const (
	// Buys: the firing trigger, plus deeper-dip when a size tier applied.
	CodeDip24h     sdk.Code = "dip-24h"
	CodeBelowHigh  sdk.Code = "below-high"
	CodeBelowAvg   sdk.Code = "below-avg"
	CodeDeeperDip  sdk.Code = "deeper-dip"
	CodeNoDip      sdk.Code = "no-dip"
	CodeCooldown   sdk.Code = "cooldown"
	CodeMaxBuys    sdk.Code = "max-buys-today"
	CodeSourceGap  sdk.Code = "source-gap"
	CodeNoHistory  sdk.Code = "history-missing"
	CodeMismatch   sdk.Code = "settings-mismatch"
	CodeBookUnread sdk.Code = "book-unreadable"
)

// journal is the plain-language catalog. No parentheses and no em dashes.
var journal = map[sdk.Code]string{
	CodeDip24h:     "Bought {amount} of {asset}. {asset} dropped {drop} in 24 hours.",
	CodeBelowHigh:  "Bought {amount} of {asset}. {asset} is {below} below its {days} day high of {high}.",
	CodeBelowAvg:   "Bought {amount} of {asset}. {asset} is {below} below its {days} day average of {avg}.",
	CodeDeeperDip:  "The dip was at least {times} times the trigger, so the buy asked for {size} instead of {base}.",
	CodeNoDip:      "Held. No dip big enough yet. The closest trigger waits for {need} and {asset} is down {depth}.",
	CodeCooldown:   "Held. The last buy was less than {every} ago. Next buy can happen after {next}.",
	CodeMaxBuys:    "Held. Already bought {count} times in the last 24 hours, the most allowed.",
	CodeSourceGap:  "Held. Coinbase and Chainlink disagree on the {asset} price by {gap}, at or above the {limit} limit.",
	CodeNoHistory:  "Held. Not enough price history to check the {trigger} trigger.",
	CodeMismatch:   "Held. The settings do not match this vault, chain or asset.",
	CodeBookUnread: "Held. Past buys could not be read, so the pace cannot be checked.",
}

// Signals Trench Digger reads, per asset market. The ticker and the round are required because every tick
// cross-checks them; candles are optional, and a trigger whose history is missing does not fire.
var signals = []sdk.SignalNeed{
	{Role: sdk.RoleCoinbaseTicker, PerAsset: true, Required: true},
	{Role: sdk.RoleChainlinkRound, PerAsset: true, Required: true},
	{Role: sdk.RoleCoinbaseHourly, PerAsset: true},
	{Role: sdk.RoleCoinbaseDaily, PerAsset: true},
}

// Spec returns Trench Digger's registry entry.
func Spec() sdk.Spec {
	codes := []sdk.Code{sdk.CodeSourceStale, sdk.CodeConfigError}
	for c := range journal {
		codes = append(codes, c)
	}
	spec := sdk.Spec{
		Name: Name, Title: "Trench Digger", Version: Version, Rulebook: Rulebook,
		Settings: sdk.CodecFunc(SettingsSchema, DecodeSettings),
		Signals:  signals,
		Sells:    false,
		Roster:   true,
		OverCap:  sdk.OverCapClamp,
		Codes:    codes,
		Journal:  journal,
		Build: func(v any) (sdk.Parts, error) {
			s, ok := v.(Settings)
			if !ok {
				return sdk.Parts{}, errors.New("settings are not trench-digger.v1")
			}
			parts := sdk.Parts{
				Strategy: &Strategy{s: s},
				Guards: []sdk.Guard{
					guards.BookReadable{Code: CodeBookUnread},
					guards.Cooldown{Side: sdk.ActionBuy, Every: time.Duration(s.CooldownHours) * time.Hour, Code: CodeCooldown},
					guards.DailyLimit{Side: sdk.ActionBuy, Max: s.MaxBuysPerDay, Code: CodeMaxBuys},
				},
			}
			if s.NewsGate {
				parts.Guards = append(parts.Guards, newsgate.Guard{})
			}
			return parts, nil
		},
	}
	newsgate.AddTo(&spec)
	return spec
}

func init() { sdk.Register(Spec()) }

// Strategy is Trench Digger's decision rule.
type Strategy struct{ s Settings }

// New returns the strategy for decoded settings, for tests and backtests.
func New(s Settings) *Strategy { return &Strategy{s: s} }

func (t *Strategy) Name() string    { return Name }
func (t *Strategy) Version() string { return Version }

// Decide checks the settings against the snapshot, cross-checks the two price sources, evaluates every trigger, and
// buys on the deepest one that fires.
func (t *Strategy) Decide(_ context.Context, snap sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	hold := func(r sdk.Reason) (sdk.Intent, []sdk.Reason) { return sdk.Hold(), []sdk.Reason{r} }
	s := t.s
	asset := snap.Asset
	if snap.ChainID != s.ChainID || !strings.EqualFold(snap.Stable.Address, s.Stable) || !t.listed(asset.Token.Address) {
		return hold(sdk.R(CodeMismatch))
	}
	market := asset.Market

	tick, okT := sdk.FreshSignal[sdk.Price](snap, sdk.SignalKey(sdk.RoleCoinbaseTicker, market))
	round, okR := sdk.FreshSignal[sdk.Round](snap, sdk.SignalKey(sdk.RoleChainlinkRound, market))
	if !okT {
		return hold(sdk.R(sdk.CodeSourceStale, sdk.Name("source", sdk.SignalKey(sdk.RoleCoinbaseTicker, market))))
	}
	if !okR {
		return hold(sdk.R(sdk.CodeSourceStale, sdk.Name("source", sdk.SignalKey(sdk.RoleChainlinkRound, market))))
	}
	if gap := sdk.GapBps(tick.Value.PriceE8, round.Value.AnswerE8); gap >= s.MaxSourceGapBps {
		return hold(sdk.R(CodeSourceGap, sdk.Bps("gap", gap), sdk.Bps("limit", s.MaxSourceGapBps),
			sdk.PriceE8("coinbase", tick.Value.PriceE8), sdk.PriceE8("chainlink", round.Value.AnswerE8)))
	}
	price := tick.Value.PriceE8
	if s.PriceSource == SourceChainlink {
		price = round.Value.AnswerE8
	}

	hourly, okH := sdk.FreshSignal[sdk.Candles](snap, sdk.SignalKey(sdk.RoleCoinbaseHourly, market))
	daily, okD := sdk.FreshSignal[sdk.Candles](snap, sdk.SignalKey(sdk.RoleCoinbaseDaily, market))
	var hs, ds sdk.Candles
	if okH {
		hs = hourly.Value
	}
	if okD {
		ds = daily.Value
	}

	var best *Eval
	var closest *Eval
	var missing *Trigger
	for i := range s.Triggers {
		tr := s.Triggers[i]
		ev, ok := Evaluate(tr, snap.Now, price, hs, ds)
		if !ok {
			if missing == nil {
				missing = &tr
			}
			continue
		}
		if ev.Fired() {
			if best == nil || ev.Ratio().Cmp(best.Ratio()) > 0 {
				best = &ev
			}
		} else if closest == nil || ev.Ratio().Cmp(closest.Ratio()) > 0 {
			closest = &ev
		}
	}
	if best == nil {
		if missing != nil {
			return hold(sdk.R(CodeNoHistory, sdk.Name("trigger", missing.Kind)))
		}
		depth := closest.DepthBps
		if depth < 0 {
			depth = 0
		}
		return hold(sdk.R(CodeNoDip, sdk.Name("trigger", closest.Trigger.Kind), sdk.Bps("need", closest.Trigger.Bps),
			sdk.Bps("depth", depth), sdk.PriceE8("price", price)))
	}

	size, err := sdk.ParseUnits(s.BuySize, snap.Stable.Decimals)
	if err != nil {
		return hold(sdk.R(sdk.CodeConfigError))
	}
	tier := best.Tier(s.MultiplierBps)
	reasons := []sdk.Reason{best.Reason(price)}
	if tier > 0 {
		base := new(big.Int).Set(size)
		for range tier {
			size = sdk.MulRatio(size, s.MultiplierBps, 10_000)
		}
		sym, dec := snap.Stable.Symbol, snap.Stable.Decimals
		reasons = append(reasons, sdk.R(CodeDeeperDip, sdk.Count("times", int64(tier+1)), sdk.Count("tier", int64(tier)),
			sdk.Amount("size", size, dec, sym), sdk.Amount("base", base, dec, sym)))
	}
	return sdk.Buy(asset.Token.Symbol, size), reasons
}

func (t *Strategy) listed(addr string) bool {
	for _, a := range t.s.Assets {
		if strings.EqualFold(a, addr) {
			return true
		}
	}
	return false
}

// Eval is one trigger's state at a price.
type Eval struct {
	Trigger Trigger
	// RefE8 is the reference price: 24 hours ago, the N-day high, or the N-day average.
	RefE8 int64
	// DepthBps is how far the price is below the reference.
	DepthBps int64
}

// Fired reports whether the dip reaches the trigger.
func (e Eval) Fired() bool { return e.DepthBps >= e.Trigger.Bps }

// Ratio is depth over threshold, used to pick the deepest trigger.
func (e Eval) Ratio() *big.Rat { return big.NewRat(e.DepthBps, e.Trigger.Bps) }

// Tier is the size tier: 2 at three times the threshold, 1 at twice, else 0. Without a multiplier it is always 0.
func (e Eval) Tier(multiplierBps int64) int {
	switch {
	case multiplierBps <= 10_000:
		return 0
	case e.DepthBps >= 3*e.Trigger.Bps:
		return 2
	case e.DepthBps >= 2*e.Trigger.Bps:
		return 1
	}
	return 0
}

// Reason is the buy reason for a fired trigger.
func (e Eval) Reason(price int64) sdk.Reason {
	switch e.Trigger.Kind {
	case TriggerDrop24h:
		return sdk.R(CodeDip24h, sdk.Bps("drop", e.DepthBps), sdk.Bps("need", e.Trigger.Bps), sdk.PriceE8("ref", e.RefE8), sdk.PriceE8("price", price))
	case TriggerBelowHigh:
		return sdk.R(CodeBelowHigh, sdk.Bps("below", e.DepthBps), sdk.Bps("need", e.Trigger.Bps), sdk.Count("days", int64(e.Trigger.Days)),
			sdk.PriceE8("high", e.RefE8), sdk.PriceE8("price", price))
	default:
		return sdk.R(CodeBelowAvg, sdk.Bps("below", e.DepthBps), sdk.Bps("need", e.Trigger.Bps), sdk.Count("days", int64(e.Trigger.Days)),
			sdk.PriceE8("avg", e.RefE8), sdk.PriceE8("price", price))
	}
}

// Evaluate computes one trigger at now and price from completed hourly and daily candles, oldest first. It reports
// false when the history is too thin to judge, so a missing input never fires a trigger:
//
//   - drop24hPct compares with the close of the hourly bar that ended 24 hours ago, allowing up to two hours of
//     missing bars before that;
//   - belowHighPct takes the highest of the last N daily highs, today's hourly highs, and the price;
//   - belowAvgPct averages the last N daily closes.
//
// The look-back triggers need at least 90% of the N daily bars.
func Evaluate(t Trigger, now time.Time, price int64, hourly, daily sdk.Candles) (Eval, bool) {
	e := Eval{Trigger: t}
	switch t.Kind {
	case TriggerDrop24h:
		target := now.Add(-24 * time.Hour)
		var ref *sdk.Candle
		for i := len(hourly) - 1; i >= 0; i-- {
			if !hourly[i].End().After(target) {
				ref = &hourly[i]
				break
			}
		}
		if ref == nil || target.Sub(ref.End()) > 2*time.Hour {
			return e, false
		}
		e.RefE8 = ref.CloseE8
	case TriggerBelowHigh, TriggerBelowAvg:
		today := now.UTC().Truncate(24 * time.Hour)
		window := daily.Since(today.Add(-time.Duration(t.Days) * 24 * time.Hour))
		var n int
		var high int64
		sum := new(big.Int)
		for _, c := range window {
			if !c.End().After(today) {
				n++
				high = max(high, c.HighE8)
				sum.Add(sum, big.NewInt(c.CloseE8))
			}
		}
		if n == 0 || n*10 < t.Days*9 {
			return e, false
		}
		if t.Kind == TriggerBelowHigh {
			for _, c := range hourly.Since(today) {
				high = max(high, c.HighE8)
			}
			e.RefE8 = max(high, price)
		} else {
			e.RefE8 = new(big.Int).Quo(sum, big.NewInt(int64(n))).Int64()
		}
	default:
		return e, false
	}
	if e.RefE8 <= 0 {
		return e, false
	}
	e.DepthBps = sdk.DropBps(price, e.RefE8)
	return e, true
}

// String describes a trigger in plain words, for docs and the backtest.
func (t Trigger) String() string {
	pct := sdk.FormatField(sdk.Bps("p", t.Bps))
	switch t.Kind {
	case TriggerDrop24h:
		return fmt.Sprintf("down %s in 24h", pct)
	case TriggerBelowHigh:
		return fmt.Sprintf("%s below %dd high", pct, t.Days)
	default:
		return fmt.Sprintf("%s below %dd avg", pct, t.Days)
	}
}
