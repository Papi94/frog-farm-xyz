// Package weathervane is Weathervane 2, the trend rider (rulebook regime-switch-2.0.0), built on the Farmhand SDK. It
// replaces Weathervane 1.1, the almanac accumulator.
//
// STRATEGY.md, cited by section below, is the Weathervane 2 strategy study's spec; it is not in this repository, and
// design.md's Weathervane and Farmhand SDK sections summarize what is implemented.
//
// The rule, from STRATEGY.md: the trend is on while the asset's completed daily close is in a confirmed uptrend
// against its 50-day simple moving average, with a 3% hysteresis buffer, and off after a close more than 3% below it.
// While the trend is on, Weathervane holds 60% of the field in the asset; while it is off, it holds 0%. It rebalances
// toward the target in capped steps inside the permit, buying and selling.
//
// Daily closes come from the 23:00 UTC hourly bar's close and are cross-checked against Coinbase's daily candle; the
// still-forming day is never used. The trend state is rebuilt from the candles on every tick, so it persists across
// ticks and restarts without being stored. A new state is acted on from the first tick after 00:00 UTC.
//
// Guide rules R1 to R9 hold a trade before it is sized; safeguards G1, G2, G3, G5, G6, and G8 pause buys or park. The
// spec defines no G4. G7, an operator alert after three failed decision model calls in a row, is not implemented;
// each failed or invalid call already skips the buy with model-fallback (see model.go). R28, the spec's pre-trade quote cost
// check, is not implemented: every fill is bounded by the runner's minAmountOut, the vault's oracle floor or a fresh
// venue quote less the owner's slippage limit (package minout), which the simulation also enforces, and the fill cost alert and G8 act on measured fills. A park latches until
// the owner sends new settings, such as one that only raises resumeNonce. With onPark exit-to-cash, a parked
// Weathervane first sells to 0% within the permit's limits. Risk-off sells are never held by volatility or buy pauses.
//
// Every hold and trade carries a typed reason with a plain-language journal line.
package weathervane

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sources"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate"
)

// Registry key, version, and rulebook.
const (
	Name     = "weathervane"
	Version  = "2.0.0"
	Rulebook = "regime-switch-2.0.0"
)

// Fixed rule constants from STRATEGY.md.
const (
	// MinTradeE8 is the smallest trade, $5.
	MinTradeE8 = 5 * 100_000_000
	// Rule R3: a 24-hour jump above 8% holds buys.
	spikeBps = 800
	// Rule R7: the vault oracle more than 1.5% from the spot reference holds.
	oracleGapBps = 150
	// Rule R1: the vault oracle older than 25 hours holds.
	oracleMaxAge = 25 * time.Hour
	// Rule R6: opposite-direction cooldown and same-direction spacing.
	oppositeCooldown = 12 * time.Hour
	sameSpacing      = time.Hour
	// Rule R8: at most two trades per direction per 6 hours.
	windowLen    = 6 * time.Hour
	windowTrades = 2
	// A close not yet published this long after midnight is missing rather than pending.
	closeGrace = 3 * time.Hour
	// The final-day exit starts exactly 24 hours before the selected sell grant expires.
	expiryWindow = 24 * time.Hour
	// Close the sell window before the last three minutes so a tick does not start a swap at the expiry boundary.
	expirySubmitMargin = 3 * time.Minute
)

// Signal roles. The long hourly window covers 124 days, enough to build 50 daily closes from 23:00 bars and replay the
// trend; the long daily window covers older days for longer averages and the cross-check.
const (
	RoleHourlyLong = "coinbase.candles.1h.124d"
	RoleDailyLong  = "coinbase.candles.1d.400d"
	hourlyLookback = 124 * 24 * time.Hour
	dailyLookback  = 400 * 24 * time.Hour
)

func init() {
	sources.RegisterRole(RoleHourlyLong, func(market string, env sources.Env) (sdk.AnySource, error) {
		return sdk.Erase[sdk.Candles](sources.CoinbaseCandles{HTTP: env.HTTP, Product: market, Interval: time.Hour,
			Lookback: hourlyLookback, Now: env.Now, Role: RoleHourlyLong}), nil
	})
	sources.RegisterRole(RoleDailyLong, func(market string, env sources.Env) (sdk.AnySource, error) {
		return sdk.Erase[sdk.Candles](sources.CoinbaseCandles{HTTP: env.HTTP, Product: market, Interval: 24 * time.Hour,
			Lookback: dailyLookback, Now: env.Now, Role: RoleDailyLong}), nil
	})
	sdk.Register(Spec())
}

