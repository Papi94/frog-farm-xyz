package weathervane

import (
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate/newsgatetest"
)

// The default tick is five minutes after midnight UTC, the first tick that sees yesterday's close.
var now = time.Date(2026, 12, 4, 0, 5, 0, 0, time.UTC)

const (
	px     = int64(50_000_00000000)
	stable = "0x00000000000000000000000000000000000000c1"
	asset  = "0x00000000000000000000000000000000000000b7"
	// sats is one tWBTC raw unit; 40_000 sats is $20 at 50,000.
	capSats = 40_000
)

func settings(extra map[string]string) string {
	fields := map[string]string{
		"schemaVersion": `"2"`, "farmhand": `"weathervane"`, "rulebook": `"regime-switch-2.0.0"`, "chainId": "296",
		"stable": `"` + stable + `"`, "asset": `"` + asset + `"`, "maDays": "50", "hysteresisPct": "3", "riskOnSharePct": "60",
		"rebalanceBandPct": "10", "lossParkPct": "12", "onPark": `"hold"`, "resumeNonce": "0", "decisionModel": `"off"`,
		"newsGate": `"on"`,
	}
	for k, v := range extra {
		if v == "" {
			delete(fields, k)
		} else {
			fields[k] = v
		}
	}
	var b strings.Builder
	b.WriteString("{")
	first := true
	for _, k := range []string{"schemaVersion", "farmhand", "rulebook", "chainId", "stable", "asset", "maDays", "hysteresisPct",
		"riskOnSharePct", "rebalanceBandPct", "lossParkPct", "onPark", "resumeNonce", "fillCostAlertBps", "decisionModel",
		"modelThresholdPct", "newsGate", "exitBeforeExpiry", "maxSlippageBps"} {
		v, ok := fields[k]
		if !ok {
			continue
		}
		if !first {
			b.WriteString(",")
		}
		first = false
		b.WriteString(`"` + k + `":` + v)
	}
	b.WriteString("}")
	return b.String()
}

// series describes a market: daily closes oldest first, the last being yesterday's, and the price of today's bars.
type series struct {
	closes []int64
	today  int64
	// stormy puts large swings in the last 24 hourly bars.
	stormy bool
	// dailyLast overrides the daily candle's close for yesterday; noDailyLast and noHourlyLast drop yesterday's daily
	// candle or its 23:00 hourly bar.
	dailyLast                 int64
	noDailyLast, noHourlyLast bool
	// forming adds a still-forming daily candle for today.
	forming int64
}

func flatThen(n int, base int64, tail ...int64) []int64 {
	out := make([]int64, 0, n+len(tail))
	for range n {
		out = append(out, base)
	}
	return append(out, tail...)
}

// candlesFor builds hourly bars that walk from each close to the next with a small alternating wiggle, the 23:00 bar
// closing exactly on the day's close, and daily candles at the closes.
func candlesFor(at time.Time, s series) (hourly, daily sdk.Candles) {
	today := at.Truncate(24 * time.Hour)
	n := len(s.closes)
	first := today.Add(-time.Duration(n) * 24 * time.Hour)
	wiggle := func(v int64, h int, big bool) int64 {
		w := int64(1000) // 0.1%
		if big {
			w = 300 // 3%
		}
		if h%2 == 0 {
			return v + v/w
		}
		return v - v/w
	}
	hourlyFrom := today.Add(-124 * 24 * time.Hour)
	prev := s.closes[0]
	for d := 0; d < n; d++ {
		day := first.Add(time.Duration(d) * 24 * time.Hour)
		c := s.closes[d]
		for h := 0; h < 24; h++ {
			start := day.Add(time.Duration(h) * time.Hour)
			if start.Before(hourlyFrom) {
				continue
			}
			v := prev + (c-prev)*int64(h+1)/24
			if h != 23 {
				v = wiggle(v, h, s.stormy && at.Sub(start) <= 25*time.Hour)
			} else if d == n-1 && s.noHourlyLast {
				continue
			}
			hourly = append(hourly, sdk.Candle{Start: start, Interval: time.Hour, LowE8: v, HighE8: v, OpenE8: v, CloseE8: v})
		}
		dc := c
		if d == n-1 && s.dailyLast != 0 {
			dc = s.dailyLast
		}
		if !(d == n-1 && s.noDailyLast) {
			daily = append(daily, sdk.Candle{Start: day, Interval: 24 * time.Hour, LowE8: dc, HighE8: dc, OpenE8: dc, CloseE8: dc})
		}
		prev = c
	}
	for start := today; !start.Add(time.Hour).After(at); start = start.Add(time.Hour) {
		v := wiggle(s.today, start.Hour(), s.stormy)
		hourly = append(hourly, sdk.Candle{Start: start, Interval: time.Hour, LowE8: v, HighE8: v, OpenE8: v, CloseE8: v})
	}
	if s.forming != 0 {
		daily = append(daily, sdk.Candle{Start: today, Interval: 24 * time.Hour, LowE8: s.forming, HighE8: s.forming, OpenE8: s.forming, CloseE8: s.forming})
	}
	return hourly, daily
}

// mkt is a healthy vault at time at with the given market: fresh ticker at the oracle price, a buy grant of $20 per
// trade and $200 in total, a sell grant of 0.0004 tWBTC per trade, and quiet news.
func mkt(at time.Time, s series) *sdktest.Builder {
	price := s.today
	b := sdktest.New(at, price).Ticker(price, time.Minute).SellGrant(big.NewInt(capSats), big.NewInt(10*capSats))
	h, d := candlesFor(at, s)
	last, _ := h.Last()
	b.Signal(sdk.SignalKey(RoleHourlyLong, sdktest.Market), last.End(), 2*time.Hour, h)
	b.Signal(sdk.SignalKey(RoleDailyLong, sdktest.Market), at.Truncate(24*time.Hour), 48*time.Hour, d)
	b.Grant(func(g *sdk.Grant) { g.Window.Limit, g.Window.Remaining = 2, 2 })
	return newsgatetest.Calm(b)
}

