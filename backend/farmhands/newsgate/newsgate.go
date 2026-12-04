// Package newsgate is the News Gate: a shared, restrict-only SDK guard that holds new buys around systemic news, from
// the Town Crier news study's rules TC-R1 to TC-R3, summarized under News Gate in design.md. Weathervane and Trench
// Digger both use it, on by default with a settings toggle.
//
// It holds a buy:
//
//   - while the vault's stable reads at or below $0.992 on its Chainlink feed (TC-R1, the on-chain peg check);
//   - from 4 hours before to 4 hours after an FOMC statement or a CPI release, from the official calendars (TC-R3);
//   - for 72 hours after a systemic solvency shock (TC-R2): a CEX hack of at least $25M on DefiLlama's hack list, a
//     USDT hourly close at or below $0.995 on Coinbase, or a broad GDELT media panic.
//
// It never holds a sell, and it never starts or enlarges a trade: it is a guard, and the engine lets guards only veto
// or lower. Unlike the study's TC-R1 and TC-R3, which also froze sells, this gate restricts buys only, so a risk-off
// exit is never delayed. Regulatory lawsuits are deliberately not shocks: in the study they overreacted and bounced.
//
// Fail-closed for buys only: when the calendar, the hack list, or the USDT candles are missing or stale, buys hold
// with news-unavailable. GDELT is optional, because it rate-limits; without it the other signals still apply.
//
// No headline or free text is read into a decision: sources keep only typed fields (times, amounts, categories, and
// prices), and every hold is a typed code with a journal template. The decision model news classifier from the study
// (Stage 1) is not part of this gate.
package newsgate