// Reason codes.
const (
	// Trades.
	CodeTrendOn    sdk.Code = "trend-on"
	CodeTrendBuy   sdk.Code = "trend-buy"
	CodeTrendOff   sdk.Code = "trend-off"
	CodeTrendSell  sdk.Code = "trend-sell"
	CodeExitFinal  sdk.Code = "exit-final"
	CodeExpiryExit sdk.Code = "expiry-exit"
	CodeTrim       sdk.Code = "trim"
	CodeParkExit   sdk.Code = "park-exit"
	// Context.
	CodeTrend sdk.Code = "trend"
	// Holds: on target.
	CodeOnTarget         sdk.Code = "on-target"
	CodeInCash           sdk.Code = "in-cash"
	CodeExpiryCash       sdk.Code = "expiry-cash"
	CodeExpiryCashNoDate sdk.Code = "expiry-cash-no-date"
	CodeExpiryCutoff     sdk.Code = "expiry-exit-cutoff"
	CodeExpiryPending    sdk.Code = "expiry-exit-pending"
	CodeExpiryNoSell     sdk.Code = "expiry-no-sell-permit"
	// Holds: guide rules.
	CodeStormy     sdk.Code = "stormy"
	CodeSpike      sdk.Code = "spike"
	CodeOracleGap  sdk.Code = "oracle-gap"
	CodeCooldown   sdk.Code = "cooldown"
	CodeSpacing    sdk.Code = "spacing"
	CodeWindowFull sdk.Code = "window-full"
	CodeBuyPause   sdk.Code = "buy-pause"
	CodeFlipPause  sdk.Code = "flip-pause"
	CodeFillCost   sdk.Code = "fill-cost-high"
	// Holds: data.
	CodeCloseMismatch  sdk.Code = "close-mismatch"
	CodeClosePending   sdk.Code = "close-pending"
	CodeCloseUnchecked sdk.Code = "close-unchecked"
	CodeHistoryShort   sdk.Code = "history-short"
	CodeVolShort       sdk.Code = "vol-history-short"
	CodeMismatch       sdk.Code = "settings-mismatch"
	CodeBookUnread     sdk.Code = "book-unreadable"
	// Parks and their causes.
	CodeParked        sdk.Code = "parked"
	CodeParkedHolding sdk.Code = "parked-holding"
	CodeCauseLoss     sdk.Code = "cause-loss"
	CodeCauseFlips    sdk.Code = "cause-flips"
	CodeCauseFees     sdk.Code = "cause-fees"
	CodeCauseRealized sdk.Code = "cause-realized"
	CodeCauseFillGap  sdk.Code = "cause-fill-gap"
	// Decision model: vetoes with decisionModel on, a confirmation note, and shadow notes.
	CodeModelVeto        sdk.Code = "model-veto"
	CodeModelDisagree    sdk.Code = "model-disagree"
	CodeModelTie         sdk.Code = "model-tie"
	CodeModelFallback    sdk.Code = "model-fallback"
	CodeModelConfirm     sdk.Code = "model-confirm"
	CodeModelShadowPass  sdk.Code = "model-shadow-pass"
	CodeModelShadowVeto  sdk.Code = "model-shadow-veto"
	CodeModelShadowSplit sdk.Code = "model-shadow-split"
	CodeModelShadowTie   sdk.Code = "model-shadow-tie"
	CodeModelShadowError sdk.Code = "model-shadow-error"
)