// Markets. The trend turns on with yesterday's close when a stretch at 48,500, after a fall from 52,000 turned it off,
// ends at 50,000, 3.03% above the average; it turns off when a stretch at 51,600 ends at 50,000, 3.04% below.
var (
	flipOn  = series{closes: append(flatThen(60, 52_000_00000000), flatThen(90, 48_500_00000000, px)...), today: px}
	stayOn  = series{closes: append(flatThen(60, 52_000_00000000), flatThen(90, 48_500_00000000, px, px)...), today: px}
	flipOff = series{closes: flatThen(150, 51_600_00000000, px), today: px}
	stayOff = series{closes: flatThen(150, 51_600_00000000, px, px), today: px}
)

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
		t.Fatalf("want hold %s, got %s hold %+v reasons %+v order %+v (%s)", code, o.Action, o.Hold, o.Reasons, o.Order, o.Error)
	}
	if journal != "" && o.Journal != journal {
		t.Fatalf("journal = %q\nwant      %q", o.Journal, journal)
	}
}

func wantTrade(t *testing.T, o sdk.Outcome, side sdk.Action, amount *big.Int, code sdk.Code, journal string) {
	t.Helper()
	if o.Action != side || o.Order == nil || o.Order.AmountIn.Cmp(amount) != 0 || o.Reasons[0].Code != code {
		t.Fatalf("want %s %s by %s, got %s order %+v hold %+v reasons %+v (%s)", side, amount, code, o.Action, o.Order, o.Hold, o.Reasons, o.Error)
	}
	if journal != "" && o.Journal != journal {
		t.Fatalf("journal = %q\nwant      %q", o.Journal, journal)
	}
}

func reason(o sdk.Outcome, c sdk.Code) (sdk.Reason, bool) {
	for _, r := range o.Reasons {
		if r.Code == c {
			return r, true
		}
	}
	return sdk.Reason{}, false
}

func TestRegisteredOnRoster(t *testing.T) {
	s, ok := sdk.Lookup(Name)
	if !ok || !s.Roster || !s.Sells || s.Rulebook != "regime-switch-2.0.0" || s.Settings.Schema() != SettingsSchema ||
		!sdk.CodecReads(s.Settings, SettingsSchemaV2) {
		t.Fatalf("spec = %+v", s)
	}
	for _, n := range s.Signals {
		if strings.HasPrefix(n.Role, "news.") && n.Required {
			t.Fatalf("news signal %s is required, so it could hold a sell", n.Role)
		}
	}
}

// STRATEGY.md 10.2: the hysteresis vectors, at MA 100 with a 3% buffer.
func TestHysteresisVectors(t *testing.T) {
	sum := big.NewInt(100_00000000 * 50) // MA = 100.00 over 50 closes
	for _, c := range []struct {
		close       int64
		above, belo bool
	}{
		{102_99000000, false, false}, // prior off: stays off
		{103_01000000, true, false},  // turns on
		{97_01000000, false, false},  // prior on: stays on
		{96_99000000, false, true},   // turns off
	} {
		above, below := band(c.close, sum, 50, 300)
		if above != c.above || below != c.belo {
			t.Fatalf("close %d: above %v below %v", c.close, above, below)
		}
	}
	// The same through the replay: each state holds inside the buffer and flips outside it.
	day0 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	mk := func(vs ...int64) []DayClose {
		var out []DayClose
		for i, v := range vs {
			out = append(out, DayClose{Day: day0.Add(time.Duration(i) * 24 * time.Hour), CloseE8: v})
		}
		return out
	}
	// A 3-day average keeps the arithmetic visible: on at the start, then a close 10% below turns it off.
	r, ok := ComputeRegime(mk(100, 100, 100, 85), 3, 300)
	if !ok || r.On || !r.Flipped || r.Score() != -100 {
		t.Fatalf("regime = %+v", r)
	}
	// 90 against an average of 91.67 is 1.8% below: inside the buffer, so the trend stays off.
	r, _ = ComputeRegime(mk(100, 100, 100, 85, 90), 3, 300)
	if r.On || r.Flipped {
		t.Fatalf("regime = %+v", r)
	}
	if _, ok := ComputeRegime(mk(100, 100), 3, 300); ok {
		t.Fatal("too few closes gave a regime")
	}
}

// The trend state is rebuilt from the candles: the same answer from a shorter window, as long as a close in it left
// the buffer.
func TestRegimeRebuildsTheSameFromAnyWindow(t *testing.T) {
	h, d := candlesFor(now, flipOff)
	all := Contiguous(DailyCloses(now, h, d))
	a, _ := ComputeRegime(all, 50, 300)
	b, _ := ComputeRegime(all[40:], 50, 300)
	if a.On != b.On || a.MAE8 != b.MAE8 || a.Day != b.Day || !a.Decisive || !b.Decisive {
		t.Fatalf("%+v vs %+v", a, b)
	}
}

// Prompt execution: the first tick after 00:00 UTC acts on the new trend.
func TestActsOnTheFirstTickAfterAFlip(t *testing.T) {
	o := eval(t, settings(nil), mkt(now, flipOn))
	wantTrade(t, o, sdk.ActionBuy, sdktest.USDC(20), CodeTrendOn,
		"Spent 20 tUSDC on tWBTC. tWBTC closed 3.02% above its 50-day average, so the trend turned on and Weathervane is building toward its 60% target.")

	held := mkt(now, flipOff).AssetBalance(big.NewInt(1_000_000)).StableBalance(sdktest.USDC(500))
	o = eval(t, settings(nil), held)
	wantTrade(t, o, sdk.ActionSell, big.NewInt(capSats), CodeTrendOff,
		"Sold tWBTC worth 20 tUSDC. tWBTC closed 3.04% below its 50-day average, so Weathervane is moving to cash.")
	// The same before midnight still sees the old trend: no artificial delay, and no early action either.
	o = eval(t, settings(nil), mkt(now.Add(-10*time.Minute), series{closes: append(flatThen(60, 52_000_00000000), flatThen(90, 48_500_00000000)...), today: px}))
	wantHold(t, o, CodeInCash, "")
}

