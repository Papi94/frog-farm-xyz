package trenchdigger

import (
	"context"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate/newsgatetest"
)

var now = time.Date(2026, 12, 4, 12, 30, 0, 0, time.UTC)

const (
	price  = int64(50_000_00000000)
	stable = "0x00000000000000000000000000000000000000c1"
	asset  = "0x00000000000000000000000000000000000000b7"
)

func settings(extra string) string {
	s := `{"schemaVersion":"1","farmhand":"trench-digger","rulebook":"trench-digger-1.0.0","chainId":296,
"stable":"` + stable + `","assets":["` + asset + `"],
"triggers":[{"kind":"drop24hPct","pct":5},{"kind":"belowHighPct","days":30,"pct":20},{"kind":"belowAvgPct","days":20,"pct":10}],
"buySize":"10","cooldownHours":12,"maxBuysPerDay":2,"priceSource":"coinbase","maxSourceGapPct":2`
	return s + extra + "}"
}

func flat(n int, v int64) []int64 {
	out := make([]int64, n)
	for i := range out {
		out[i] = v
	}
	return out
}

// calm is a market sitting at 50,000 with fresh sources and a flat history.
func calm() *sdktest.Builder {
	return newsgatetest.Calm(sdktest.New(now, price).Ticker(price, time.Minute).Round(price, time.Hour).
		Hourly(flat(48, price)...).Daily(flat(40, price)...))
}

// dropped24h sets the hourly close that ended 24 hours ago to ref, and every other hour to the current price.
func dropped24h(b *sdktest.Builder, ref int64) *sdktest.Builder {
	h := flat(48, price)
	// The last bar ends at 12:00; the bar ending at 12:30 minus 24 hours is index 48-25.
	h[48-25] = ref
	return b.Hourly(h...)
}

func eval(t *testing.T, set string, b *sdktest.Builder) sdk.Outcome {
	t.Helper()
	o := sdktest.Evaluate(t, Spec(), set, b.Build())
	if strings.Contains(o.Journal, "does not describe") || strings.ContainsAny(o.Journal, "()—–") {
		t.Fatalf("journal = %q", o.Journal)
	}
	return o
}

func wantHold(t *testing.T, o sdk.Outcome, code sdk.Code, journal string) {
	t.Helper()
	if o.Action != sdk.ActionHold || o.Hold.Code != code {
		t.Fatalf("want hold %s, got %s %+v (%s)", code, o.Action, o.Hold, o.Error)
	}
	if journal != "" && o.Journal != journal {
		t.Fatalf("journal = %q, want %q", o.Journal, journal)
	}
}

func wantBuy(t *testing.T, o sdk.Outcome, usdc int64, code sdk.Code, journal string) {
	t.Helper()
	if o.Action != sdk.ActionBuy || o.Order.AmountIn.Cmp(sdktest.USDC(usdc)) != 0 || o.Reasons[0].Code != code {
		t.Fatalf("want buy %d by %s, got %s order %+v hold %+v", usdc, code, o.Action, o.Order, o.Hold)
	}
	if journal != "" && o.Journal != journal {
		t.Fatalf("journal = %q, want %q", o.Journal, journal)
	}
}

func TestRegisteredOnRoster(t *testing.T) {
	s, ok := sdk.Lookup(Name)
	if !ok || !s.Roster || !s.Sells || !s.VerifyBasis || s.SellsWith(Settings{Exit: Exit{Mode: ExitHold}}) ||
		!s.SellsWith(Settings{Exit: Exit{Mode: ExitTakeProfit}}) {
		t.Fatalf("spec = %+v", s)
	}
}

func TestNoDip(t *testing.T) {
	wantHold(t, eval(t, settings(""), calm()), CodeNoDip,
		"Held. No dip big enough yet. The closest trigger waits for 5% and tWBTC is down 0%.")
}