// journal is the plain-language catalog: no parentheses and no em or en dashes. Placeholders name a reason's fields or
// the engine's context fields asset, stable, and on a trade amount.
var journal = map[sdk.Code]string{
	CodeTrendOn:    "Spent {amount} on {asset}. {asset} closed {dist} above its {days}-day average, so the trend turned on and Weathervane is building toward its {target} target.",
	CodeTrendBuy:   "Spent {amount} on {asset}. The {days}-day trend is up, so Weathervane is building toward its {target} target.",
	CodeTrendOff:   "Sold {asset} worth {value}. {asset} closed {dist} below its {days}-day average, so Weathervane is moving to cash.",
	CodeTrendSell:  "Sold {asset} worth {value}. The {days}-day trend is off, so Weathervane is moving to cash.",
	CodeExitFinal:  "Sold the last {asset}, worth {value}. Now 100 percent {stable}. The {days}-day trend is off.",
	CodeTrim:       "Sold {asset} worth {value} to stay near the {target} target. {asset} rose to {share} of the vault during the uptrend.",
	CodeParkExit:   "Sold {asset} worth {value} to move to cash. A safeguard stopped Weathervane, and it is set to move to cash before it stops.",
	CodeExpiryExit: "Moving {asset} to {stable} before the sell permit expires at {at}.",
	CodeTrend:      "The {days}-day trend for {asset} is {state}. {asset} closed at {close}. Its {days}-day average is {ma}.",

	CodeOnTarget:         "Held steady at {share} {asset}. The {days}-day trend is up and holdings are within the target band.",
	CodeInCash:           "Stayed in {stable}. The {days}-day trend for {asset} is off, so Weathervane waits in cash.",
	CodeExpiryCash:       "Holding {stable}. The sell permit expiry is {at}.",
	CodeExpiryCashNoDate: "Holding {stable}. There is no {asset} left to sell.",
	CodeExpiryCutoff:     "Held. The sell permit is too close to expiry at {at}.",
	CodeExpiryPending:    "Waiting for an earlier {asset} trade to settle before selling again.",
	CodeExpiryNoSell:     "Held. The final-day exit needs an active {asset} sell permit.",

	CodeStormy:     "Held back a {asset} buy. Short-term volatility of {rv} is more than double its 30-day norm of {median}.",
	CodeSpike:      "Held back a {asset} buy. The price jumped {jump} in the last 24 hours.",
	CodeOracleGap:  "Held back trading on {asset}. The on-chain price feed differs from spot by {gap}, above the {limit} limit.",
	CodeCooldown:   "Held back a {asset} {side}. The last trade the other way was less than 12 hours ago. The next can happen after {next}.",
	CodeSpacing:    "Held back a {asset} {side}. The last {side} was less than an hour ago. The next can happen after {next}.",
	CodeWindowFull: "Held back a {asset} {side}. Weathervane already made {count} of them in the last 6 hours, the most allowed.",
	CodeBuyPause:   "Paused new {asset} buys until {until} after a {drop} daily drop in the vault. Protective sells remain active.",
	CodeFlipPause:  "Paused new {asset} buys until {until} after 3 recent direction changes.",
	CodeFillCost:   "Held new {asset} buys and trims until {until}. A recent fill landed {gap} below the Chainlink price, at or beyond the {limit} alert line.",

	CodeCloseMismatch:  "Held. The {asset} daily close of {hourly} from hourly data differs from the daily candle of {daily} by {gap}, so the close cannot be trusted.",
	CodeClosePending:   "Held. The {asset} daily close for {day} is not published yet.",
	CodeCloseUnchecked: "Held. The daily candle needed to check the {asset} close for {day} is not published yet.",
	CodeHistoryShort:   "Held. Only {have} of the {need} daily closes the {asset} trend needs are available.",
	CodeVolShort:       "Held. Only {have} of the {need} volatility samples the {asset} weather check needs are available.",
	CodeMismatch:       "Held. The settings do not match this vault, chain or asset.",
	CodeBookUnread:     "Held. Past trades could not be read, so the safeguards cannot be checked.",

	CodeParked:        "Parked Weathervane on {asset} since {since}. Automated trades are stopped until you review and resume.",
	CodeParkedHolding: "Parked Weathervane on {asset} since {since} while it holds {held}. All automated trades including protective sells are stopped until you review and resume.",
	CodeCauseLoss:     "Trading losses reached {loss} of the field since approval, at or beyond the {limit} park line.",
	CodeCauseFlips:    "Trades changed direction {flips} times in {days} days.",
	CodeCauseFees:     "Fill costs of {cost} in 30 days reached 3 percent of the weekly budget of {budget} while the book is down.",
	CodeCauseRealized: "Realized losses on sells reached {loss} in 30 days, at or beyond {limit} of the field.",
	CodeCauseFillGap:  "The last {fills} fills landed {gap} below the Chainlink price on average, above the {limit} venue limit.",

	CodeModelVeto:        "Skipped a buy. The decision model judged this entry weak, {prob} against the {bar} bar.",
	CodeModelDisagree:    "Skipped a buy. The decision model gave different answers when its two choices were swapped, so the entry is not clear.",
	CodeModelTie:         "Skipped a buy. The decision model rated buying and holding exactly even, so the entry is not clear.",
	CodeModelFallback:    "Skipped a buy. The decision model did not give a usable answer, so the buy waits for a clear check.",
	CodeModelConfirm:     "The decision model backed this buy, {prob} against the {bar} bar.",
	CodeModelShadowPass:  "Shadow check only. The decision model would have let this buy through, {prob} against the {bar} bar.",
	CodeModelShadowVeto:  "Shadow check only. The decision model would have skipped this buy as weak, {prob} against the {bar} bar.",
	CodeModelShadowSplit: "Shadow check only. The decision model would have skipped this buy because its answers changed when its two choices were swapped.",
	CodeModelShadowTie:   "Shadow check only. The decision model would have skipped this buy because it rated buying and holding exactly even.",
	CodeModelShadowError: "Shadow check only. The decision model did not give a usable answer, which would have held this buy back.",
}

// Parks are the codes that latch a park.
var parks = []sdk.Code{CodeParked, CodeParkedHolding, CodeParkExit}

// states maps hold codes to report states: on target is holding, the buy pauses and the News Gate pause, and the
// park codes park. Every other hold, such as in-cash, is waiting.
func states() map[sdk.Code]sdk.State {
	m := map[sdk.Code]sdk.State{CodeOnTarget: sdk.StateHolding, CodeBuyPause: sdk.StatePaused, CodeFlipPause: sdk.StatePaused,
		CodeFillCost: sdk.StatePaused}
	for _, c := range parks {
		m[c] = sdk.StateParked
	}
	for _, c := range newsgate.Codes() {
		m[c] = sdk.StatePaused
	}
	return m
}

// Signals Weathervane reads, per asset market. All are required: the engine holds before Decide when one is missing
// or stale.
var signals = []sdk.SignalNeed{
	{Role: sdk.RoleCoinbaseTicker, PerAsset: true, Required: true},
	{Role: RoleHourlyLong, PerAsset: true, Required: true},
	{Role: RoleDailyLong, PerAsset: true, Required: true},
}