// STRATEGY.md 10.4: at 14:00 UTC the trend uses yesterday's close and ignores today's bars and the forming daily
// candle.
func TestNoLookAhead(t *testing.T) {
	at := now.Add(14 * time.Hour)
	s := stayOff
	s.today, s.forming = 90_000_00000000, 90_000_00000000
	o := eval(t, settings(nil), mkt(at, s).Oracle(func(p *sdk.OraclePrice) { p.PriceE8 = px }).Ticker(px, time.Minute))
	tr, ok := reason(o, CodeTrend)
	if !ok {
		t.Fatalf("no trend reason: %+v", o)
	}
	if c, _ := tr.Field("close"); c.Int != px {
		t.Fatalf("trend used close %d", c.Int)
	}
	if st, _ := tr.Field("state"); st.Text != "off" {
		t.Fatalf("state = %s", st.Text)
	}
}

// The verification condition: the daily close comes from the 23:00 hourly bar and is cross-checked against the daily
// candle. On 2026-11-13 Coinbase served a BTC daily close of 64,113.26 against an hourly 23:00 close of 68,236.54.
func TestDailyCloseCrossCheck(t *testing.T) {
	bad := stayOn
	bad.closes = append(append([]int64(nil), stayOn.closes[:len(stayOn.closes)-1]...), 68_236_54000000)
	bad.dailyLast, bad.today = 64_113_26000000, 68_236_54000000
	o := eval(t, settings(nil), mkt(now, bad))
	wantHold(t, o, CodeCloseMismatch,
		"Held. The tWBTC daily close of $68,236.54 from hourly data differs from the daily candle of $64,113.26 by 6.43%, so the close cannot be trusted.")

	// Within 1% the hourly close is used.
	near := stayOn
	near.dailyLast = px - px/200
	if o := eval(t, settings(nil), mkt(now, near)); o.Action != sdk.ActionBuy {
		t.Fatalf("a 0.5%% difference held: %+v", o.Hold)
	}
	// The 23:00 bar not out yet just after midnight: pending, not a decision on old data.
	pending := stayOn
	pending.noHourlyLast = true
	wantHold(t, eval(t, settings(nil), mkt(now, pending)), CodeClosePending, "Held. The tWBTC daily close for Dec 3 00:00 UTC is not published yet.")
	unchecked := stayOn
	unchecked.noDailyLast = true
	wantHold(t, eval(t, settings(nil), mkt(now, unchecked)), CodeCloseUnchecked, "")
}

func TestHoldsOnTargetAndInCash(t *testing.T) {
	wantHold(t, eval(t, settings(nil), mkt(now, stayOff)), CodeInCash,
		"Stayed in tUSDC. The 50-day trend for tWBTC is off, so Weathervane waits in cash.")
	// 1.2 BTC-equivalent: 0.012 tWBTC is $600 of a $1,000 field, on target.
	onTarget := mkt(now, stayOn).AssetBalance(big.NewInt(1_200_000)).StableBalance(sdktest.USDC(400))
	wantHold(t, eval(t, settings(nil), onTarget), CodeOnTarget,
		"Held steady at 60% tWBTC. The 50-day trend is up and holdings are within the target band.")
	// Dust under $5 while off is cash.
	wantHold(t, eval(t, settings(nil), mkt(now, stayOff).AssetBalance(big.NewInt(9_000))), CodeInCash, "")
}

func TestTrimAndFullExit(t *testing.T) {
	// 0.016 tWBTC is $800 of a $1,000 field: 80%, 20 points over the 60% target.
	heavy := mkt(now, stayOn).AssetBalance(big.NewInt(1_600_000)).StableBalance(sdktest.USDC(200))
	wantTrade(t, eval(t, settings(nil), heavy), sdk.ActionSell, big.NewInt(capSats), CodeTrim,
		"Sold tWBTC worth 20 tUSDC to stay near the 60% target. tWBTC rose to 80% of the vault during the uptrend.")
	// A last chunk that fits in one sell sells the whole balance.
	last := mkt(now, stayOff).AssetBalance(big.NewInt(30_000))
	wantTrade(t, eval(t, settings(nil), last), sdk.ActionSell, big.NewInt(30_000), CodeExitFinal,
		"Sold the last tWBTC, worth 15 tUSDC. Now 100 percent tUSDC. The 50-day trend is off.")
}

// STRATEGY.md 10.3: a risk-off exit during a storm, with buys paused, still sells one cap.
func TestExitDuringStorm(t *testing.T) {
	s := stayOff
	s.stormy = true
	b := mkt(now, s).AssetBalance(big.NewInt(300_000)).StableBalance(sdktest.USDC(100))
	o := eval(t, settings(nil), b)
	wantTrade(t, o, sdk.ActionSell, big.NewInt(capSats), CodeTrendOff, "")
	// The same storm holds a buy.
	s = stayOn
	s.stormy = true
	wantHold(t, eval(t, settings(nil), mkt(now, s)), CodeStormy, "")
}