func TestTriggers(t *testing.T) {
	// 53,000 to 50,000 is 5.66%.
	wantBuy(t, eval(t, settings(""), dropped24h(calm(), 53_000_00000000)), 10, CodeDip24h,
		"Bought 10 tUSDC of tWBTC. tWBTC dropped 5.66% in 24 hours.")
	// 4.9% does not fire.
	wantHold(t, eval(t, settings(""), dropped24h(calm(), 52_576_00000000)), CodeNoDip, "")

	// A 30-day high of 65,000: 23.07% below.
	d := flat(40, price)
	d[25] = 65_000_00000000
	wantBuy(t, eval(t, settings(""), calm().Daily(d...)), 10, CodeBelowHigh,
		"Bought 10 tUSDC of tWBTC. tWBTC is 23.07% below its 30 day high of $65,000.")
	// The same high 35 days ago is outside the window.
	d = flat(40, price)
	d[3] = 65_000_00000000
	wantHold(t, eval(t, settings(""), calm().Daily(d...)), CodeNoDip, "")

	// A 20-day average of 56,000: 10.71% below.
	avgOnly := strings.Replace(settings(""), `{"kind":"drop24hPct","pct":5},{"kind":"belowHighPct","days":30,"pct":20},`, "", 1)
	wantBuy(t, eval(t, avgOnly, calm().Daily(flat(40, 56_000_00000000)...)), 10, CodeBelowAvg,
		"Bought 10 tUSDC of tWBTC. tWBTC is 10.71% below its 20 day average of $56,000.")
}

func TestDeepestTriggerWins(t *testing.T) {
	// 24h: 5.66% against 5% is 1.13x; 30-day high 65,000: 23.07% against 20% is 1.15x.
	d := flat(40, price)
	d[30] = 65_000_00000000
	o := eval(t, settings(""), dropped24h(calm().Daily(d...), 53_000_00000000))
	wantBuy(t, o, 10, CodeBelowHigh, "")
}

func TestDeeperDipTiersStayWithinTheCap(t *testing.T) {
	set := settings(`,"deeperDipMultiplier":1.5`)
	// 10.7% is twice the 5% trigger: 15 tUSDC.
	o := eval(t, set, dropped24h(calm(), 56_000_00000000))
	wantBuy(t, o, 15, CodeDip24h, "")
	if len(o.Reasons) != 2 || o.Reasons[1].Code != CodeDeeperDip {
		t.Fatalf("reasons = %+v", o.Reasons)
	}
	if got, _ := sdk.Render(journal[CodeDeeperDip], o.Reasons[1].Fields); got != "The dip was at least 2 times the trigger, so the buy asked for 15 tUSDC instead of 10 tUSDC." {
		t.Fatalf("deeper journal = %q", got)
	}
	// 16.7% is three times: 22.5 tUSDC requested, clamped to the 20 tUSDC cap.
	o = eval(t, set, dropped24h(calm(), 60_000_00000000))
	if o.Action != sdk.ActionBuy || o.Order.Requested.Cmp(big.NewInt(22_500_000)) != 0 ||
		o.Order.AmountIn.Cmp(sdktest.USDC(20)) != 0 || o.Order.LimitedBy != "per-trade-cap" {
		t.Fatalf("order = %+v", o.Order)
	}
	// Without a multiplier, a deep dip still buys the base size.
	wantBuy(t, eval(t, settings(""), dropped24h(calm(), 60_000_00000000)), 10, CodeDip24h, "")
}

func TestPacing(t *testing.T) {
	dip := func() *sdktest.Builder { return dropped24h(calm(), 53_000_00000000) }
	wantHold(t, eval(t, settings(""), dip().Trade(6*time.Hour, sdk.ActionBuy, sdktest.USDC(10))), CodeCooldown,
		"Held. The last buy was less than 12 hours ago. Next buy can happen after Dec 4 18:30 UTC.")
	wantBuy(t, eval(t, settings(""), dip().Trade(13*time.Hour, sdk.ActionBuy, sdktest.USDC(10))), 10, CodeDip24h, "")
	wantHold(t, eval(t, settings(""), dip().Trade(23*time.Hour, sdk.ActionBuy, sdktest.USDC(10)).Trade(13*time.Hour, sdk.ActionBuy, sdktest.USDC(10))),
		CodeMaxBuys, "Held. Already bought 2 times in the last 24 hours, the most allowed.")
	wantHold(t, eval(t, settings(""), dip().Edit(func(s *sdk.Snapshot) { s.Book.Readable = false })), CodeBookUnread, "")
}