// Spec returns Weathervane's registry entry.
func Spec() sdk.Spec {
	codes := []sdk.Code{sdk.CodeSourceStale, sdk.CodeConfigError, sdk.CodeTooSmall, sdk.CodePriceStale, sdk.CodeCrossCheckSkipped}
	for c := range journal {
		codes = append(codes, c)
	}
	spec := sdk.Spec{
		Name: Name, Title: "Weathervane", Version: Version, Rulebook: Rulebook,
		Settings: codec{},
		Signals:  signals,
		Sells:    true,
		Roster:   true,
		OverCap:  sdk.OverCapClamp,
		Codes:    codes,
		Journal:  journal,
		Parks:    parks,
		States:   states(),
		Build: func(v any) (sdk.Parts, error) {
			s, ok := v.(Settings)
			if !ok {
				return sdk.Parts{}, errors.New("settings are not Weathervane trend settings")
			}
			parts := sdk.Parts{Strategy: New(s)}
			if s.NewsGate == GateOn {
				// The News Gate holds buys only; its signals are optional, so it can never hold a sell.
				newsgate.Enable(&parts)
			}
			return parts, nil
		},
		// The decision model runs as the buy reviewer, outside Decide: shadow records, on can veto a buy. It never
		// sees a sell.
		Reviewer: func(v any, m sdk.DecisionModel) (sdk.Reviewer, error) {
			s, ok := v.(Settings)
			if !ok {
				return nil, errors.New("settings are not Weathervane trend settings")
			}
			if s.DecisionModel == ModelOff {
				return nil, nil
			}
			if m == nil {
				return nil, errors.New("decisionModel " + s.DecisionModel + " needs the OpenRouter decision model: set OPENROUTER_API_KEY_FILE, or set decisionModel to off")
			}
			return NewModelReviewer(s, m), nil
		},
	}
	newsgate.AddTo(&spec)
	return spec
}

// Strategy is Weathervane's decision rule.
type Strategy struct{ s Settings }

// New returns the strategy for decoded settings, for tests and backtests.
func New(s Settings) *Strategy { return &Strategy{s: s} }

func (w *Strategy) Name() string    { return Name }
func (w *Strategy) Version() string { return Version }

// state is what one tick measured.
type state struct {
	snap      sdk.Snapshot
	orc       int64 // vault oracle price of the asset
	assetE8   int64 // asset holdings at the oracle
	stableE8  int64
	fieldE8   int64
	shareBps  int64
	targetBps int64
	ledger    Ledger
	hourly    Hourly
}

// Decide runs one tick: settings and book checks, parks, the daily close and trend, the guide rules, then sizing.
func (w *Strategy) Decide(_ context.Context, snap sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	in, rs := w.decide(snap)
	if _, _, skipped, ok := assetPrice(snap); ok && skipped && len(rs) < sdk.MaxReasons {
		rs = append(rs, sdk.R(sdk.CodeCrossCheckSkipped, sdk.Symbol("token", snap.Asset.Token.Symbol)))
	}
	return in, rs
}

// assetPrice is the price Weathervane values the asset at: the vault's Chainlink price whenever the asset has a usable
// feed, whether or not its price check is on. An asset with no usable feed (none, an unusable round, or a price at or
// below zero) and the check off is valued at the Coinbase spot price instead, and skipped reports that the oracle
// against spot cross-check cannot run. ok is false when neither exists, and Decide then holds with price-stale.
func assetPrice(snap sdk.Snapshot) (e8 int64, at time.Time, skipped, ok bool) {
	t := snap.Asset.Token
	if o := t.Oracle; o != nil && o.Usable && o.PriceE8 > 0 {
		return o.PriceE8, o.UpdatedAt, false, true
	}
	if !t.OracleCheckDisabled {
		return 0, time.Time{}, false, false
	}
	tick, fresh := sdk.FreshSignal[sdk.Price](snap, sdk.SignalKey(sdk.RoleCoinbaseTicker, snap.Asset.Market))
	if !fresh || tick.Value.PriceE8 <= 0 {
		return 0, time.Time{}, true, false
	}
	return tick.Value.PriceE8, tick.At, true, true
}