func TestGuideRules(t *testing.T) {
	// R3: the spot reference 10% above the close 24 hours ago holds a buy.
	wantHold(t, eval(t, settings(nil), mkt(now, stayOn).Ticker(55_000_00000000, time.Minute)), CodeSpike,
		"Held back a tWBTC buy. The price jumped 10% in the last 24 hours.")
	// R7: oracle 2% off spot.
	held := mkt(now, stayOff).AssetBalance(big.NewInt(300_000)).Ticker(px+px/50, time.Minute)
	wantHold(t, eval(t, settings(nil), held), CodeOracleGap, "")
	// R6: a buy within 12 hours of a sell.
	wantHold(t, eval(t, settings(nil), mkt(now, stayOn).Trade(3*time.Hour, sdk.ActionSell, big.NewInt(capSats))), CodeCooldown, "")
	// R6: a full exit bypasses the opposite cooldown but keeps the 1-hour spacing.
	exit := mkt(now, stayOff).AssetBalance(big.NewInt(300_000)).Trade(2*time.Hour, sdk.ActionBuy, sdktest.USDC(20))
	wantTrade(t, eval(t, settings(nil), exit), sdk.ActionSell, big.NewInt(capSats), CodeTrendOff, "")
	spaced := mkt(now, stayOff).AssetBalance(big.NewInt(300_000)).Trade(30*time.Minute, sdk.ActionSell, big.NewInt(capSats))
	wantHold(t, eval(t, settings(nil), spaced), CodeSpacing, "")
	// R8: two sells in 6 hours.
	full := mkt(now, stayOff).AssetBalance(big.NewInt(300_000)).
		Trade(5*time.Hour, sdk.ActionSell, big.NewInt(capSats)).Trade(2*time.Hour, sdk.ActionSell, big.NewInt(capSats))
	wantHold(t, eval(t, settings(nil), full), CodeWindowFull,
		"Held back a tWBTC sell. Weathervane already made 2 of them in the last 6 hours, the most allowed.")
}

// bought puts one buy in the book: usd spent at oraclePrice, receiving out sats, age ago.
func bought(b *sdktest.Builder, age time.Duration, usd int64, oracle int64, out int64) *sdktest.Builder {
	return b.Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, sdk.Trade{Time: now.Add(-age), Side: sdk.ActionBuy, Asset: sdktest.AssetSymbol,
			Amount: sdktest.USDC(usd), Out: big.NewInt(out), OracleE8: oracle})
	})
}

// G1 parks at a 12% loss of the field at approval, with a typed parked hold, and the park latches.
func TestLossParksAndLatches(t *testing.T) {
	// Bought 0.012 tWBTC for $720 at 60,000; now worth $600. The field is $880 and was $1,000: 12% down.
	b := bought(mkt(now, stayOn).AssetBalance(big.NewInt(1_200_000)).StableBalance(sdktest.USDC(280)), 10*24*time.Hour, 720, 60_000_00000000, 1_200_000)
	o := eval(t, settings(nil), b)
	wantHold(t, o, CodeParkedHolding,
		"Parked Weathervane on tWBTC since Dec 4 00:05 UTC while it holds 0.012 tWBTC. All automated trades including protective sells are stopped until you review and resume.")
	if c, ok := reason(o, CodeCauseLoss); !ok {
		t.Fatalf("no cause: %+v", o.Reasons)
	} else if l, _ := c.Field("loss"); l.Int != 1200 {
		t.Fatalf("loss = %d", l.Int)
	}
	if !isPark(o) {
		t.Fatal("the runner would not latch this park")
	}
	// 11.9% does not park.
	b = bought(mkt(now, stayOn).AssetBalance(big.NewInt(1_200_000)).StableBalance(sdktest.USDC(281)), 10*24*time.Hour, 719, 60_000_00000000, 1_200_000)
	if o := eval(t, settings(nil), b); isPark(o) {
		t.Fatalf("parked at 11.9%%: %+v", o.Hold)
	}
	// Latched: a parked Farmhand holds even when the market says buy, until new settings move the reset.
	latched := mkt(now, flipOn).Edit(func(s *sdk.Snapshot) { s.Book.Parked = &sdk.Park{At: now.Add(-48 * time.Hour), Code: CodeParked} })
	wantHold(t, eval(t, settings(nil), latched), CodeParked,
		"Parked Weathervane on tWBTC since Dec 2 00:05 UTC. Automated trades are stopped until you review and resume.")
}

// Resume: new owner settings, for example with a higher resumeNonce, move the book's reset time. The runner then
// clears the latch, and the loss baseline restarts at the resume.
func TestResumeRestartsTheBaseline(t *testing.T) {
	b := bought(mkt(now, stayOn).AssetBalance(big.NewInt(1_200_000)).StableBalance(sdktest.USDC(280)), 10*24*time.Hour, 720, 60_000_00000000, 1_200_000).
		Edit(func(s *sdk.Snapshot) { s.Book.ResetAt = now.Add(-2 * time.Hour) })
	o := eval(t, settings(map[string]string{"resumeNonce": "1"}), b)
	if isPark(o) {
		t.Fatalf("still parked after resume: %+v", o.Hold)
	}
	wantHold(t, o, CodeOnTarget, "")
}

// onPark exit-to-cash sells to 0% within the permit, then holds parked.
func TestExitToCashOnPark(t *testing.T) {
	set := settings(map[string]string{"onPark": `"exit-to-cash"`})
	b := bought(mkt(now, stayOn).AssetBalance(big.NewInt(1_200_000)).StableBalance(sdktest.USDC(280)), 10*24*time.Hour, 720, 60_000_00000000, 1_200_000)
	o := eval(t, set, b)
	wantTrade(t, o, sdk.ActionSell, big.NewInt(capSats), CodeParkExit,
		"Sold tWBTC worth 20 tUSDC to move to cash. A safeguard stopped Weathervane, and it is set to move to cash before it stops.")
	if !isPark(o) {
		t.Fatal("the exit does not latch the park")
	}
	// Latched and still holding: keeps selling, even in a storm and an uptrend.
	s := stayOn
	s.stormy = true
	latched := mkt(now, s).AssetBalance(big.NewInt(400_000)).
		Edit(func(s *sdk.Snapshot) { s.Book.Parked = &sdk.Park{At: now.Add(-3 * time.Hour), Code: CodeParkExit} })
	wantTrade(t, eval(t, set, latched), sdk.ActionSell, big.NewInt(capSats), CodeParkExit, "")
	// Flat: stops.
	flat := mkt(now, stayOn).Edit(func(s *sdk.Snapshot) { s.Book.Parked = &sdk.Park{At: now.Add(-3 * time.Hour), Code: CodeParkExit} })
	wantHold(t, eval(t, set, flat), CodeParked, "")
}