func TestSources(t *testing.T) {
	dip := func() *sdktest.Builder { return dropped24h(calm(), 53_000_00000000) }
	// 3% apart: hold.
	o := eval(t, settings(""), dip().Round(51_500_00000000, time.Hour))
	wantHold(t, o, CodeSourceGap, "Held. Coinbase and Chainlink disagree on the tWBTC price by 2.91%, at or above the 2% limit.")
	// Exactly at the limit holds; just under it trades.
	wantHold(t, eval(t, settings(""), dip().Ticker(51_000_00000000, time.Minute).Round(50_000_00000000, time.Hour)), CodeSourceGap, "")
	under := dropped24h(calm(), 54_000_00000000).Ticker(50_990_00000000, time.Minute).Round(50_000_00000000, time.Hour)
	wantBuy(t, eval(t, settings(""), under), 10, CodeDip24h, "")
	// Stale or missing required sources hold before the strategy runs.
	wantHold(t, eval(t, settings(""), dip().Ticker(price, 10*time.Minute)), sdk.CodeSourceStale,
		"Held. Price data from coinbase.ticker/BTC-USD is missing or out of date.")
	wantHold(t, eval(t, settings(""), dip().Round(price, 26*time.Hour)), sdk.CodeSourceStale, "")
	wantHold(t, eval(t, settings(""), dip().Edit(func(s *sdk.Snapshot) { s.Signals = nil })), sdk.CodeSourceStale, "")
	// Missing history: the trigger cannot fire, and with no other trigger firing, it says so.
	noHist := calm().Edit(func(s *sdk.Snapshot) {
		delete(s.Signals, sdk.SignalKey(sdk.RoleCoinbaseHourly, sdktest.Market))
		delete(s.Signals, sdk.SignalKey(sdk.RoleCoinbaseDaily, sdktest.Market))
	})
	wantHold(t, eval(t, settings(""), noHist), CodeNoHistory, "Held. Not enough price history to check the drop-24h trigger.")
	// A stale hourly series counts as missing.
	stale := calm().Signal(sdk.SignalKey(sdk.RoleCoinbaseHourly, sdktest.Market), now.Add(-3*time.Hour), 2*time.Hour, sdk.Candles{})
	wantHold(t, eval(t, settings(""), stale), CodeNoHistory, "")

	// priceSource chainlink reads the round: Coinbase at 50,000 is no dip, the round at 49,500 is within the gap but
	// still no 5% dip; a 24h reference of 52,200 makes it 5.17% on Chainlink and 4.21% on Coinbase.
	cl := settings("")
	cl = strings.Replace(cl, `"priceSource":"coinbase"`, `"priceSource":"chainlink"`, 1)
	wantBuy(t, eval(t, cl, dropped24h(calm(), 52_200_00000000).Round(49_500_00000000, time.Hour)), 10, CodeDip24h, "")
	wantHold(t, eval(t, settings(""), dropped24h(calm(), 52_200_00000000).Round(49_500_00000000, time.Hour)), CodeNoDip, "")
}

func TestSettingsMustMatchTheVault(t *testing.T) {
	dip := dropped24h(calm(), 53_000_00000000)
	wantHold(t, eval(t, strings.Replace(settings(""), `"chainId":296`, `"chainId":84532`, 1), dip), CodeMismatch, "")
	other := strings.Replace(settings(""), asset, "0x00000000000000000000000000000000000000e1", 1)
	wantHold(t, eval(t, other, dip), CodeMismatch, "")
}