func (w *Strategy) decide(snap sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	s := w.s
	a := snap.Asset
	if snap.ChainID != s.ChainID || !strings.EqualFold(snap.Stable.Address, s.Stable) || !strings.EqualFold(a.Token.Address, s.Asset) {
		return hold(sdk.R(CodeMismatch))
	}
	if !snap.Book.Readable {
		return hold(sdk.R(CodeBookUnread))
	}
	orc, orcAt, _, priced := assetPrice(snap)
	if !priced || snap.Now.Sub(orcAt) > oracleMaxAge {
		return hold(sdk.R(sdk.CodePriceStale, sdk.Symbol("token", a.Token.Symbol)))
	}
	st, dailyCloses := w.measure(snap, orc)

	// Parks come first: they need only the book and the oracle, and a latched park stays parked whatever the market.
	if p := snap.Book.Parked; p != nil {
		return w.parked(st, p.At, nil)
	}
	safety := w.safety(st, dailyCloses)
	if safety.Park != nil {
		return w.parked(st, snap.Now, safety.Park)
	}

	if w.expiryExitActive(snap) {
		return w.exitBeforeExpiry(st)
	}

	// The completed daily close, cross-checked, and the trend.
	today := snap.Now.UTC().Truncate(day)
	want := today.Add(-day)
	closes := Contiguous(dailyCloses)
	var last DayClose
	if n := len(closes); n > 0 && closes[n-1].Day.Equal(want) {
		last = closes[n-1]
	}
	if last.HourlyE8 == 0 {
		if snap.Now.Sub(today) < closeGrace {
			return hold(sdk.R(CodeClosePending, sdk.At("day", want)))
		}
		return hold(sdk.R(CodeHistoryShort, sdk.Count("have", 0), sdk.Count("need", int64(s.MADays))))
	}
	if last.DailyE8 == 0 {
		return hold(sdk.R(CodeCloseUnchecked, sdk.At("day", want)))
	}
	if gap := sdk.GapBps(last.HourlyE8, last.DailyE8); gap > CloseCheckBps {
		return hold(sdk.R(CodeCloseMismatch, sdk.PriceE8("hourly", last.HourlyE8), sdk.PriceE8("daily", last.DailyE8),
			sdk.Bps("gap", gap), sdk.Bps("limit", CloseCheckBps), sdk.At("day", want)))
	}
	reg, ok := ComputeRegime(closes, s.MADays, s.HysteresisBps)
	if !ok {
		return hold(sdk.R(CodeHistoryShort, sdk.Count("have", int64(len(closes))), sdk.Count("need", int64(s.MADays))))
	}
	trend := w.trendReason(reg)
	weather, ok := ComputeWeather(st.hourly)
	if !ok {
		return hold(sdk.R(CodeVolShort, sdk.Count("have", int64(weather.Samples)), sdk.Count("need", MinVolSamples)), trend)
	}
	tick, _ := sdk.FreshSignal[sdk.Price](snap, sdk.SignalKey(sdk.RoleCoinbaseTicker, a.Market))
	ref := tick.Value.PriceE8

	// Target and lean (STRATEGY.md 3.3).
	if reg.On {
		st.targetBps = s.RiskOnShareBps
	}
	lean := sdk.ActionHold
	switch {
	case st.targetBps == 0:
		if st.assetE8 >= MinTradeE8 {
			lean = sdk.ActionSell
		}
	case st.targetBps-st.shareBps >= s.RebalanceBandBps:
		lean = sdk.ActionBuy
	case st.shareBps-st.targetBps >= s.RebalanceBandBps:
		lean = sdk.ActionSell
	}
	exit := lean == sdk.ActionSell && st.targetBps == 0

	// R2, R3: buys only.
	if lean == sdk.ActionBuy && weather.Bucket == WeatherStormy {
		return hold(sdk.R(CodeStormy, sdk.Bps("rv", weather.RVBps), sdk.Bps("median", weather.MedianBps)), trend)
	}
	if lean == sdk.ActionBuy {
		if r24, ok := Return24Bps(st.hourly, ref); ok && r24 > spikeBps {
			return hold(sdk.R(CodeSpike, sdk.Bps("jump", r24), sdk.Bps("limit", spikeBps)), trend)
		}
	}
	// R4: nothing to do.
	if lean == sdk.ActionHold {
		if st.targetBps == 0 {
			return hold(sdk.R(CodeInCash, sdk.Count("days", int64(s.MADays))), trend)
		}
		return hold(sdk.R(CodeOnTarget, sdk.Bps("share", st.shareBps), sdk.Bps("target", st.targetBps),
			sdk.Count("days", int64(s.MADays))), trend)
	}
	side := sdk.Name("side", string(lean))
	// R6: opposite-direction cooldown, which full exits bypass, and same-direction spacing.
	opp := sdk.ActionSell
	if lean == sdk.ActionSell {
		opp = sdk.ActionBuy
	}
	if t, ok := snap.Book.Last(a.Token.Symbol, opp); ok && !exit && snap.Now.Sub(t.Time) < oppositeCooldown {
		return hold(sdk.R(CodeCooldown, side, sdk.At("next", t.Time.Add(oppositeCooldown))), trend)
	}
	if t, ok := snap.Book.Last(a.Token.Symbol, lean); ok && snap.Now.Sub(t.Time) < sameSpacing {
		return hold(sdk.R(CodeSpacing, side, sdk.At("next", t.Time.Add(sameSpacing))), trend)
	}
	// R7: oracle against the spot reference.
	if gap := sdk.GapBps(orc, ref); gap > oracleGapBps {
		return hold(sdk.R(CodeOracleGap, sdk.Bps("gap", gap), sdk.Bps("limit", oracleGapBps),
			sdk.PriceE8("oracle", orc), sdk.PriceE8("spot", ref)), trend)
	}
	// R8: the Farmhand's own 6-hour window; the engine checks the grant's.
	if n := snap.Book.CountSince(a.Token.Symbol, lean, snap.Now.Add(-windowLen)); n >= windowTrades {
		return hold(sdk.R(CodeWindowFull, side, sdk.Count("count", int64(n))), trend)
	}
	// R9: G2 and G3 buy pauses.
	if lean == sdk.ActionBuy && snap.Now.Before(safety.BuyPauseUntil) {
		return hold(sdk.R(CodeBuyPause, sdk.At("until", safety.BuyPauseUntil), sdk.Bps("drop", safety.BuyPauseDrop)), trend)
	}
	if lean == sdk.ActionBuy && snap.Now.Before(safety.FlipPauseUntil) {
		return hold(sdk.R(CodeFlipPause, sdk.At("until", safety.FlipPauseUntil)), trend)
	}
	// Fill cost alert: holds buys and trims; risk-off exits go on and carry the alert.
	var alert *sdk.Reason
	if f := safety.Alert; f != nil {
		line := s.FillCostAlertBps
		if line == 0 {
			line = FillCostAlertDefault(snap.ChainID)
		}
		r := sdk.R(CodeFillCost, sdk.Bps("gap", f.GapBps), sdk.Bps("limit", line), sdk.At("until", f.Time.Add(fillAlertHold)))
		if !exit {
			return hold(r, trend)
		}
		alert = &r
	}

	// Size (STRATEGY.md 6) inside the permit; the engine clamps again.
	var in sdk.Intent
	var why sdk.Reason
	if lean == sdk.ActionBuy {
		amt, ok := w.buySize(st)
		if !ok {
			return hold(sdk.R(sdk.CodeTooSmall), trend)
		}
		in = sdk.Buy(a.Token.Symbol, amt)
		if reg.Flipped {
			why = sdk.R(CodeTrendOn, sdk.Bps("dist", reg.DistBps), sdk.Count("days", int64(s.MADays)), sdk.Bps("target", st.targetBps))
		} else {
			why = sdk.R(CodeTrendBuy, sdk.Count("days", int64(s.MADays)), sdk.Bps("target", st.targetBps))
		}
	} else {
		qty, full, ok := w.sellSize(st)
		if !ok {
			return hold(sdk.R(sdk.CodeTooSmall), trend)
		}
		in = sdk.Sell(a.Token.Symbol, qty)
		value := sdk.Amount("value", stableFor(usdOf(qty, a.Token.Decimals, orc), snap.Stable.Decimals), snap.Stable.Decimals, snap.Stable.Symbol)
		days := sdk.Count("days", int64(s.MADays))
		switch {
		case !exit:
			why = sdk.R(CodeTrim, value, sdk.Bps("target", st.targetBps), sdk.Bps("share", st.shareBps))
		case full:
			why = sdk.R(CodeExitFinal, value, days)
		case reg.DistBps < 0:
			why = sdk.R(CodeTrendOff, value, sdk.Bps("dist", -reg.DistBps), days)
		default:
			why = sdk.R(CodeTrendSell, value, days)
		}
	}
	reasons := []sdk.Reason{why, trend}
	if alert != nil {
		reasons = append(reasons, *alert)
	}
	return in, reasons
}