// The fill cost alert: a fill at or beyond the alert line holds buys and trims for 24 hours; risk-off exits go on and
// carry the alert. Hedera's default line is 90 bps, above its adapter's fixed 50.
func TestFillCostAlert(t *testing.T) {
	// $20 at 50,000 is worth 40,000 sats; 39,600 is 1% short.
	costly := func(s series) *sdktest.Builder { return bought(mkt(now, s), 2*time.Hour, 20, px, 39_600) }
	o := eval(t, settings(nil), costly(stayOn))
	wantHold(t, o, CodeFillCost,
		"Held new tWBTC buys and trims until Dec 4 22:05 UTC. A recent fill landed 1% below the Chainlink price, at or beyond the 0.9% alert line.")
	exit := costly(stayOff).AssetBalance(big.NewInt(300_000))
	o = eval(t, settings(nil), exit)
	wantTrade(t, o, sdk.ActionSell, big.NewInt(capSats), CodeTrendOff, "")
	if _, ok := reason(o, CodeFillCost); !ok {
		t.Fatal("the exit does not carry the alert")
	}
	// Hedera's fixed 50 bps fill is normal: no alert.
	normal := bought(mkt(now, stayOn), 2*time.Hour, 20, px, 39_800)
	if o := eval(t, settings(nil), normal); o.Action != sdk.ActionBuy {
		t.Fatalf("a 50 bps fill held: %+v", o.Hold)
	}
	// An owner line of 40 bps alerts on it.
	o = eval(t, settings(map[string]string{"fillCostAlertBps": "40"}), normal)
	wantHold(t, o, CodeFillCost, "")
	if VenueFor(8453).AlertBps != 40 || VenueFor(296).AlertBps != 90 || VenueFor(8453).GapParkBps >= 150 {
		t.Fatal("venue lines")
	}
}

// A costly fill holds buys and trims for its full 24 hours even when a normal fill, here a full exit, follows it.
func TestFillCostAlertSurvivesANormalFill(t *testing.T) {
	// A 1% short buy 14 hours ago, then a full exit at the Chainlink price 13 hours ago, past the 12-hour cooldown: the book is back in cash and
	// the trend says buy.
	b := bought(mkt(now, stayOn), 14*time.Hour, 20, px, 39_600).Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, sdk.Trade{Time: now.Add(-13 * time.Hour), Side: sdk.ActionSell, Asset: sdktest.AssetSymbol,
			Amount: big.NewInt(39_600), Out: big.NewInt(19_800_000), OracleE8: px})
	})
	o := eval(t, settings(nil), b)
	wantHold(t, o, CodeFillCost,
		"Held new tWBTC buys and trims until Dec 4 10:05 UTC. A recent fill landed 1% below the Chainlink price, at or beyond the 0.9% alert line.")

	tok := sdk.Token{Symbol: sdktest.AssetSymbol, Decimals: 8}
	st := sdk.Token{Symbol: sdktest.StableSymbol, Decimals: 6}
	book := sdk.Book{Trades: []sdk.Trade{
		{Time: now.Add(-14 * time.Hour), Side: sdk.ActionBuy, Asset: sdktest.AssetSymbol, Amount: sdktest.USDC(20), Out: big.NewInt(39_600), OracleE8: px},
		{Time: now.Add(-13 * time.Hour), Side: sdk.ActionSell, Asset: sdktest.AssetSymbol, Amount: big.NewInt(39_600), Out: big.NewInt(19_800_000), OracleE8: px},
	}}
	l := NewLedger(book, tok, st, px)
	if !l.Fills[1].GapKnown || l.Fills[1].GapBps >= 90 {
		t.Fatalf("the exit is not a normal measured fill: %+v", l.Fills[1])
	}
	s := Defaults(296, stable, asset)
	sf := l.Check(now, s, 296, 1_000_00000000, px, 0, Hourly{}, time.Time{}, 0)
	if sf.Alert == nil || !sf.Alert.Time.Equal(now.Add(-14*time.Hour)) {
		t.Fatalf("alert = %+v", sf.Alert)
	}
	// 24 hours after the costly fill the alert ends.
	if sf := l.Check(now.Add(10*time.Hour), s, 296, 1_000_00000000, px, 0, Hourly{}, time.Time{}, 0); sf.Alert != nil {
		t.Fatalf("alert after 24 hours: %+v", sf.Alert)
	}
}