func TestPermitStillWins(t *testing.T) {
	dip := dropped24h(calm(), 53_000_00000000)
	wantHold(t, eval(t, settings(""), dip.Grant(func(g *sdk.Grant) { g.Revoked = true })), sdk.CodePermitExpired, "")
	small := dropped24h(calm(), 53_000_00000000).Grant(func(g *sdk.Grant) { g.Remaining = sdktest.USDC(4) })
	o := eval(t, settings(""), small)
	if o.Order == nil || o.Order.AmountIn.Cmp(sdktest.USDC(4)) != 0 || o.Order.LimitedBy != "budget" {
		t.Fatalf("order = %+v", o.Order)
	}
}

func TestNeverSells(t *testing.T) {
	st := New(Settings{ChainID: 296, Stable: stable, Assets: []string{asset}, BuySize: "10",
		Triggers: []Trigger{{Kind: TriggerDrop24h, Bps: 500}}, MaxSourceGapBps: 200, PriceSource: SourceCoinbase})
	// Prices far above every reference: a selling strategy would trim; Trench Digger only holds.
	snap := calm().Ticker(90_000_00000000, time.Minute).Round(90_000_00000000, time.Minute).Build()
	in, rs := st.Decide(context.Background(), snap)
	if in.Action != sdk.ActionHold || rs[0].Code != CodeNoDip {
		t.Fatalf("intent = %+v %+v", in, rs)
	}
}

func TestEveryCodeHasAPlainTemplate(t *testing.T) {
	if err := Spec().Validate(); err != nil {
		t.Fatal(err)
	}
	for c, tmpl := range journal {
		if strings.ContainsAny(tmpl, "()—–") {
			t.Errorf("%s template has parentheses or a dash: %q", c, tmpl)
		}
	}
}