func hold(rs ...sdk.Reason) (sdk.Intent, []sdk.Reason) { return sdk.Hold(), rs }

// measure reads the tick's holdings at the vault oracle price orc, the hourly window, the book's ledger, and the
// completed daily closes.
func (w *Strategy) measure(snap sdk.Snapshot, orc int64) (state, []DayClose) {
	a := snap.Asset
	st := state{snap: snap, orc: orc}
	st.assetE8 = usdOf(a.Token.Balance, a.Token.Decimals, orc)
	st.stableE8 = toE8(snap.Stable.Balance, snap.Stable.Decimals)
	st.fieldE8 = st.assetE8 + st.stableE8
	if st.fieldE8 > 0 {
		st.shareBps = st.assetE8 * 10_000 / st.fieldE8
	}
	hourlyCs, _ := sdk.FreshSignal[sdk.Candles](snap, sdk.SignalKey(RoleHourlyLong, a.Market))
	dailyCs, _ := sdk.FreshSignal[sdk.Candles](snap, sdk.SignalKey(RoleDailyLong, a.Market))
	st.hourly = NewHourly(snap.Now, hourlyCs.Value)
	st.ledger = NewLedger(snap.Book, a.Token, snap.Stable, orc)
	return st, DailyCloses(snap.Now, hourlyCs.Value, dailyCs.Value)
}

// safety runs the safeguards on the measured tick.
func (w *Strategy) safety(st state, dailyCloses []DayClose) Safety {
	snap := st.snap
	reset := snap.Book.ResetAt
	return st.ledger.Check(snap.Now, w.s, snap.ChainID, st.fieldE8, st.orc, budgetE8(snap), st.hourly, reset,
		priceAt(reset, st.hourly, dailyCloses, st.orc))
}

// Watch says what would make Weathervane act next, from the same inputs and rules Decide reads: the trend line the
// next daily close must cross, watch-buy-line at MA x (1 + buffer) while the trend is off and watch-cash-line at
// MA x (1 - buffer) while it is on (see Regime.BuyLineE8), then watch-close-at, when that close is checked. The line
// is given only when yesterday's close is in, so it is the one Decide used on this tick. A parked Weathervane, or one
// whose settings, book, or oracle Decide would hold on, watches nothing.
func (w *Strategy) Watch(_ context.Context, snap sdk.Snapshot) []sdk.Reason {
	s := w.s
	a := snap.Asset
	if snap.ChainID != s.ChainID || !strings.EqualFold(snap.Stable.Address, s.Stable) || !strings.EqualFold(a.Token.Address, s.Asset) ||
		!snap.Book.Readable || snap.Book.Parked != nil {
		return nil
	}
	orc, orcAt, _, priced := assetPrice(snap)
	if !priced || snap.Now.Sub(orcAt) > oracleMaxAge {
		return nil
	}
	st, dailyCloses := w.measure(snap, orc)
	if w.expiryExitActive(snap) || w.safety(st, dailyCloses).Park != nil {
		return nil
	}
	var out []sdk.Reason
	closes := Contiguous(dailyCloses)
	if n := len(closes); n > 0 && closes[n-1].Day.Equal(snap.Now.UTC().Truncate(day).Add(-day)) {
		if reg, ok := ComputeRegime(closes, s.MADays, s.HysteresisBps); ok {
			if reg.On {
				out = append(out, sdk.R(sdk.CodeWatchCashLine, sdk.PriceE8("price", reg.CashLineE8(s.HysteresisBps))))
			} else {
				out = append(out, sdk.R(sdk.CodeWatchBuyLine, sdk.PriceE8("price", reg.BuyLineE8(s.HysteresisBps))))
			}
		}
	}
	return append(out, sdk.R(sdk.CodeWatchCloseAt, sdk.At("at", NextCloseAt(snap.Now))))
}