// The book may arrive out of time order and with a trade that has no time: the ledger sorts it, so the newest costly
// fill still sets the alert, the zero-time trade counts as the oldest, and flips follow time, not file order.
func TestLedgerOrdersOutOfOrderTrades(t *testing.T) {
	tok := sdk.Token{Symbol: sdktest.AssetSymbol, Decimals: 8}
	st := sdk.Token{Symbol: sdktest.StableSymbol, Decimals: 6}
	costly := sdk.Trade{Time: now.Add(-14 * time.Hour), Side: sdk.ActionBuy, Asset: sdktest.AssetSymbol, Amount: sdktest.USDC(20), Out: big.NewInt(39_600), OracleE8: px}
	exit := sdk.Trade{Time: now.Add(-13 * time.Hour), Side: sdk.ActionSell, Asset: sdktest.AssetSymbol, Amount: big.NewInt(39_600), Out: big.NewInt(19_800_000), OracleE8: px}
	old := sdk.Trade{Time: now.Add(-30 * time.Hour), Side: sdk.ActionBuy, Asset: sdktest.AssetSymbol, Amount: sdktest.USDC(20), Out: big.NewInt(39_000), OracleE8: px}
	zero := sdk.Trade{Side: sdk.ActionBuy, Asset: sdktest.AssetSymbol, Amount: sdktest.USDC(20), Out: big.NewInt(39_000), OracleE8: px}
	s := Defaults(296, stable, asset)
	for _, order := range [][]sdk.Trade{{exit, costly, zero, old}, {costly, exit, old, zero}, {zero, old, costly, exit}} {
		l := NewLedger(sdk.Book{Trades: order}, tok, st, px)
		if len(l.Fills) != 4 || !l.Fills[0].Time.IsZero() || !l.Fills[3].Time.Equal(exit.Time) || l.LastSide() != sdk.ActionSell {
			t.Fatalf("fills not in time order: %+v", l.Fills)
		}
		if len(l.Flips) != 1 || !l.Flips[0].At.Equal(exit.Time) || !l.Flips[0].Prev.Equal(costly.Time) {
			t.Fatalf("flips %+v", l.Flips)
		}
		sf := l.Check(now, s, 296, 1_000_00000000, px, 0, Hourly{}, time.Time{}, 0)
		if sf.Alert == nil || !sf.Alert.Time.Equal(costly.Time) {
			t.Fatalf("alert %+v", sf.Alert)
		}
	}
	// The alert scan alone is order-independent too: a hand-built ledger in reverse order finds the newest costly fill
	// in the window, skipping an older one, one outside the window, and one with no time. Four fills keep G8 out.
	l := Ledger{Fills: []Fill{
		{Time: now.Add(-2 * time.Hour), Side: sdk.ActionBuy, Units: new(big.Int), GapKnown: true, GapBps: 120},
		{Time: now.Add(-5 * time.Hour), Side: sdk.ActionBuy, Units: new(big.Int), GapKnown: true, GapBps: 200},
		{Time: now.Add(-30 * time.Hour), Side: sdk.ActionBuy, Units: new(big.Int), GapKnown: true, GapBps: 500},
		{Side: sdk.ActionBuy, Units: new(big.Int), GapKnown: true, GapBps: 900},
	}}
	if sf := l.Check(now, s, 296, 1_000_00000000, px, 0, Hourly{}, time.Time{}, 0); sf.Alert == nil || sf.Alert.GapBps != 120 {
		t.Fatalf("alert %+v", sf.Alert)
	}
}

// G8: the mean gap over the last five fills above the venue limit parks.
func TestFillGapParks(t *testing.T) {
	b := mkt(now, stayOn)
	for i := 5; i > 0; i-- {
		b = bought(b, time.Duration(i)*7*time.Hour, 20, px, 39_400) // 1.5% short each, above Hedera's 125
	}
	b = b.AssetBalance(big.NewInt(197_000)).StableBalance(sdktest.USDC(900))
	o := eval(t, settings(nil), b)
	wantHold(t, o, CodeParkedHolding, "")
	if _, ok := reason(o, CodeCauseFillGap); !ok {
		t.Fatalf("cause = %+v", o.Reasons)
	}
}

func TestFlipSafeguards(t *testing.T) {
	// Five direction changes in 30 days park; three within 14 days pause buys for 48 hours while the last trade is a
	// sell.
	trades := func(n int) sdk.Book {
		var b sdk.Book
		for i := 0; i < n; i++ {
			side := sdk.ActionBuy
			if i%2 == 1 {
				side = sdk.ActionSell
			}
			b.Trades = append(b.Trades, sdk.Trade{Time: now.Add(-time.Duration(n-i) * 24 * time.Hour), Side: side, Asset: sdktest.AssetSymbol,
				Amount: big.NewInt(1_000_000), Out: big.NewInt(1_000_000), OracleE8: 100_000_000})
		}
		return b
	}
	tok := sdk.Token{Symbol: sdktest.AssetSymbol, Decimals: 6}
	st := sdk.Token{Symbol: sdktest.StableSymbol, Decimals: 6}
	s := Defaults(296, stable, asset)
	l := NewLedger(trades(4), tok, st, 100_000_000) // buy sell buy sell: 3 flips
	sf := l.Check(now, s, 296, 1_000_00000000, 100_000_000, 0, Hourly{}, time.Time{}, 0)
	if sf.Park != nil || !sf.FlipPauseUntil.After(now) {
		t.Fatalf("3 flips: %+v", sf)
	}
	l = NewLedger(trades(6), tok, st, 100_000_000)
	if sf := l.Check(now, s, 296, 1_000_00000000, 100_000_000, 0, Hourly{}, time.Time{}, 0); sf.Park == nil || sf.Park.Code != CodeCauseFlips {
		t.Fatalf("5 flips: %+v", sf)
	}
	// After a resume the old flips no longer count.
	if sf := l.Check(now, s, 296, 1_000_00000000, 100_000_000, 0, Hourly{}, now.Add(-time.Hour), 100_000_000); sf.Park != nil {
		t.Fatalf("flips before the resume parked: %+v", sf.Park)
	}
}

