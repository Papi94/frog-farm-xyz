// Package trenchdigger is Trench Digger, the reference Farmhand built only on the SDK. It buys when the market dips by
// the amounts the owner sets:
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
// The owner's exit (trench-digger.v2) decides how it ends. hold, the default and the only v1 behaviour, never sells.
// takeProfit sells part of Trench Digger's own position in an asset once that position is worth upPct percent more
// than its cost basis (package costbasis), and then stops buying that asset or, with after repeat, keeps buying dips.
// The take-profit is rules only: no model is asked, the News Gate holds buys only, and the runner reconciles the
// book's fills with the chain before the sale (sdk.Spec.VerifyBasis).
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

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/guards"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate"
)

// Registry key, version, and rulebook.
const (
	Name     = "trench-digger"
	Version  = "2.0.0"
	Rulebook = "trench-digger-2.0.0"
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

	// The take-profit exit.
	CodeTPWaiting  sdk.Code = "take-profit-waiting"
	CodeTPSold     sdk.Code = "take-profit-sold"
	CodeFinished   sdk.Code = "finished-took-profit"
	CodeTPPending  sdk.Code = "take-profit-pending"
	CodeTPRearm    sdk.Code = "take-profit-rearm"
	CodeTPPartial  sdk.Code = "take-profit-partial"
	CodeSellTooLow sdk.Code = "sell-permission-too-small"
	CodeBasisError sdk.Code = "basis-invalid"
	// CodeSalePendingUnknown: a sent sale has no receipt after pendingQuiet. It still blocks every sale.
	CodeSalePendingUnknown sdk.Code = "sale-pending-unknown"
)

// pendingQuiet is how long a sent sale may wait for its receipt before the hold names it as unknown. The hold is the
// same either way: no sale goes out while a previous sale's outcome is unknown.
const pendingQuiet = 10 * time.Minute