// trendReason is the context reason every decision after the trend check carries.
func (w *Strategy) trendReason(r Regime) sdk.Reason {
	state := "off"
	if r.On {
		state = "on"
	}
	return sdk.R(CodeTrend, sdk.Name("state", state), sdk.PriceE8("close", r.CloseE8), sdk.PriceE8("ma", r.MAE8),
		sdk.Bps("dist", r.DistBps), sdk.Count("days", int64(w.s.MADays)), sdk.Bps("buffer", w.s.HysteresisBps),
		sdk.At("since", r.Since))
}

// buySize is STRATEGY.md 6's buy: the need toward the target, at most the per-trade cap, the remaining budget, and
// the stable balance, in raw stable units. It reports false below the minimum trade.
func (w *Strategy) buySize(st state) (*big.Int, bool) {
	snap := st.snap
	need := st.targetBps*st.fieldE8/10_000 - st.assetE8
	limits := []int64{need, st.stableE8}
	if g := snap.Asset.Buy; g != nil {
		limits = append(limits, toE8(g.MaxPerTrade, snap.Stable.Decimals), toE8(g.Remaining, snap.Stable.Decimals))
	}
	order := need
	for _, l := range limits {
		order = min(order, l)
	}
	if order < MinTradeE8 {
		return nil, false
	}
	return stableFor(order, snap.Stable.Decimals), true
}

// sellSize is STRATEGY.md 6's sell, in raw asset units: the need above the target, at most the per-trade cap, the
// remaining budget, and the balance. A full exit whose whole balance fits in one sell sells it all, leaving no dust.
func (w *Strategy) sellSize(st state) (qty *big.Int, full, ok bool) {
	snap := st.snap
	tok := snap.Asset.Token
	bal := tok.Balance
	if bal == nil || bal.Sign() <= 0 {
		return nil, false, false
	}
	maxUnits := new(big.Int).Set(bal)
	if g := snap.Asset.Sell; g != nil {
		maxUnits = sdk.MinAmount(maxUnits, g.MaxPerTrade, g.Remaining)
	}
	need := st.assetE8 - st.targetBps*st.fieldE8/10_000
	if st.targetBps == 0 && maxUnits.Cmp(bal) >= 0 {
		qty, full = new(big.Int).Set(bal), true
	} else {
		qty = sdk.MinAmount(unitsFor(need, st.orc, tok.Decimals), maxUnits)
	}
	if usdOf(qty, tok.Decimals, st.orc) < MinTradeE8 {
		return nil, false, false
	}
	return qty, full, true
}

// expiryExitActive reports when the exit takes over from trend trading. A missing or closed sell grant
// also keeps a still-live buy from rebuilding the position.
func (w *Strategy) expiryExitActive(snap sdk.Snapshot) bool {
	if !w.s.ExitBeforeExpiry {
		return false
	}
	g := snap.Asset.Sell
	if g == nil {
		return true
	}
	switch g.Problem(snap.Now) {
	case sdk.CodeNoPermit, sdk.CodePermitExpired:
		return true
	default:
		return !snap.Now.Before(g.Expiry.Add(-expiryWindow))
	}
}

func (w *Strategy) exitBeforeExpiry(st state) (sdk.Intent, []sdk.Reason) {
	snap, tok := st.snap, st.snap.Asset.Token
	g := snap.Asset.Sell
	flat := tok.Balance != nil && tok.Balance.Sign() == 0
	if g == nil {
		if flat {
			return hold(sdk.R(CodeExpiryCashNoDate))
		}
		return hold(sdk.R(CodeExpiryNoSell))
	}
	if pendingTrade(snap) {
		return hold(sdk.R(CodeExpiryPending))
	}
	if flat {
		if g.Expiry.IsZero() {
			return hold(sdk.R(CodeExpiryCashNoDate))
		}
		return hold(sdk.R(CodeExpiryCash, sdk.At("at", g.Expiry)))
	}
	switch problem := g.Problem(snap.Now); problem {
	case sdk.CodeNoPermit, sdk.CodePermitExpired:
		return hold(sdk.R(CodeExpiryNoSell))
	case "":
	default:
		return hold(sdk.R(problem))
	}
	expiry := g.Expiry
	if !snap.Now.Before(expiry.Add(-expirySubmitMargin)) {
		return hold(sdk.R(CodeExpiryCutoff, sdk.At("at", expiry)))
	}
	if blocked, ok := exitGuard(st); ok {
		return hold(blocked)
	}
	qty, _, ok := w.sellSize(st)
	if !ok {
		return hold(sdk.R(sdk.CodeTooSmall))
	}
	return sdk.Sell(tok.Symbol, qty), []sdk.Reason{sdk.R(CodeExpiryExit, sdk.At("at", expiry))}
}