func TestDailyLossPausesBuysOnly(t *testing.T) {
	// 0.012 tWBTC bought a week ago; the price fell 10% over the last day, a $60 drop on a $1,000 field: 6%.
	s := series{closes: flatThen(150, 55_000_00000000, 55_000_00000000), today: 49_500_00000000}
	at := now.Add(23 * time.Hour)
	b := mkt(at, s).AssetBalance(big.NewInt(1_200_000)).StableBalance(sdktest.USDC(400)).
		Oracle(func(p *sdk.OraclePrice) { p.PriceE8 = 49_500_00000000 }).Ticker(49_500_00000000, time.Minute).
		Edit(func(s *sdk.Snapshot) {
			s.Book.Trades = []sdk.Trade{{Time: at.Add(-7 * 24 * time.Hour), Side: sdk.ActionBuy, Asset: sdktest.AssetSymbol,
				Amount: sdktest.USDC(660), Out: big.NewInt(1_200_000), OracleE8: 55_000_00000000}}
		})
	snap := b.Build()
	h, _ := sdk.FreshSignal[sdk.Candles](snap, sdk.SignalKey(RoleHourlyLong, sdktest.Market))
	l := NewLedger(snap.Book, snap.Asset.Token, snap.Stable, 49_500_00000000)
	sf := l.Check(at, Defaults(296, stable, asset), 296, 994_00000000, 49_500_00000000, 0, NewHourly(at, h.Value), time.Time{}, 0)
	if sf.Park != nil || !sf.BuyPauseUntil.After(at) || sf.BuyPauseDrop < 400 {
		t.Fatalf("safety = %+v", sf)
	}
}

// The News Gate holds Weathervane's buys and never its sells, even with every news source down.
func TestNewsGate(t *testing.T) {
	fomc := mkt(now, stayOn).Signal(newsgate.RoleCalendar, now, time.Hour, newsgate.Calendar{Events: []newsgate.Event{
		{Kind: newsgate.KindFOMC, At: now.Add(3 * time.Hour)}, {Kind: newsgate.KindCPI, At: now.Add(9 * 24 * time.Hour)},
		{Kind: newsgate.KindFOMC, At: now.Add(40 * 24 * time.Hour)}}})
	o := eval(t, settings(nil), fomc)
	wantHold(t, o, newsgate.CodeFOMC,
		"Held a buy. The Fed announces rates at Dec 4 03:05 UTC, so buying pauses until 4 hours after, at Dec 4 07:05 UTC.")
	if o.DecidedBy != "post:news-gate" {
		t.Fatalf("decided by %s", o.DecidedBy)
	}
	noNews := func(b *sdktest.Builder) *sdktest.Builder {
		return b.Edit(func(s *sdk.Snapshot) {
			for k := range s.Signals {
				if strings.HasPrefix(k, "news.") {
					delete(s.Signals, k)
				}
			}
		})
	}
	wantHold(t, eval(t, settings(nil), noNews(mkt(now, stayOn))), newsgate.CodeUnavailable, "")
	exit := noNews(mkt(now, stayOff).AssetBalance(big.NewInt(300_000)))
	wantTrade(t, eval(t, settings(nil), exit), sdk.ActionSell, big.NewInt(capSats), CodeTrendOff, "")
	// Off: no gate.
	if o := eval(t, settings(map[string]string{"newsGate": `"off"`}), noNews(mkt(now, stayOn))); o.Action != sdk.ActionBuy {
		t.Fatalf("gate off still held: %+v", o.Hold)
	}
}

func TestSettingsMismatchAndBook(t *testing.T) {
	wantHold(t, eval(t, settings(map[string]string{"chainId": "8453"}), mkt(now, stayOn)), CodeMismatch, "")
	b := mkt(now, stayOn).Edit(func(s *sdk.Snapshot) { s.Book.Readable = false })
	wantHold(t, eval(t, settings(nil), b), CodeBookUnread, "")
	short := series{closes: flatThen(30, px), today: px}
	wantHold(t, eval(t, settings(nil), mkt(now, short)), CodeHistoryShort, "")
}

func isPark(o sdk.Outcome) bool {
	cs := []sdk.Code{}
	if o.Hold != nil {
		cs = append(cs, o.Hold.Code)
	}
	if len(o.Reasons) > 0 {
		cs = append(cs, o.Reasons[0].Code)
	}
	for _, c := range cs {
		for _, p := range Spec().Parks {
			if c == p {
				return true
			}
		}
	}
	return false
}

func TestCardCopy(t *testing.T) {
	for _, s := range []string{Card.Name, Card.Tagline, Card.WhatItDoes, Card.HowOften, Card.Watches, Card.Risk} {
		if s == "" || strings.ContainsAny(s, "()—–") {
			t.Fatalf("card copy %q", s)
		}
	}
	if !strings.Contains(Card.Risk, "past edge came from a few large trend moves that may not repeat") {
		t.Fatal("risk line changed")
	}
}

// The engine's default-roster checks apply: a spread above 100 bps on a checked token holds before Weathervane runs.
func TestEngineRefusesUnsafeTokens(t *testing.T) {
	wantHold(t, eval(t, settings(nil), mkt(now, flipOn).Edit(func(s *sdk.Snapshot) { s.Asset.Token.SpreadBps = 150 })), sdk.CodeSpreadTooWide, "")
}