// journal is the plain-language catalog. No parentheses and no em dashes.
var journal = map[sdk.Code]string{
	CodeDip24h:             "Bought {amount} of {asset}. {asset} dropped {drop} in 24 hours.",
	CodeBelowHigh:          "Bought {amount} of {asset}. {asset} is {below} below its {days} day high of {high}.",
	CodeBelowAvg:           "Bought {amount} of {asset}. {asset} is {below} below its {days} day average of {avg}.",
	CodeDeeperDip:          "The dip was at least {times} times the trigger, so the buy asked for {size} instead of {base}.",
	CodeNoDip:              "Held. No dip big enough yet. The closest trigger waits for {need} and {asset} is down {depth}.",
	CodeCooldown:           "Held. The last buy was less than {every} ago. Next buy can happen after {next}.",
	CodeMaxBuys:            "Held. Already bought {count} times in the last 24 hours, the most allowed.",
	CodeSourceGap:          "Held. Coinbase and Chainlink disagree on the {asset} price by {gap}, at or above the {limit} limit.",
	CodeNoHistory:          "Held. Not enough price history to check the {trigger} trigger.",
	CodeMismatch:           "Held. The settings do not match this vault, chain or asset.",
	CodeBookUnread:         "Held. Past buys could not be read, so the pace cannot be checked.",
	CodeTPWaiting:          "Up {upNowPct} on {asset}. Selling {share} at +{targetPct}.",
	CodeTPSold:             "Sold {amount} to take profit on {asset}. It was up {upNowPct} on its cost of {basis}, past the +{targetPct} line.",
	CodeFinished:           "Finished: took profit on {asset}. Sold {sold} for {proceeds}. No more buys of {asset}.",
	CodeTPPending:          "Held. A sale of {asset} was sent and its outcome is not known yet, so no other sale is made until it is.",
	CodeSalePendingUnknown: "Held. A sale of {asset} sent {age} ago is waiting to confirm, so no other sale is made until it does.",
	CodeTPPartial:          "Took part of the profit on {asset}. {remaining} is left to sell while it is up +{targetPct}, now up {upNowPct}.",
	CodeSellTooLow:         "Held the take-profit sale. The sell permission for {asset} has {allowed} left, less than the {need} still to sell. Raise the sell limit to finish.",
	CodeTPRearm:            "Up {upNowPct} on {asset}, past +{targetPct}, but profit was already taken. The next sale waits for a new dip buy.",
	CodeBasisError:         "Held. The past trades of {asset} do not add up to a position, so no sale is made.",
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
	codes := []sdk.Code{sdk.CodeSourceStale, sdk.CodeConfigError, sdk.CodePriceStale, sdk.CodeTooSmall, sdk.CodeBasisUnverified,
		sdk.CodeCrossCheckSkipped, sdk.CodeNotPriced}
	for c := range journal {
		codes = append(codes, c)
	}
	spec := sdk.Spec{
		Name: Name, Title: "Trench Digger", Version: Version, Rulebook: Rulebook,
		Settings: codec{},
		Signals:  signals,
		// Trench Digger sells only with the takeProfit exit. With hold the engine refuses a sell and the runner looks
		// for no sell grant, so a sale is impossible.
		Sells: true,
		SellsWhen: func(v any) bool {
			s, ok := v.(Settings)
			return ok && s.Exit.TakeProfit()
		},
		VerifyBasis: true,
		Roster:      true,
		OverCap:     sdk.OverCapClamp,
		Codes:       codes,
		Journal:     journal,
		States:      states(),
		Build: func(v any) (sdk.Parts, error) {
			s, ok := v.(Settings)
			if !ok {
				return sdk.Parts{}, errors.New("settings are not trench-digger settings")
			}
			// The buy pacing holds the whole tick with hold, as in v1. With takeProfit it checks only buy orders, so a
			// cooldown or the daily limit never holds back a take-profit sale.
			orders := s.Exit.TakeProfit()
			parts := sdk.Parts{
				Strategy: &Strategy{s: s},
				Guards: []sdk.Guard{
					guards.BookReadable{Code: CodeBookUnread},
					guards.Cooldown{Side: sdk.ActionBuy, Every: time.Duration(s.CooldownHours) * time.Hour, Code: CodeCooldown, OrdersOnly: orders},
					guards.DailyLimit{Side: sdk.ActionBuy, Max: s.MaxBuysPerDay, Code: CodeMaxBuys, OrdersOnly: orders},
				},
			}
			if s.NewsGate {
				newsgate.Enable(&parts)
			}
			return parts, nil
		},
	}
	newsgate.AddTo(&spec)
	return spec
}

func init() { sdk.Register(Spec()) }

// states maps hold codes to report states: a finished exit is finished, and the buy pacing and the News Gate pause.
// Every other hold is waiting.
func states() map[sdk.Code]sdk.State {
	m := map[sdk.Code]sdk.State{CodeFinished: sdk.StateFinished, CodeCooldown: sdk.StatePaused, CodeMaxBuys: sdk.StatePaused}
	for _, c := range newsgate.Codes() {
		m[c] = sdk.StatePaused
	}
	return m
}

// TriggerName is a trigger kind's name in reasons and reports, as a catalog name: drop-24h, below-high, or below-avg.
func TriggerName(kind string) string {
	switch kind {
	case TriggerDrop24h:
		return "drop-24h"
	case TriggerBelowHigh:
		return "below-high"
	default:
		return "below-avg"
	}
}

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
	// The cross-check uses the asset's Chainlink round whenever the asset has a feed, whether or not the vault's price
	// check is on. Only an asset with no feed and the check off skips it, with a typed reason, and then the Coinbase
	// price alone drives the triggers.
	var skipped []sdk.Reason
	switch {
	case !okR && !noFeed(asset.Token):
		return hold(sdk.R(sdk.CodeSourceStale, sdk.Name("source", sdk.SignalKey(sdk.RoleChainlinkRound, market))))
	case !okR:
		skipped = []sdk.Reason{sdk.R(sdk.CodeCrossCheckSkipped, sdk.Symbol("token", asset.Token.Symbol))}
	default:
		if gap := sdk.GapBps(tick.Value.PriceE8, round.Value.AnswerE8); gap >= s.MaxSourceGapBps {
			return hold(sdk.R(CodeSourceGap, sdk.Bps("gap", gap), sdk.Bps("limit", s.MaxSourceGapBps),
				sdk.PriceE8("coinbase", tick.Value.PriceE8), sdk.PriceE8("chainlink", round.Value.AnswerE8)))
		}
	}
	price := tick.Value.PriceE8
	var roundE8 int64 // zero when the asset has no feed: the exit then cannot value the position
	if okR {
		roundE8 = round.Value.AnswerE8
		if s.PriceSource == SourceChainlink {
			price = roundE8
		}
	}
	in, rs := t.decide(snap, price, roundE8)
	if len(skipped) > 0 && len(rs) < sdk.MaxReasons {
		rs = append(rs, skipped...)
	}
	return in, rs
}