func pendingTrade(snap sdk.Snapshot) bool {
	for _, trade := range snap.Book.Trades {
		if trade.Asset == snap.Asset.Token.Symbol && trade.Pending && !trade.Filled && !trade.DryRun {
			return true
		}
	}
	return false
}

// exitGuard is shared by the two owner-selected cash exits.
func exitGuard(st state) (sdk.Reason, bool) {
	snap, tok := st.snap, st.snap.Asset.Token
	side := sdk.Name("side", string(sdk.ActionSell))
	if t, ok := snap.Book.Last(tok.Symbol, sdk.ActionSell); ok && snap.Now.Sub(t.Time) < sameSpacing {
		return sdk.R(CodeSpacing, side, sdk.At("next", t.Time.Add(sameSpacing))), true
	}
	if n := snap.Book.CountSince(tok.Symbol, sdk.ActionSell, snap.Now.Add(-windowLen)); n >= windowTrades {
		return sdk.R(CodeWindowFull, side, sdk.Count("count", int64(n))), true
	}
	if tick, ok := sdk.FreshSignal[sdk.Price](snap, sdk.SignalKey(sdk.RoleCoinbaseTicker, snap.Asset.Market)); ok {
		if gap := sdk.GapBps(st.orc, tick.Value.PriceE8); gap > oracleGapBps {
			return sdk.R(CodeOracleGap, sdk.Bps("gap", gap), sdk.Bps("limit", oracleGapBps),
				sdk.PriceE8("oracle", st.orc), sdk.PriceE8("spot", tick.Value.PriceE8)), true
		}
	}
	return sdk.Reason{}, false
}

// parked handles a park: hold, or with exit-to-cash sell toward 0% within the permit until flat. The first reason
// is always a park code, so the runner latches the park on the tick it starts.
func (w *Strategy) parked(st state, since time.Time, cause *sdk.Reason) (sdk.Intent, []sdk.Reason) {
	snap := st.snap
	tok := snap.Asset.Token
	var extra []sdk.Reason
	if cause != nil {
		extra = append(extra, *cause)
	}
	park := sdk.R(CodeParked, sdk.At("since", since))
	if st.assetE8 >= MinTradeE8 {
		park = sdk.R(CodeParkedHolding, sdk.At("since", since), sdk.Amount("held", tok.Balance, tok.Decimals, tok.Symbol))
	}
	if w.s.OnPark != OnParkExitToCash || st.assetE8 < MinTradeE8 {
		return hold(append([]sdk.Reason{park}, extra...)...)
	}
	// Preserve the park while a v3 exit waits for its previous transaction to settle.
	if w.s.ExitBeforeExpiry {
		if pendingTrade(snap) {
			return hold(append([]sdk.Reason{park, sdk.R(CodeExpiryPending)}, extra...)...)
		}
		if g := snap.Asset.Sell; g != nil && !snap.Now.Before(g.Expiry.Add(-expirySubmitMargin)) {
			return hold(append([]sdk.Reason{park, sdk.R(CodeExpiryCutoff, sdk.At("at", g.Expiry))}, extra...)...)
		}
	}
	if blocked, ok := exitGuard(st); ok {
		return hold(append([]sdk.Reason{park, blocked}, extra...)...)
	}
	st.targetBps = 0
	qty, _, ok := w.sellSize(st)
	if !ok {
		return hold(append([]sdk.Reason{park}, extra...)...)
	}
	value := sdk.Amount("value", stableFor(usdOf(qty, tok.Decimals, st.orc), snap.Stable.Decimals), snap.Stable.Decimals, snap.Stable.Symbol)
	return sdk.Sell(tok.Symbol, qty), append([]sdk.Reason{sdk.R(CodeParkExit, value, sdk.At("since", since))}, extra...)
}

// priceAt is the asset's price at t: the hourly close at or just before t, else the daily close of the day before,
// else the current oracle price. It is zero for a zero t.
func priceAt(t time.Time, h Hourly, closes []DayClose, orc int64) int64 {
	if t.IsZero() {
		return 0
	}
	if p, ok := h.Before(t); ok {
		return p
	}
	for i := len(closes) - 1; i >= 0; i-- {
		if closes[i].Day.Add(day).After(t) {
			continue
		}
		return closes[i].CloseE8
	}
	return orc
}

// budgetE8 is the weekly permit budget in dollars: the buy grant's total budget, or the sell grant's at the oracle.
func budgetE8(snap sdk.Snapshot) int64 {
	if g := snap.Asset.Buy; g != nil && g.Budget != nil {
		return toE8(g.Budget, snap.Stable.Decimals)
	}
	if g := snap.Asset.Sell; g != nil && g.Budget != nil && snap.Asset.Token.Oracle != nil {
		return usdOf(g.Budget, snap.Asset.Token.Decimals, snap.Asset.Token.Oracle.PriceE8)
	}
	return 0
}