import (
	"context"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// Rule constants from the study's defaults.
const (
	// PegFloorE8 is TC-R1's line: the stable at or below $0.992.
	PegFloorE8 = 99_200_000
	// Blackout is TC-R3's window on each side of a release.
	Blackout = 4 * time.Hour
	// ShockPause is TC-R2's buy pause after a shock.
	ShockPause = 72 * time.Hour
	// HackMinUSD is the smallest CEX hack that counts as a shock.
	HackMinUSD = 25_000_000
	// USDTFloorE8 is the USDT hourly close that counts as a depeg.
	USDTFloorE8 = 99_500_000
)

// Signal roles. None is required by the engine, so a missing news source can never hold a sell; the guard fails
// closed for buys instead.
const (
	RoleCalendar = "news.calendar"
	RoleHacks    = "news.hacks"
	RoleUSDT     = "news.usdt"
	RoleGDELT    = "news.gdelt"
)

// Needs are the signals a Farmhand using the gate declares.
func Needs() []sdk.SignalNeed {
	return []sdk.SignalNeed{{Role: RoleCalendar}, {Role: RoleHacks}, {Role: RoleUSDT}, {Role: RoleGDELT}}
}

// Reason codes.
const (
	CodeStableDepeg sdk.Code = "news-stable-depeg"
	CodeFOMC        sdk.Code = "news-fomc"
	CodeCPI         sdk.Code = "news-cpi"
	CodeHack        sdk.Code = "news-hack"
	CodeUSDTDepeg   sdk.Code = "news-usdt-depeg"
	CodePanic       sdk.Code = "news-panic"
	CodeUnavailable sdk.Code = "news-unavailable"
)

// Journal is the gate's plain-language catalog, merged into each Farmhand's own. No parentheses and no em or en
// dashes; no headline ever fills a placeholder.
var Journal = map[sdk.Code]string{
	CodeStableDepeg: "Held a buy. The {stable} price feed reads {gap} below one dollar, so buying pauses until the peg recovers. Sells are not affected.",
	CodeFOMC:        "Held a buy. The Fed announces rates at {at}, so buying pauses until 4 hours after, at {until}.",
	CodeCPI:         "Held a buy. US inflation data comes out at {at}, so buying pauses until 4 hours after, at {until}.",
	CodeHack:        "Held a buy. DefiLlama reports an exchange hack of {amount} on {day}, so buying pauses until {until}.",
	CodeUSDTDepeg:   "Held a buy. USDT traded {gap} below one dollar at {at}, so buying pauses until {until}.",
	CodePanic:       "Held a buy. Crypto news coverage on {day} ran at {ratio} of normal with a sharply negative tone, so buying pauses until {until}.",
	CodeUnavailable: "Held a buy. The {source} news check is unavailable, so buying pauses until it recovers. Sells are not affected.",
}

// Codes lists the gate's codes.
func Codes() []sdk.Code {
	return []sdk.Code{CodeStableDepeg, CodeFOMC, CodeCPI, CodeHack, CodeUSDTDepeg, CodePanic, CodeUnavailable}
}

// AddTo merges the gate's codes and templates into a spec. Its signals come with Enable, so a Farmhand with the gate
// off never fetches them.
func AddTo(s *sdk.Spec) {
	s.Codes = append(s.Codes, Codes()...)
	j := make(map[sdk.Code]string, len(s.Journal)+len(Journal))
	for k, v := range s.Journal {
		j[k] = v
	}
	for k, v := range Journal {
		j[k] = v
	}
	s.Journal = j
}

// Enable adds the gate and its signals to a Farmhand's parts. Call it from Build when the settings turn the gate on.
func Enable(p *sdk.Parts) {
	p.Guards = append(p.Guards, Guard{})
	p.Signals = append(p.Signals, Needs()...)
}

// Guard is the News Gate. Pre always passes, because a pre-check cannot tell a buy from a sell; Post vetoes a sized
// buy and passes every sell.
type Guard struct{}

func (Guard) Name() string                                { return "news-gate" }
func (Guard) Pre(context.Context, sdk.Snapshot) sdk.Check { return sdk.Pass() }

// Post vetoes a buy the gate blocks.
func (Guard) Post(_ context.Context, s sdk.Snapshot, o sdk.Order) sdk.Check {
	if o.Side != sdk.ActionBuy {
		return sdk.Pass()
	}
	if r, ok := Check(s); ok {
		return sdk.Veto(r)
	}
	return sdk.Pass()
}

// WatchAhead is how far ahead the gate names the next scheduled release as a watch line.
const WatchAhead = 7 * 24 * time.Hour

// Event names of the watch line, as catalog names.
const (
	EventCPI  = "us-cpi"
	EventFOMC = "fomc"
)

// Watch names the next scheduled release whose buy pause starts within WatchAhead, as watch-news with the event and
// the time buying pauses: 4 hours before the release. A release whose window is already open is the hold's own
// reason, so it is not repeated here.
func (Guard) Watch(_ context.Context, s sdk.Snapshot) []sdk.Reason {
	c, ok := sdk.FreshSignal[Calendar](s, RoleCalendar)
	if !ok {
		return nil
	}
	ev, ok := c.Value.Next(s.Now.Add(Blackout), WatchAhead)
	if !ok {
		return nil
	}
	name := EventCPI
	if ev.Kind == KindFOMC {
		name = EventFOMC
	}
	return []sdk.Reason{sdk.R(sdk.CodeWatchNews, sdk.Name("event", name), sdk.At("at", ev.At.Add(-Blackout)))}
}

// Check returns the reason the gate holds a buy at the snapshot's time, if any. Rules that read healthy sources are
// checked first, so a real block shows even when another source is down; then any required source that is missing
// or stale holds with news-unavailable.
func Check(s sdk.Snapshot) (sdk.Reason, bool) {
	now := s.Now
	// TC-R1: the vault stable's own Chainlink feed, used whenever the stable has a usable one, whether or not its price
	// check is on. A stable with no usable feed and the check off skips this rule: the engine's not-priced note on the
	// outcome says so, and the other rules still run.
	if o := s.Stable.Oracle; (o == nil || !o.Usable || o.PriceE8 <= 0) && s.Stable.OracleCheckDisabled {
	} else if o == nil || !o.Usable || o.PriceE8 <= 0 {
		return sdk.R(CodeUnavailable, sdk.Name("source", "stable-peg")), true
	} else if o.PriceE8 <= PegFloorE8 {
		return sdk.R(CodeStableDepeg, sdk.Bps("gap", sdk.DropBps(o.PriceE8, 100_000_000)), sdk.PriceE8("price", o.PriceE8)), true
	}
	var unavailable string
	// TC-R2: shocks within the last 72 hours.
	if h, ok := sdk.FreshSignal[Hacks](s, RoleHacks); ok {
		if hk, hit := h.Value.Active(now); hit {
			return sdk.R(CodeHack, sdk.PriceE8("amount", hk.AmountUSD*100_000_000), sdk.At("day", hk.Day),
				sdk.At("until", hk.Day.Add(24*time.Hour+ShockPause))), true
		}
	} else {
		unavailable = "defillama-hacks"
	}
	if u, ok := sdk.FreshSignal[sdk.Candles](s, RoleUSDT); ok {
		if c, hit := usdtDepeg(u.Value, now); hit {
			return sdk.R(CodeUSDTDepeg, sdk.Bps("gap", sdk.DropBps(c.CloseE8, 100_000_000)), sdk.At("at", c.End()),
				sdk.At("until", c.End().Add(ShockPause))), true
		}
	} else if unavailable == "" {
		unavailable = "coinbase-usdt"
	}
	if g, ok := sdk.FreshSignal[Panic](s, RoleGDELT); ok {
		if d, hit := g.Value.Active(now); hit {
			return sdk.R(CodePanic, sdk.At("day", d.Day), sdk.Bps("ratio", d.RatioBps),
				sdk.At("until", d.Day.Add(24*time.Hour+ShockPause))), true
		}
	}
	// TC-R3: the official release calendar.
	if c, ok := sdk.FreshSignal[Calendar](s, RoleCalendar); ok && c.Value.Covers(now) {
		if ev, hit := c.Value.Within(now, Blackout); hit {
			code := CodeCPI
			if ev.Kind == KindFOMC {
				code = CodeFOMC
			}
			return sdk.R(code, sdk.At("at", ev.At), sdk.At("until", ev.At.Add(Blackout))), true
		}
	} else if unavailable == "" {
		unavailable = "macro-calendar"
	}
	if unavailable != "" {
		return sdk.R(CodeUnavailable, sdk.Name("source", unavailable)), true
	}
	return sdk.Reason{}, false
}

// usdtDepeg returns the newest hourly USDT close at or below the floor that ended within the last 72 hours.
func usdtDepeg(cs sdk.Candles, now time.Time) (sdk.Candle, bool) {
	for i := len(cs) - 1; i >= 0; i-- {
		c := cs[i]
		if c.End().After(now) || now.Sub(c.End()) >= ShockPause {
			continue
		}
		if c.CloseE8 <= USDTFloorE8 {
			return c, true
		}
	}
	return sdk.Candle{}, false
}

// Hack is one structured DefiLlama hack record: no name, description, or other text is kept.
type Hack struct {
	// Day is the record's UTC date.
	Day       time.Time `json:"day"`
	AmountUSD int64     `json:"amountUsd"`
	CEX       bool      `json:"cex"`
}

// Hacks are recent hack records.
type Hacks struct {
	Items []Hack `json:"items"`
}

// Active returns the largest CEX hack of at least HackMinUSD whose 72-hour pause, counted from the end of its
// reported day, still runs at now.
func (h Hacks) Active(now time.Time) (Hack, bool) {
	var best Hack
	found := false
	for _, x := range h.Items {
		if !x.CEX || x.AmountUSD < HackMinUSD || x.Day.After(now) || !now.Before(x.Day.Add(24*time.Hour+ShockPause)) {
			continue
		}
		if !found || x.AmountUSD > best.AmountUSD {
			best, found = x, true
		}
	}
	return best, found
}

// PanicDay is one GDELT day that met the panic test.
type PanicDay struct {
	Day time.Time `json:"day"`
	// RatioBps is the day's coverage share against its 90-day median: 25000 is 2.5 times.
	RatioBps int64 `json:"ratioBps"`
}

// Panic lists recent panic days.
type Panic struct {
	Days []PanicDay `json:"days"`
}

// Active returns the newest panic day whose 72-hour pause, from the end of the day, still runs at now.
func (p Panic) Active(now time.Time) (PanicDay, bool) {
	for i := len(p.Days) - 1; i >= 0; i-- {
		d := p.Days[i]
		if !d.Day.After(now) && now.Before(d.Day.Add(24*time.Hour+ShockPause)) {
			return d, true
		}
	}
	return PanicDay{}, false
}