// The vault's price check is the owner's option, and Weathervane works either way: with the check off and a feed it
// values the asset at the feed exactly as before; with no feed it values it at the Coinbase spot price and notes that
// the oracle against spot cross-check was skipped.
func TestPriceCheckOptional(t *testing.T) {
	on := eval(t, settings(nil), mkt(now, flipOn))
	if on.Action != sdk.ActionBuy {
		t.Fatalf("check on: %s %+v", on.Action, on.Hold)
	}
	off := eval(t, settings(nil), mkt(now, flipOn).Edit(func(s *sdk.Snapshot) {
		s.Stable.OracleCheckDisabled, s.Asset.Token.OracleCheckDisabled = true, true
	}))
	if off.Action != sdk.ActionBuy || off.Order.AmountIn.Cmp(on.Order.AmountIn) != 0 || off.Order.OracleE8 != on.Order.OracleE8 {
		t.Fatalf("check off with a feed: %s %+v", off.Action, off.Order)
	}
	if _, skipped := reason(off, sdk.CodeCrossCheckSkipped); skipped {
		t.Fatal("a feed is configured, so the cross-check runs")
	}
	bare := eval(t, settings(nil), mkt(now, flipOn).Edit(func(s *sdk.Snapshot) {
		s.Asset.Token.OracleCheckDisabled, s.Asset.Token.Oracle = true, nil
	}))
	if bare.Action != sdk.ActionBuy || bare.Order.OracleE8 != 0 {
		t.Fatalf("check off without a feed: %s %+v %+v", bare.Action, bare.Order, bare.Hold)
	}
	if r := bare.Reasons[len(bare.Reasons)-1]; r.Code != sdk.CodeCrossCheckSkipped {
		t.Fatalf("reasons %+v", bare.Reasons)
	}
	// A feed that is configured but unusable, or reads zero, is not a price either: with the check off, Weathervane
	// values at spot exactly as without a feed, never at the stale or zero oracle number.
	for name, edit := range map[string]func(s *sdk.Snapshot){
		"unusable round": func(s *sdk.Snapshot) {
			s.Asset.Token.Oracle.Usable, s.Asset.Token.Oracle.PriceE8 = false, 1_000_00000000
		},
		"zero price": func(s *sdk.Snapshot) { s.Asset.Token.Oracle.PriceE8 = 0 },
	} {
		o := eval(t, settings(nil), mkt(now, flipOn).Edit(func(s *sdk.Snapshot) {
			s.Asset.Token.OracleCheckDisabled = true
			edit(s)
		}))
		if o.Action != sdk.ActionBuy || o.Order.AmountIn.Cmp(bare.Order.AmountIn) != 0 || o.Reasons[len(o.Reasons)-1].Code != sdk.CodeCrossCheckSkipped {
			t.Fatalf("%s: %s %+v %+v %+v", name, o.Action, o.Order, o.Hold, o.Reasons)
		}
	}
	// With the check on, an unusable feed holds in the engine before Weathervane runs.
	wantHold(t, eval(t, settings(nil), mkt(now, flipOn).Edit(func(s *sdk.Snapshot) { s.Asset.Token.Oracle.Usable = false })), sdk.CodePriceStale, "")
	// Without a feed and without a fresh spot price there is nothing to value at: the engine holds on the stale source.
	wantHold(t, eval(t, settings(nil), mkt(now, flipOn).Edit(func(s *sdk.Snapshot) {
		s.Asset.Token.OracleCheckDisabled, s.Asset.Token.Oracle = true, nil
		delete(s.Signals, sdk.SignalKey(sdk.RoleCoinbaseTicker, s.Asset.Market))
	})), sdk.CodeSourceStale, "")
}

// A trend-off tick waits in cash and watches the close that would turn the trend on: MA x 1.03 with the 3% buffer,
// from the same tick's trend reason, and when that close is checked. While on target it holds and watches the line
// below. Pauses and parks map to their states.
func TestWatchLinesAndStates(t *testing.T) {
	o := eval(t, settings(nil), mkt(now, stayOff))
	wantHold(t, o, CodeInCash, "")
	if o.State != sdk.StateWaiting || o.Reasons[0].Code != CodeInCash {
		t.Fatalf("state %q reasons %+v", o.State, o.Reasons)
	}
	trend, ok := reason(o, CodeTrend)
	ma, _ := trend.Field("ma")
	if !ok || ma.Int <= 0 {
		t.Fatalf("trend = %+v", trend)
	}
	if len(o.Watch) != 2 || o.Watch[0].Code != sdk.CodeWatchBuyLine || o.Watch[1].Code != sdk.CodeWatchCloseAt {
		t.Fatalf("watch = %+v", o.Watch)
	}
	line, _ := o.Watch[0].Field("price")
	if want := ma.Int * 103 / 100; line.Int != want || line.Int != ma.Int*10_300/10_000 {
		t.Fatalf("buy line %d, want ma %d x 1.03 = %d", line.Int, ma.Int, want)
	}
	at, _ := o.Watch[1].Field("at")
	if at.Int != now.UTC().Truncate(24*time.Hour).Add(24*time.Hour).Unix() {
		t.Fatalf("close at %d", at.Int)
	}

	onTarget := mkt(now, stayOn).AssetBalance(big.NewInt(1_200_000)).StableBalance(sdktest.USDC(400))
	o = eval(t, settings(nil), onTarget)
	trend, _ = reason(o, CodeTrend)
	ma, _ = trend.Field("ma")
	if o.State != sdk.StateHolding || len(o.Watch) == 0 || o.Watch[0].Code != sdk.CodeWatchCashLine {
		t.Fatalf("on target: state %q watch %+v", o.State, o.Watch)
	}
	if line, _ := o.Watch[0].Field("price"); line.Int != ma.Int*9_700/10_000 {
		t.Fatalf("cash line %d, ma %d", line.Int, ma.Int)
	}

	spec := Spec()
	for code, want := range map[sdk.Code]sdk.State{CodeBuyPause: sdk.StatePaused, CodeFlipPause: sdk.StatePaused,
		CodeFillCost: sdk.StatePaused, CodeParked: sdk.StateParked, CodeParkedHolding: sdk.StateParked, CodeParkExit: sdk.StateParked,
		CodeOnTarget: sdk.StateHolding, CodeInCash: sdk.StateWaiting, newsgate.CodeCPI: sdk.StatePaused} {
		if got := spec.StateOf(code); got != want {
			t.Errorf("%s: state %q, want %q", code, got, want)
		}
	}
}