// noFeed reports whether a token has no Chainlink feed in the vault and its price check is off, the one case in which
// Trench Digger does without Chainlink.
func noFeed(t sdk.Token) bool { return t.OracleCheckDisabled && t.Oracle == nil }

// decide runs the exit and the dip rules at price, with roundE8 the asset's Chainlink price or zero.
func (t *Strategy) decide(snap sdk.Snapshot, price, roundE8 int64) (sdk.Intent, []sdk.Reason) {
	s := t.s

	// The exit comes before the dips: a due take-profit sells, a finished asset buys no more, and otherwise the
	// position's progress rides along with the dip decision as its first hold reason.
	var waiting []sdk.Reason
	if s.Exit.TakeProfit() {
		in, rs, done := t.exit(snap, roundE8)
		if done {
			return in, rs
		}
		waiting = rs
	}
	if waiting != nil {
		in, rs := t.dip(snap, price)
		if in.Action == sdk.ActionHold {
			return in, append(waiting, rs...)
		}
		return in, append(rs, waiting...)
	}
	return t.dip(snap, price)
}

// dip evaluates every trigger and buys on the deepest one that fires.
func (t *Strategy) dip(snap sdk.Snapshot, price int64) (sdk.Intent, []sdk.Reason) {
	hold := func(r sdk.Reason) (sdk.Intent, []sdk.Reason) { return sdk.Hold(), []sdk.Reason{r} }
	s := t.s
	asset := snap.Asset
	market := asset.Market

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
			return hold(sdk.R(CodeNoHistory, sdk.Name("trigger", TriggerName(missing.Kind))))
		}
		depth := closest.DepthBps
		if depth < 0 {
			depth = 0
		}
		return hold(sdk.R(CodeNoDip, sdk.Name("trigger", TriggerName(closest.Trigger.Kind)), sdk.Bps("need", closest.Trigger.Bps),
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

// exit runs the takeProfit rule on the snapshot's asset. done is true when its answer settles the tick: a sale, the
// finished state, or a hold the sale needs. Otherwise rs is the progress reason for the dip decision, or nil when
// Trench Digger holds no position in the asset.
//
// The rule, on Trench Digger's own fills of this asset only (costbasis.BookFills, never the owner's deposits):
//
//   - any live sale whose outcome is not known yet holds with take-profit-pending: never sell twice;
//   - the position is valued at the fresh Chainlink round of the asset and the vault's Chainlink price of the stable;
//     the line is reached when value x 100 >= basis x (100 + upPct), exactly;
//   - a sale in progress (costbasis.ExitOf: the run of sells at the end of the fills, begun under the current
//     settings) with part of its target unsold sells the rest while the line holds, and otherwise reports
//     take-profit-partial; with after stop it never buys again;
//   - with after stop, a sale in progress whose target is sold is finished-took-profit, and nothing more is bought;
//   - reached, and armed (no sale yet, a buy since the last sale, or a last sale under earlier settings): sell
//     sellSharePct percent of the position, rounded down, or all of it at 100. The engine clamps the sale to the sell
//     grant's per-trade cap and remaining budget and to the vault's balance; what a clamp leaves is sold on later
//     ticks;
//   - a due sale the sell grant's remaining budget cannot start holds with sell-permission-too-small;
//   - reached but not armed: take-profit-rearm until a new dip buy; otherwise take-profit-waiting with the numbers.
func (t *Strategy) exit(snap sdk.Snapshot, assetE8 int64) (in sdk.Intent, rs []sdk.Reason, done bool) {
	s := t.s
	hold := func(r sdk.Reason) (sdk.Intent, []sdk.Reason, bool) { return sdk.Hold(), []sdk.Reason{r}, true }
	asset, stable := snap.Asset.Token, snap.Stable
	for _, tr := range snap.Book.Trades {
		if tr.Asset == asset.Symbol && tr.Side == sdk.ActionSell && tr.Pending && !tr.Filled && !tr.DryRun {
			age := snap.Now.Sub(tr.Time)
			if age < pendingQuiet || len(tr.TxHash) != 66 {
				return hold(sdk.R(CodeTPPending))
			}
			// Past the usual confirmation time: name the transaction so the owner and the operator can find it.
			return hold(sdk.R(CodeSalePendingUnknown, sdk.Name("tx", tr.TxHash[2:]), sdk.Seconds("age", age.Round(time.Minute)),
				sdk.At("sent", tr.Time)))
		}
	}
	fills := costbasis.BookFills(snap.Book.Trades, asset.Symbol)
	pos, err := costbasis.Compute(fills)
	if err != nil {
		return hold(sdk.R(CodeBasisError))
	}
	// The sale in progress counts only sells under the current settings: new owner settings start one fresh exit on
	// what is left, with its own target, and never re-arm a finished or partial one beyond its target.
	run, err := costbasis.ExitOf(fills, s.Exit.SellSharePct, snap.Book.ResetAt)
	if err != nil {
		return hold(sdk.R(CodeBasisError))
	}
	current := run.Open
	amt := func(key string, v *big.Int) sdk.Field { return sdk.Amount(key, v, asset.Decimals, asset.Symbol) }
	stop := s.Exit.After == AfterStop
	if stop && current && run.Remaining.Sign() == 0 {
		return hold(sdk.R(CodeFinished, amt("sold", pos.Sold), sdk.Amount("proceeds", pos.Proceeds, stable.Decimals, stable.Symbol),
			sdk.Count("fills", int64(len(fills)))))
	}
	// A token with the price check off and no usable feed is not priced: no sale can be judged, but dip buys go on.
	for _, u := range []struct {
		tok sdk.Token
		ok  bool
	}{{asset, assetE8 > 0}, {stable, stable.Oracle != nil && stable.Oracle.Usable && stable.Oracle.PriceE8 > 0}} {
		if u.ok {
			continue
		}
		if u.tok.OracleCheckDisabled {
			if pos.Units == nil || pos.Units.Sign() <= 0 {
				return sdk.Intent{}, nil, false // nothing held, so nothing to value
			}
			return sdk.Hold(), []sdk.Reason{sdk.R(sdk.CodeNotPriced, sdk.Symbol("token", u.tok.Symbol))}, false
		}
		return hold(sdk.R(sdk.CodePriceStale, sdk.Symbol("token", u.tok.Symbol)))
	}
	prog, err := costbasis.Evaluate(pos, costbasis.Prices{AssetE8: assetE8, StableE8: stable.Oracle.PriceE8,
		AssetDecimals: asset.Decimals, StableDecimals: stable.Decimals}, s.Exit.UpPct)
	if err != nil {
		return hold(sdk.R(sdk.CodePriceStale, sdk.Symbol("token", asset.Symbol)))
	}
	if !prog.HasPosition {
		return sdk.Intent{}, nil, false
	}
	nums := []sdk.Field{sdk.Bps("upNowPct", prog.UpBps), sdk.Bps("targetPct", prog.TargetBps), sdk.PriceE8("basis", prog.BasisE8),
		sdk.PriceE8("value", prog.ValueE8), sdk.PriceE8("avgCost", prog.AvgCostE8), sdk.PriceE8("price", assetE8),
		sdk.Bps("share", s.Exit.SellSharePct*100), amt("units", pos.Units), sdk.Count("fills", int64(len(fills)))}
	with := func(fs ...sdk.Field) []sdk.Field { return append(append([]sdk.Field(nil), nums...), fs...) }
	// sell asks for amount, or holds when the sell grant has no budget left to start it.
	sell := func(amount, target, sold *big.Int) (sdk.Intent, []sdk.Reason, bool) {
		if amount.Sign() <= 0 {
			return hold(sdk.R(sdk.CodeTooSmall))
		}
		if g := snap.Asset.Sell; g != nil && g.Remaining != nil && g.Remaining.Sign() <= 0 {
			return hold(sdk.R(CodeSellTooLow, amt("need", amount), amt("allowed", g.Remaining), amt("sold", sold), amt("units", pos.Units),
				sdk.Bps("upNowPct", prog.UpBps), sdk.Bps("targetPct", prog.TargetBps)))
		}
		return sdk.Sell(asset.Symbol, amount), []sdk.Reason{sdk.R(CodeTPSold, with(amt("target", target))...)}, true
	}
	if current && run.Remaining.Sign() > 0 {
		if prog.Reached {
			return sell(run.Remaining, run.Target, run.Sold)
		}
		r := sdk.R(CodeTPPartial, with(amt("target", run.Target), amt("sold", run.Sold), amt("remaining", run.Remaining))...)
		if stop {
			return sdk.Hold(), []sdk.Reason{r}, true
		}
		return sdk.Intent{}, []sdk.Reason{r}, false
	}
	// With no sale in progress under these settings, a due sale starts one. A completed one waits: with stop it is
	// finished above, and with repeat it re-arms only when a buy ends the run of sells.
	armed := !current
	switch {
	case prog.Reached && armed:
		amount := costbasis.SellAmount(pos.Units, s.Exit.SellSharePct)
		return sell(amount, amount, new(big.Int))
	case prog.Reached:
		return sdk.Intent{}, []sdk.Reason{sdk.R(CodeTPRearm, nums...)}, false
	}
	return sdk.Intent{}, []sdk.Reason{sdk.R(CodeTPWaiting, nums...)}, false
}

// Watch says what would make Trench Digger act next, from the same inputs Decide reads:
//
//   - watch-dip: the closest trigger that has not fired, with the highest price at which it fires, exactly
//     floor(ref × (10000 − need) / 10000) for its reference price, and the buy size;
//   - watch-take-profit, with the takeProfit exit: the position value at which the sale is due, the basis ×
//     (100 + upPct) / 100 line from costbasis.Evaluate, while Trench Digger holds a position below it.
//
// It returns nothing when the settings do not match the snapshot or a price source is stale.
func (t *Strategy) Watch(_ context.Context, snap sdk.Snapshot) []sdk.Reason {
	s := t.s
	asset := snap.Asset
	if snap.ChainID != s.ChainID || !strings.EqualFold(snap.Stable.Address, s.Stable) || !t.listed(asset.Token.Address) {
		return nil
	}
	market := asset.Market
	tick, okT := sdk.FreshSignal[sdk.Price](snap, sdk.SignalKey(sdk.RoleCoinbaseTicker, market))
	rnd, okR := sdk.FreshSignal[sdk.Round](snap, sdk.SignalKey(sdk.RoleChainlinkRound, market))
	if !okT || (!okR && !noFeed(asset.Token)) {
		return nil
	}
	price := tick.Value.PriceE8
	var roundE8 int64
	if okR {
		roundE8 = rnd.Value.AnswerE8
		if s.PriceSource == SourceChainlink {
			price = roundE8
		}
	}
	var out []sdk.Reason
	if r, ok := t.watchDip(snap, price); ok {
		out = append(out, r)
	}
	if s.Exit.TakeProfit() {
		if r, ok := t.watchTakeProfit(snap, roundE8); ok {
			out = append(out, r)
		}
	}
	return out
}

// watchDip is the closest unfired trigger's buy line, when no trigger fires and every trigger can be judged.
func (t *Strategy) watchDip(snap sdk.Snapshot, price int64) (sdk.Reason, bool) {
	s := t.s
	market := snap.Asset.Market
	var hs, ds sdk.Candles
	if h, ok := sdk.FreshSignal[sdk.Candles](snap, sdk.SignalKey(sdk.RoleCoinbaseHourly, market)); ok {
		hs = h.Value
	}
	if d, ok := sdk.FreshSignal[sdk.Candles](snap, sdk.SignalKey(sdk.RoleCoinbaseDaily, market)); ok {
		ds = d.Value
	}
	var closest *Eval
	for _, tr := range s.Triggers {
		ev, ok := Evaluate(tr, snap.Now, price, hs, ds)
		if !ok || ev.Fired() {
			return sdk.Reason{}, false
		}
		if closest == nil || ev.Ratio().Cmp(closest.Ratio()) > 0 {
			e := ev
			closest = &e
		}
	}
	if closest == nil {
		return sdk.Reason{}, false
	}
	size, err := sdk.ParseUnits(s.BuySize, snap.Stable.Decimals)
	if err != nil {
		return sdk.Reason{}, false
	}
	return sdk.R(sdk.CodeWatchDip, sdk.Name("trigger", TriggerName(closest.Trigger.Kind)), sdk.PriceE8("price", closest.LineE8()),
		sdk.Amount("amount", size, snap.Stable.Decimals, snap.Stable.Symbol)), true
}

// watchTakeProfit is the take-profit line while a position is below it and no sale is pending or finished.
func (t *Strategy) watchTakeProfit(snap sdk.Snapshot, assetE8 int64) (sdk.Reason, bool) {
	s := t.s
	asset, stable := snap.Asset.Token, snap.Stable
	for _, tr := range snap.Book.Trades {
		if tr.Asset == asset.Symbol && tr.Side == sdk.ActionSell && tr.Pending && !tr.Filled && !tr.DryRun {
			return sdk.Reason{}, false
		}
	}
	if assetE8 <= 0 || stable.Oracle == nil || !stable.Oracle.Usable {
		return sdk.Reason{}, false
	}
	fills := costbasis.BookFills(snap.Book.Trades, asset.Symbol)
	pos, err := costbasis.Compute(fills)
	if err != nil {
		return sdk.Reason{}, false
	}
	run, err := costbasis.ExitOf(fills, s.Exit.SellSharePct, snap.Book.ResetAt)
	if err != nil || (run.Open && s.Exit.After == AfterStop && run.Remaining.Sign() == 0) {
		return sdk.Reason{}, false
	}
	prog, err := costbasis.Evaluate(pos, costbasis.Prices{AssetE8: assetE8, StableE8: stable.Oracle.PriceE8,
		AssetDecimals: asset.Decimals, StableDecimals: stable.Decimals}, s.Exit.UpPct)
	if err != nil || !prog.HasPosition || prog.Reached {
		return sdk.Reason{}, false
	}
	return sdk.R(sdk.CodeWatchTakeProfit, sdk.PriceE8("value", TakeProfitLineE8(prog.BasisE8, s.Exit.UpPct))), true
}

// TakeProfitLineE8 is the position value at which the take-profit sale is due: basis × (100 + upPct) / 100, rounded
// down.
func TakeProfitLineE8(basisE8, upPct int64) int64 {
	v := new(big.Int).Mul(big.NewInt(basisE8), big.NewInt(100+upPct))
	v.Quo(v, big.NewInt(100))
	if !v.IsInt64() {
		return 0
	}
	return v.Int64()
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

// LineE8 is the highest price at which the trigger fires against its reference: floor(ref × (10000 − need) / 10000).
// DropBps(p, ref) ≥ need holds exactly for p at or below it.
func (e Eval) LineE8() int64 {
	v := new(big.Int).Mul(big.NewInt(e.RefE8), big.NewInt(10_000-e.Trigger.Bps))
	return v.Quo(v, big.NewInt(10_000)).Int64()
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