func TestSettingsKeysAreExact(t *testing.T) {
	base := settings("")
	for _, bad := range []string{
		strings.Replace(base, `"cooldownHours":12`, `"cooldownHours":1,"COOLDOWNHOURS":168`, 1),
		strings.Replace(base, `"cooldownHours":12`, `"CooldownHours":12`, 1),
		strings.Replace(base, `{"kind":"drop24hPct","pct":5}`, `{"KIND":"drop24hPct","pct":5}`, 1),
		strings.Replace(base, `{"kind":"drop24hPct","pct":5}`, `{"\u212aind":"drop24hPct","pct":5}`, 1),
		strings.Replace(base, `{"kind":"drop24hPct","pct":5}`, `{"kind":"drop24hPct","Pct":5}`, 1),
	} {
		if _, err := DecodeSettings([]byte(bad)); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	if _, err := DecodeSettings([]byte(base)); err != nil {
		t.Fatal(err)
	}
}

// The News Gate holds Trench Digger's buys: with the news sources down it fails closed, and off it does not run.
// A document without newsGate, such as one written before the News Gate, runs with the gate on: with the news sources
// down, a buy that would fire holds with news-unavailable and a journal line that names the source and says sells are
// not affected. newsGate off restores the earlier behaviour.
func TestNewsGate(t *testing.T) {
	down := dropped24h(calm(), 53_000_00000000).Edit(func(s *sdk.Snapshot) {
		for k := range s.Signals {
			if strings.HasPrefix(k, "news.") {
				delete(s.Signals, k)
			}
		}
	})
	wantHold(t, eval(t, settings(""), down), newsgate.CodeUnavailable,
		"Held a buy. The defillama-hacks news check is unavailable, so buying pauses until it recovers. Sells are not affected.")
	wantBuy(t, eval(t, settings(`,"newsGate":"off"`), down), 10, CodeDip24h, "")
}

func TestDefaultFarmhandRefusesWideSpreads(t *testing.T) {
	dip := func() *sdktest.Builder { return dropped24h(calm(), 53_000_00000000) }
	wantHold(t, eval(t, settings(""), dip().Edit(func(s *sdk.Snapshot) { s.Asset.Token.SpreadBps = 150 })), sdk.CodeSpreadTooWide, "")
}

// The vault's price check is the owner's option, and Trench Digger works either way. With the check off and a feed,
// the Coinbase price is still cross-checked with Chainlink. With the check off and no feed, there is no round to wait
// for: the cross-check is skipped with a typed reason and the dip buy goes ahead on the Coinbase price.
func TestPriceCheckOptional(t *testing.T) {
	dip := func() *sdktest.Builder { return dropped24h(calm(), 53_000_00000000) }
	wantBuy(t, eval(t, settings(""), dip()), 10, CodeDip24h, "")

	off := eval(t, settings(""), dip().Edit(func(s *sdk.Snapshot) {
		s.Stable.OracleCheckDisabled, s.Asset.Token.OracleCheckDisabled = true, true
	}))
	wantBuy(t, off, 10, CodeDip24h, "")
	if len(off.Notes) != 2 || off.Notes[0].Code != sdk.CodePriceCheckOff {
		t.Fatalf("notes %+v", off.Notes)
	}

	// With a feed, the cross-check still runs: a wide Coinbase and Chainlink gap holds even with the check off.
	gap := dip().Round(price*90/100, time.Hour).Edit(func(s *sdk.Snapshot) { s.Asset.Token.OracleCheckDisabled = true })
	wantHold(t, eval(t, settings(""), gap), CodeSourceGap, "")

	noFeed := func(b *sdktest.Builder) *sdktest.Builder {
		return b.Edit(func(s *sdk.Snapshot) {
			s.Asset.Token.OracleCheckDisabled, s.Asset.Token.Oracle = true, nil
			delete(s.Signals, sdk.SignalKey(sdk.RoleChainlinkRound, s.Asset.Market))
		})
	}
	o := eval(t, settings(""), noFeed(dip()))
	wantBuy(t, o, 10, CodeDip24h, "")
	if last := o.Reasons[len(o.Reasons)-1]; last.Code != sdk.CodeCrossCheckSkipped || last.Fields[0].Text != "tWBTC" {
		t.Fatalf("reasons %+v", o.Reasons)
	}
	// priceSource chainlink with no feed falls back to the Coinbase price rather than holding.
	wantBuy(t, eval(t, strings.Replace(settings(""), `"coinbase"`, `"chainlink"`, 1), noFeed(dip())), 10, CodeDip24h, "")
	// Quiet market, no feed: an ordinary no-dip hold, with the skipped cross-check after it.
	q := eval(t, settings(""), noFeed(calm()))
	wantHold(t, q, CodeNoDip, "")
	if q.Reasons[len(q.Reasons)-1].Code != sdk.CodeCrossCheckSkipped {
		t.Fatalf("reasons %+v", q.Reasons)
	}

	// With the check on, a missing round still holds: the feed is configured, so its absence is a real fault.
	wantHold(t, eval(t, settings(""), dip().Edit(func(s *sdk.Snapshot) {
		delete(s.Signals, sdk.SignalKey(sdk.RoleChainlinkRound, s.Asset.Market))
	})), sdk.CodeSourceStale, "")
	// With the check off but a feed configured, a missing round also holds.
	wantHold(t, eval(t, settings(""), dip().Edit(func(s *sdk.Snapshot) {
		s.Asset.Token.OracleCheckDisabled = true
		delete(s.Signals, sdk.SignalKey(sdk.RoleChainlinkRound, s.Asset.Market))
	})), sdk.CodeSourceStale, "")
	// A settings maxSlippageBps reaches the note.
	sl := eval(t, settings(`,"maxSlippageBps":120`), dip().Edit(func(s *sdk.Snapshot) { s.Stable.OracleCheckDisabled = true }))
	if len(sl.Notes) != 1 || sl.Notes[0].Fields[1].Int != 120 {
		t.Fatalf("notes %+v", sl.Notes)
	}
}
