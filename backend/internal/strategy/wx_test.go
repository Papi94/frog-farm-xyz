package strategy

import (
	"context"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/book"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/news"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/signals"
)

// agreeing returns four criteria, n of which lean toward the choice at moderate strength or more; the rest are
// neutral.
func agreeing(c decision.Choice, n int) []provider.CriterionReading {
	lean := [5]float64{0, 0, 0.1, 0.5, 0.4} // E = 4.3, lean-buy, moderate
	if c == decision.ChoiceSell {
		lean = [5]float64{0.4, 0.5, 0.1, 0, 0}
	}
	var out []provider.CriterionReading
	for i, id := range []string{"C1", "C2", "C3", "C4"} {
		lv := [5]float64{0, 0.1, 0.8, 0.1, 0}
		if i < n {
			lv = lean
		}
		out = append(out, provider.CriterionReading{ID: id, Levels: lv})
	}
	return out
}

func TestDeriveCriterion(t *testing.T) {
	exact := []struct {
		lv       [5]float64
		verdict  string
		strength string
	}{
		{[5]float64{0, 0, 0.45, 0.10, 0.45}, LeanBuy, StrengthModerate}, // E 4.00, p4+p5 0.55
		{[5]float64{0, 0, 0.50, 0.00, 0.50}, Neutral, StrengthModerate}, // E 4.00, p4+p5 0.50
		{[5]float64{0, 0, 0, 0.5, 0.5}, LeanBuy, StrengthStrong},        // E 4.50
		{[5]float64{0, 0, 0.5, 0.5, 0}, Neutral, StrengthModerate},      // E 3.50, p4+p5 0.50
		{[5]float64{0, 0, 0.45, 0.55, 0}, LeanBuy, StrengthModerate},    // E 3.55
		{[5]float64{0, 0, 0.55, 0.45, 0}, Neutral, StrengthWeak},        // E 3.45
		{[5]float64{0.5, 0.5, 0, 0, 0}, LeanSell, StrengthStrong},       // E 1.50
		{[5]float64{0, 0.55, 0.45, 0, 0}, LeanSell, StrengthModerate},   // E 2.45
		{[5]float64{0, 0, 1, 0, 0}, Neutral, StrengthWeak},              // E 3.00
		{[5]float64{0.25, 0, 0, 0, 0.75}, Neutral, StrengthModerate},    // E 4.00 but... p4+p5 0.75 -> lean-buy
	}
	exact[len(exact)-1].verdict = LeanBuy
	for _, c := range exact {
		got := DeriveCriterion("C1", c.lv)
		if got.Verdict != c.verdict || got.Strength != c.strength {
			t.Errorf("%v: %s %s (E %d), want %s %s", c.lv, got.Verdict, got.Strength, got.ExpectedBps, c.verdict, c.strength)
		}
	}
}

func TestPostRules(t *testing.T) {
	good := ShadowReading{Choice: decision.ChoiceBuy, PFwd: 0.9, PRev: 0.85, OrdersAgree: true, Criteria: agreeing(decision.ChoiceBuy, 2)}
	strongAgainst := agreeing(decision.ChoiceBuy, 3)
	strongAgainst[3].Levels = [5]float64{0.6, 0.4, 0, 0, 0}
	cases := []struct {
		name    string
		lean    decision.Choice
		r       ShadowReading
		weather Weather
		pass    bool
		hold    HoldReason
		by      string
		tier    int64
	}{
		{"medium", decision.ChoiceBuy, good, WeatherNormal, true, "", "", TierMediumBps},
		{"full", decision.ChoiceBuy, ShadowReading{Choice: decision.ChoiceBuy, PFwd: 0.95, PRev: 0.92, OrdersAgree: true,
			Criteria: agreeing(decision.ChoiceBuy, 3)}, WeatherCalm, true, "", "", TierFullBps},
		{"full needs calm", decision.ChoiceBuy, ShadowReading{Choice: decision.ChoiceBuy, PFwd: 0.95, PRev: 0.92, OrdersAgree: true,
			Criteria: agreeing(decision.ChoiceBuy, 3)}, WeatherNormal, true, "", "", TierMediumBps},
		{"full needs 3 checks", decision.ChoiceBuy, ShadowReading{Choice: decision.ChoiceBuy, PFwd: 0.95, PRev: 0.95, OrdersAgree: true,
			Criteria: agreeing(decision.ChoiceBuy, 2)}, WeatherCalm, true, "", "", TierMediumBps},
		{"orders disagree", decision.ChoiceBuy, func() ShadowReading { r := good; r.OrdersAgree = false; return r }(), WeatherNormal, false, HoldModelOrdersDisagree, "R9", 0},
		{"below bar", decision.ChoiceBuy, func() ShadowReading { r := good; r.PRev = 0.7999; return r }(), WeatherNormal, false, HoldModelBelowBar, "R9", 0},
		{"model says wait", decision.ChoiceBuy, ShadowReading{Choice: decision.ChoiceHold, PFwd: 0.9, PRev: 0.9, OrdersAgree: true}, WeatherNormal, false, HoldModelSaysWait, "R9", 0},
		{"one check", decision.ChoiceBuy, func() ShadowReading { r := good; r.Criteria = agreeing(decision.ChoiceBuy, 1); return r }(), WeatherNormal, false, HoldChecksDisagree, "R10", 0},
		{"strongly against", decision.ChoiceBuy, func() ShadowReading { r := good; r.Criteria = strongAgainst; return r }(), WeatherNormal, false, HoldChecksDisagree, "R10", 0},
		{"no rubric", decision.ChoiceBuy, func() ShadowReading { r := good; r.Criteria = nil; return r }(), WeatherNormal, false, HoldChecksDisagree, "R10", 0},
		{"almanac disagrees", decision.ChoiceSell, good, WeatherNormal, false, HoldAlmanacDisagrees, "R11", 0},
		{"unavailable", decision.ChoiceBuy, ShadowReading{Unavailable: true}, WeatherNormal, false, HoldModelUnavailable, "S6", 0},
		{"invalid", decision.ChoiceBuy, ShadowReading{Unavailable: true, Invalid: true}, WeatherNormal, false, HoldInvalidModelAnswer, "S6", 0},
	}
	for _, c := range cases {
		got := PostRules(c.lean, c.r, c.weather)
		if got.Pass != c.pass || got.Hold != c.hold || got.By != c.by || got.TierBps != c.tier {
			t.Errorf("%s: %+v", c.name, got)
		}
	}
}

// Vector 3 for the model path: an unknown DVOL never yields the full tier, whatever the model says.
func TestVectorUnknownDVOLNeverFull(t *testing.T) {
	strong := ShadowReading{Choice: decision.ChoiceBuy, PFwd: 0.99, PRev: 0.99, OrdersAgree: true, Criteria: agreeing(decision.ChoiceBuy, 4)}
	for rv := 0.0; rv <= 3; rv += 0.05 {
		if got := PostRules(decision.ChoiceBuy, strong, WeatherOf(rv, 1, nil)); got.TierBps == TierFullBps {
			t.Fatalf("full tier without DVOL at rv %v", rv)
		}
	}
}

func sizeIn() WxSizeInputs {
	return WxSizeInputs{TierBps: TierSmallBps, CapQuote: big.NewInt(25_000_000), BuyBudgetLeft: big.NewInt(150_000_000),
		SellBudgetLeft: big.NewInt(300_000), SellCapBase: big.NewInt(50_000), VaultQuote: big.NewInt(250_000_000),
		VaultBase: big.NewInt(0), PriceE8: 50_000_00000000, QuoteDecimals: 6, BaseDecimals: 8, MinQuote: big.NewInt(5_000_000),
		BuyCeilingBps: 6000, SellFloorBps: 3500}
}

func TestSizeTrade(t *testing.T) {
	type c struct {
		name   string
		side   decision.Choice
		mut    func(*WxSizeInputs)
		amount int64
		by     string
		small  bool
	}
	cases := []c{
		{"small buy", decision.ChoiceBuy, func(*WxSizeInputs) {}, 10_000_000, "tier", false},
		{"medium buy", decision.ChoiceBuy, func(i *WxSizeInputs) { i.TierBps = TierMediumBps }, 17_500_000, "tier", false},
		{"full buy", decision.ChoiceBuy, func(i *WxSizeInputs) { i.TierBps = TierFullBps }, 25_000_000, "tier", false},
		{"budget", decision.ChoiceBuy, func(i *WxSizeInputs) { i.BuyBudgetLeft = big.NewInt(6_000_000) }, 6_000_000, "budget", false},
		{"balance", decision.ChoiceBuy, func(i *WxSizeInputs) { i.VaultQuote = big.NewInt(4_000_000) }, 2_400_000, "band", true},
		// 250 field at 59.2% BTC: room to 60% is 2.00.
		{"band", decision.ChoiceBuy, func(i *WxSizeInputs) { i.VaultQuote = big.NewInt(102_000_000); i.VaultBase = big.NewInt(296_000) }, 2_000_000, "band", true},
		// 100 cash + 200 of BTC (66.7%): trim down to 35% would allow 95; the tier is 10.
		{"small sell", decision.ChoiceSell, func(i *WxSizeInputs) { i.VaultQuote = big.NewInt(100_000_000); i.VaultBase = big.NewInt(400_000) }, 20_000, "tier", false},
		{"sell grant cap", decision.ChoiceSell, func(i *WxSizeInputs) {
			i.VaultQuote, i.VaultBase, i.SellCapBase = big.NewInt(100_000_000), big.NewInt(400_000), big.NewInt(12_000)
		}, 12_000, "grant-cap", false},
		{"sell at floor", decision.ChoiceSell, func(i *WxSizeInputs) { i.VaultQuote = big.NewInt(162_500_000); i.VaultBase = big.NewInt(175_000) }, 0, "band", true},
	}
	for _, x := range cases {
		in := sizeIn()
		x.mut(&in)
		got, err := SizeTrade(x.side, in)
		if err != nil || got.AmountIn.Int64() != x.amount || got.LimitedBy != x.by || got.TooSmall != x.small {
			t.Errorf("%s: %+v amount %v (%v)", x.name, got, got.AmountIn, err)
		}
	}
	if _, err := SizeTrade(decision.ChoiceHold, sizeIn()); err == nil {
		t.Error("hold sized")
	}
	bad := sizeIn()
	bad.PriceE8 = 0
	if _, err := SizeTrade(decision.ChoiceBuy, bad); err == nil {
		t.Error("zero price sized")
	}
}

// Sizes never exceed the per-trade caps, the budgets, or the balances, at any tier and mix.
func TestSizeNeverExceedsLimits(t *testing.T) {
	for _, tier := range []int64{TierSmallBps, TierMediumBps, TierFullBps} {
		for q := int64(0); q <= 300_000_000; q += 37_000_000 {
			for b := int64(0); b <= 600_000; b += 70_000 {
				for _, budget := range []int64{0, 3_000_000, 150_000_000} {
					in := sizeIn()
					in.TierBps, in.VaultQuote, in.VaultBase = tier, big.NewInt(q), big.NewInt(b)
					in.BuyBudgetLeft, in.SellBudgetLeft = big.NewInt(budget), big.NewInt(budget/500)
					buy, _ := SizeTrade(decision.ChoiceBuy, in)
					if buy.AmountIn.Cmp(in.CapQuote) > 0 || buy.AmountIn.Cmp(in.BuyBudgetLeft) > 0 || buy.AmountIn.Cmp(in.VaultQuote) > 0 {
						t.Fatalf("buy %v over a limit: %+v", buy.AmountIn, in)
					}
					sell, _ := SizeTrade(decision.ChoiceSell, in)
					if sell.AmountIn.Cmp(in.SellCapBase) > 0 || sell.AmountIn.Cmp(in.SellBudgetLeft) > 0 || sell.AmountIn.Cmp(in.VaultBase) > 0 ||
						sell.QuoteValue.Cmp(in.CapQuote) > 0 {
						t.Fatalf("sell %v over a limit: %+v", sell.AmountIn, in)
					}
				}
			}
		}
	}
}

func TestSituationLabelsAreValid(t *testing.T) {
	f := okFacts()
	for _, v := range []int64{-900, -500, -499, -150, 0, 149, 150, 499, 500, 900} {
		for _, sh := range []int64{0, 2000, 2500, 3500, 4000, 4500, 5500, 6000, 9000} {
			for _, fu := range []*int64{nil, i64(-100), i64(0), i64(250), i64(500)} {
				f.FeedRefGap = v / 6
				if f.FeedRefGap < 0 {
					f.FeedRefGap = -f.FeedRefGap
				}
				s := SituationOf(f, AlmanacInputs{TrendBps: v, StretchBps: v, ShareBps: sh, DayMoveBps: v, FundingE2: fu})
				if err := s.Validate(); err != nil {
					t.Fatalf("%v", err)
				}
			}
		}
	}
	if LastTradeLabel(t0, ptime(t0.Add(-13*time.Hour)), ptime(t0.Add(-time.Hour))) != "sold under 12h" ||
		LastTradeLabel(t0, ptime(t0.Add(-49*time.Hour)), nil) != "over 48h" || LastTradeLabel(t0, nil, nil) != "none" {
		t.Fatal("last trade labels")
	}
}

// ---- Safeguards.

const p50k = int64(50_000_00000000)

var hireT = t0.Add(-10 * 24 * time.Hour)

func fill(at time.Time, side book.Side, usd int64, priceE8 int64, block uint64) book.Fill {
	if side == book.SideBuy {
		in := big.NewInt(usd * 1_000_000)
		out := new(big.Int).Mul(big.NewInt(usd), big.NewInt(1e16))
		out.Quo(out, big.NewInt(priceE8)).Mul(out, big.NewInt(9950)).Quo(out, big.NewInt(10000))
		return book.Fill{Block: block, Time: at, Side: side, AmountIn: in, AmountOut: out, PriceE8: priceE8}
	}
	// usd of BTC at the price.
	sats := new(big.Int).Mul(big.NewInt(usd), big.NewInt(1e16))
	sats.Quo(sats, big.NewInt(priceE8))
	out := big.NewInt(usd * 1_000_000 * 9950 / 10000)
	return book.Fill{Block: block, Time: at, Side: side, AmountIn: sats, AmountOut: out, PriceE8: priceE8}
}

func guardIn(b book.Book, pNow, pDay int64) GuardInputs {
	return GuardInputs{Now: t0, Book: b, PriceNowE8: pNow, PriceBaselineE8: b.HirePriceE8, PriceDayAgoE8: pDay, FieldNowE6: 250_000_000}
}

func testBook(fills ...book.Fill) book.Book {
	return book.Book{Tokens: book.Tokens{QuoteDecimals: 6, BaseDecimals: 8}, Hire: hireT, HirePriceE8: p50k, Fills: fills}
}

func TestGuardsG1ParksOnTimingLoss(t *testing.T) {
	// Bought 150 at the top of a 20% spike that came straight back: the benchmark held little, so timing lost.
	b := testBook(fill(t0.Add(-2*time.Hour), book.SideBuy, 150, 60_000_00000000, 1))
	out := EvaluateGuards(DefaultWxGuardParams(), WxGuardState{State: GuardOK, Baseline: hireT}, guardIn(b, p50k, p50k), "0xp")
	if out.State.State != GuardParked || out.State.By != "G1" || len(out.Trips) != 1 || out.Trips[0].Validate() != nil ||
		out.Trips[0].Resume != "owner" || out.State.ParkedSequence != 1 {
		t.Fatalf("G1: %+v", out)
	}
	// The same market loss without the Farmhand's bad timing (held from hire) does not park: G1 watches timing,
	// not the market, and M1 only alerts.
	held := testBook(fill(hireT, book.SideBuy, 150, p50k, 1))
	out = EvaluateGuards(DefaultWxGuardParams(), WxGuardState{State: GuardOK, Baseline: hireT}, guardIn(held, 40_000_00000000, 40_000_00000000), "0xp")
	if out.State.State != GuardOK || len(out.Alerts) != 1 || out.Alerts[0].ID != "M1" {
		t.Fatalf("market loss: %+v", out)
	}
}

func TestGuardsG2PausesThenParks(t *testing.T) {
	// Bought yesterday at the high, price now 3% lower than the day-ago price while the benchmark held half.
	b := testBook(fill(t0.Add(-20*time.Hour), book.SideBuy, 100, 52_000_00000000, 1))
	p := DefaultWxGuardParams()
	p.G1TimingE6 = -100_000_000 // isolate G2
	st := WxGuardState{State: GuardOK, Baseline: hireT}
	out := EvaluateGuards(p, st, guardIn(b, 49_000_00000000, 50_000_00000000), "0xp")
	if out.State.State != GuardPaused || out.State.By != "G2" || !out.State.Until.Equal(t0.Add(24*time.Hour)) || out.DayChangeE6 > p.G2DailyE6 {
		t.Fatalf("first G2: %+v", out)
	}
	// While paused it is not re-evaluated.
	again := EvaluateGuards(p, out.State, guardIn(b, 49_000_00000000, 50_000_00000000), "0xp")
	if again.State.State != GuardPaused || len(again.Trips) != 0 {
		t.Fatalf("paused re-evaluated: %+v", again)
	}
	// A second trip within 7 days parks.
	st2 := out.State
	st2.State, st2.Until = GuardOK, time.Time{}
	second := EvaluateGuards(p, st2, guardIn(b, 49_000_00000000, 50_000_00000000), "0xp")
	if second.State.State != GuardParked || second.State.By != "G2" {
		t.Fatalf("second G2: %+v", second)
	}
}

func TestGuardsG3G4G5G8(t *testing.T) {
	p := DefaultWxGuardParams()
	base := WxGuardState{State: GuardOK, Baseline: hireT}
	// Three losing trims (each sells at a lower price than paid) pause buys for 72 h from the last.
	b := testBook(
		fill(t0.Add(-60*time.Hour), book.SideBuy, 60, 52_000_00000000, 1),
		fill(t0.Add(-40*time.Hour), book.SideSell, 10, 50_000_00000000, 2),
		fill(t0.Add(-30*time.Hour), book.SideSell, 10, 50_000_00000000, 3),
		fill(t0.Add(-20*time.Hour), book.SideSell, 10, 50_000_00000000, 4),
	)
	p.G1TimingE6, p.G2DailyE6 = -100_000_000, -100_000_000
	out := EvaluateGuards(p, base, guardIn(b, p50k, p50k), "0xp")
	if out.NoBuyBy != "G3" || !out.NoBuyUntil.Equal(t0.Add(52*time.Hour)) || out.State.State != GuardBuysPaused || out.NoSellBy != "" {
		t.Fatalf("G3: %+v", out)
	}
	// G4: buy, sell, buy, sell within 7 days blocks the side opposite the last fill.
	f4 := testBook(
		fill(t0.Add(-70*time.Hour), book.SideBuy, 20, p50k, 1),
		fill(t0.Add(-50*time.Hour), book.SideSell, 5, 51_000_00000000, 2),
		fill(t0.Add(-30*time.Hour), book.SideBuy, 20, p50k, 3),
		fill(t0.Add(-10*time.Hour), book.SideSell, 5, 51_000_00000000, 4),
	)
	out = EvaluateGuards(p, base, guardIn(f4, p50k, p50k), "0xp")
	if out.NoBuyBy != "G4" || !out.NoBuyUntil.Equal(t0.Add(38*time.Hour)) {
		t.Fatalf("G4: %+v", out)
	}
	// G5: fees over 30 days at 2% of the field park. 250 field -> $5 limit; 1,000 of buys at 0.5% = $5.
	var fs []book.Fill
	for i := range 10 {
		fs = append(fs, fill(t0.Add(-time.Duration(100-i)*time.Hour), book.SideBuy, 100, p50k, uint64(i+1)))
	}
	out = EvaluateGuards(p, base, guardIn(testBook(fs...), p50k, p50k), "0xp")
	if out.State.State != GuardParked || out.State.By != "G5" {
		t.Fatalf("G5: %+v", out)
	}
	// Unknown field value: wait, never park.
	gi := guardIn(testBook(fs...), p50k, p50k)
	gi.FieldNowE6 = 0
	if out := EvaluateGuards(p, base, gi, "0xp"); out.WaitBy != "G5" || out.State.State != GuardOK || len(out.Trips) != 0 {
		t.Fatalf("G5 unknown: %+v", out)
	}
	// Unknown prices: wait, never park, even on a book that would park.
	for _, zero := range []func(*GuardInputs){func(g *GuardInputs) { g.PriceNowE8 = 0 }, func(g *GuardInputs) { g.PriceBaselineE8 = 0 },
		func(g *GuardInputs) { g.PriceDayAgoE8 = 0 }} {
		gi := guardIn(testBook(fs...), p50k, p50k)
		zero(&gi)
		if out := EvaluateGuards(p, base, gi, "0xp"); out.WaitBy != "S1.prices" || out.State.State != GuardOK || len(out.Trips) != 0 {
			t.Fatalf("unknown price: %+v", out)
		}
	}
	// G8: Hedera's fixed 50 bps spread never trips the 125 bps limit.
	if out := EvaluateGuards(p, base, guardIn(testBook(fs[:5]...), p50k, p50k), "0xp"); out.State.State != GuardOK {
		t.Fatalf("G8 on Hedera: %+v", out)
	}
	// An ended pause clears with a report.
	paused := WxGuardState{State: GuardPaused, By: "G2", Until: t0.Add(-time.Minute), Baseline: hireT}
	if out := EvaluateGuards(p, paused, guardIn(testBook(), p50k, p50k), "0xp"); out.State.State != GuardOK || len(out.Trips) != 1 ||
		out.Trips[0].Event != GuardEventCleared || out.Trips[0].Validate() != nil {
		t.Fatalf("clear: %+v", out)
	}
}

func TestRestoreFailsClosed(t *testing.T) {
	ctx := context.Background()
	until := t0.Add(time.Hour)
	parked := GuardReport{Sequence: 1, At: t0.Add(-time.Hour), GuardID: "G1", Event: GuardEventParked, State: GuardParked, Unit: UnitUSDE6, Resume: "owner"}
	paused := GuardReport{Sequence: 1, At: t0.Add(-time.Hour), GuardID: "G2", Event: GuardEventPaused, State: GuardPaused, Unit: UnitUSDE6, Resume: "time", ResumeAt: &until}
	cleared := GuardReport{Sequence: 2, At: t0, GuardID: "G2", Event: GuardEventCleared, State: GuardOK, Unit: UnitCount}
	resumed := GuardReport{Sequence: 2, At: t0, GuardID: "G1", Event: GuardEventResumeAccepted, State: GuardOK, Unit: UnitCount}
	cases := []struct {
		name string
		log  *MemoryGuardLog
		want GuardState
	}{
		{"unreadable", &MemoryGuardLog{Err: errors.New("indexer down")}, GuardWaiting},
		{"empty", &MemoryGuardLog{}, GuardOK},
		{"parked", &MemoryGuardLog{List: []GuardReport{parked}}, GuardParked},
		{"parked then an unverified resume record", &MemoryGuardLog{List: []GuardReport{parked, resumed}}, GuardParked},
		{"paused", &MemoryGuardLog{List: []GuardReport{paused}}, GuardPaused},
		{"paused then cleared", &MemoryGuardLog{List: []GuardReport{paused, cleared}}, GuardOK},
		{"malformed", &MemoryGuardLog{List: []GuardReport{{Sequence: 1, At: t0, GuardID: "G9", Event: "x"}}}, GuardParked},
		{"out of order", &MemoryGuardLog{List: []GuardReport{cleared, paused}}, GuardParked},
	}
	for _, c := range cases {
		if got := Restore(ctx, c.log, hireT); got.State != c.want {
			t.Errorf("%s: %+v", c.name, got)
		}
	}
	if got := Restore(ctx, &MemoryGuardLog{List: []GuardReport{paused}}, hireT); len(got.G2Trips) != 1 {
		t.Error("G2 trips not restored")
	}
}

// A parked Farmhand stays parked: the resume stub refuses every resume.
func TestParkedStaysParked(t *testing.T) {
	st := WxGuardState{State: GuardParked, By: "G1", ParkedSequence: 4, Baseline: hireT}
	err := st.Resume(context.Background(), NoResumeVerifier{}, FarmhandResume{ParkedSequence: 4}, t0)
	if !errors.Is(err, ErrResumeNotImplemented) || st.State != GuardParked {
		t.Fatalf("resume: %v %+v", err, st)
	}
	if err := st.Resume(context.Background(), nil, FarmhandResume{ParkedSequence: 4}, t0); err == nil || st.State != GuardParked {
		t.Fatal("nil verifier resumed")
	}
	// A verifier that accepts lifts it and resets the G1 baseline (for when the real verifier exists).
	if err := st.Resume(context.Background(), acceptAll{}, FarmhandResume{ParkedSequence: 3}, t0); err == nil {
		t.Fatal("resume for another park accepted")
	}
	if err := st.Resume(context.Background(), acceptAll{}, FarmhandResume{ParkedSequence: 4}, t0); err != nil || st.State != GuardOK || !st.Baseline.Equal(t0) {
		t.Fatalf("accepted resume: %v %+v", err, st)
	}
}

type acceptAll struct{}

func (acceptAll) VerifyResume(context.Context, FarmhandResume) error { return nil }

func TestModelHealth(t *testing.T) {
	h := NewModelHealth(20, 6)
	for range 14 {
		h.Record(false)
	}
	for range 6 {
		h.Record(true)
	}
	if !h.Healthy() || h.Bad() != 6 {
		t.Fatal("6 of 20 is healthy")
	}
	h.Record(true)
	if h.Healthy() {
		t.Fatal("7 of 20 is not")
	}
	for range 20 {
		h.Record(false)
	}
	if !h.Healthy() || h.Bad() != 0 {
		t.Fatal("old failures age out")
	}
}

// ---- The composed strategy.

// wxTick is a tick that passes every gate: a light field (20% BTC), a firm market-driven buy lean, healthy news.
func wxTick() *WxTick {
	b := testBook()
	return &WxTick{
		Block:     100,
		BuyGrant:  WxGrant{Live: true, ExpiresAt: t0.Add(5 * 24 * time.Hour), Remaining: big.NewInt(150_000_000), PerTradeCap: big.NewInt(25_000_000)},
		SellGrant: WxGrant{Live: true, ExpiresAt: t0.Add(5 * 24 * time.Hour), Remaining: big.NewInt(300_000), PerTradeCap: big.NewInt(50_000)},
		// 200 cash + 0.001 BTC at 50k = 50 -> 20% share.
		VaultQuote: big.NewInt(200_000_000), VaultBase: big.NewInt(100_000),
		AdapterQuote: big.NewInt(1_000_000_000), AdapterBase: big.NewInt(1_000_000),
		OperatorGasTrades: 20, FeedPriceE8: p50k, FeedUpdatedAt: t0.Add(-time.Hour), PegPriceE8: 99_990_000,
		Book: &b, BookThrough: 100, PriceBaselineE8: p50k, PriceDayAgoE8: p50k,
		Market: signals.Market{
			At: t0, RefE8: 50_050_00000000, RefAt: t0.Add(-time.Minute), CoinbaseRefE8: 50_050_00000000, KrakenRefE8: 50_050_00000000,
			// MA7 52,000 vs MA30 51,000: rising (+196 bps, +10); REF 3.75% below MA7 (+15); day move -2.8% (+5).
			MA7E8: 52_000_00000000, MA30E8: 51_000_00000000, DayAgoE8: 51_500_00000000, CandlesAt: t0.Add(-30 * time.Minute),
			RV: 0.03, RVMedian: 0.03, RVKnown: true, FundingE2: i64(50), TypicalMoveBps: 300, TypicalKnown: true,
		},
		News: news.Facts{Healthy: true},
	}
}

func newWx(t *testing.T, p WxParams, m provider.Provider, log GuardLog, gate EvidenceGate) *Weathervane {
	t.Helper()
	w, err := NewWeathervane(p, m, log, gate)
	if err != nil {
		t.Fatal(err)
	}
	return w
}

func decideWx(t *testing.T, w *Weathervane, tick *WxTick) Verdict {
	t.Helper()
	v, err := w.Decide(context.Background(), Input{Now: t0, Wx: tick})
	if err != nil {
		t.Fatalf("decide: %v", err)
	}
	if v.Validate() != nil {
		t.Fatalf("invalid verdict %+v", v)
	}
	return v
}

func TestWeathervanePhaseABuys(t *testing.T) {
	w := newWx(t, DefaultWxParams(), nil, &MemoryGuardLog{}, nil)
	v := decideWx(t, w, wxTick())
	tr := w.LastTrace()
	if v.Choice != decision.ChoiceBuy || v.DecidedBy != "S5b" || tr.Sizing == nil || tr.Sizing.AmountIn.Int64() != 10_000_000 ||
		tr.Model != nil || tr.Almanac.Lean != decision.ChoiceBuy || tr.Inputs.ShareBps != 2000 || len(tr.Guards.Checks) == 0 {
		t.Fatalf("verdict %+v trace %+v", v, tr)
	}
	if tr.ParamsHash == "" || tr.ParamsHash == (func() string { p := DefaultWxParams(); p.Phase = PhaseB; return p.ParamsHash() })() {
		t.Fatal("the phase must change the params hash")
	}
}

func TestWeathervaneHoldsFailClosed(t *testing.T) {
	cases := []struct {
		name   string
		mut    func(*WxTick)
		reason HoldReason
		by     string
	}{
		{"book unreadable", func(x *WxTick) { x.Book = nil }, HoldWaitingForIndexer, "S1.book"},
		{"permit expired", func(x *WxTick) { x.BuyGrant.Live, x.SellGrant.Live = false, false }, HoldPermitExpired, "S2.permit"},
		{"feed stale", func(x *WxTick) { x.FeedUpdatedAt = t0.Add(-26 * time.Hour) }, HoldPriceStale, "S2.feed"},
		{"peg", func(x *WxTick) { x.PegPriceE8 = 98_000_000 }, HoldRuleBlock, "S2.peg"},
		{"gas", func(x *WxTick) { x.OperatorGasTrades = 1 }, HoldOperatorGasLow, "S2.gas"},
		{"REF missing", func(x *WxTick) { x.Market.RefE8 = 0 }, HoldPriceStale, "R1"},
		{"typical move missing", func(x *WxTick) { x.Market.TypicalKnown = false }, HoldPriceStale, "R1"},
		{"news down", func(x *WxTick) { x.News.Healthy = false }, HoldNewsUnknown, "R25"},
		{"severe news", func(x *WxTick) { x.News.SevereFlag = true }, HoldRuleBlock, "R18"},
		{"macro window", func(x *WxTick) { x.News.MacroWindow = true }, HoldRuleBlock, "R20"},
		{"storm unknown blocks the buy", func(x *WxTick) { x.News.Storm, x.News.StormUnknown = true, true }, HoldRuleBlock, "R24"},
		{"buy budget spent", func(x *WxTick) { x.BuyGrant.Remaining = big.NewInt(1_000_000) }, HoldBudgetSpent, "S2.buy-budget"},
		{"adapter inventory", func(x *WxTick) { x.AdapterBase = big.NewInt(100) }, HoldAdapterInventory, "S2.inventory"},
		{"window", func(x *WxTick) {
			b := testBook(fill(t0.Add(-2*time.Hour), book.SideBuy, 10, p50k, 1), fill(t0.Add(-time.Hour), book.SideBuy, 10, p50k, 2))
			x.Book = &b
		}, HoldWindow, "S2.window"},
	}
	for _, c := range cases {
		w := newWx(t, DefaultWxParams(), nil, &MemoryGuardLog{}, nil)
		tick := wxTick()
		c.mut(tick)
		v := decideWx(t, w, tick)
		if v.Choice != decision.ChoiceHold || v.Hold != c.reason || v.DecidedBy != c.by {
			t.Errorf("%s: %+v", c.name, v)
		}
	}
}

// A missing input never shows a lean, and its ratios stay neutral.
func TestWeathervaneMissingInputsNoLean(t *testing.T) {
	w := newWx(t, DefaultWxParams(), nil, &MemoryGuardLog{}, nil)
	tick := wxTick()
	tick.Market.RefE8 = 0
	decideWx(t, w, tick)
	tr := w.LastTrace()
	if tr.Almanac.Lean != decision.ChoiceHold || tr.Inputs.StretchBps != 0 || tr.Inputs.DayMoveBps != 0 || len(tr.Inputs.Missing) != 1 {
		t.Fatalf("almanac %+v inputs %+v", tr.Almanac, tr.Inputs)
	}
}

func TestWeathervaneRestartWaitsThenRecovers(t *testing.T) {
	log := &MemoryGuardLog{Err: errors.New("indexer down")}
	w := newWx(t, DefaultWxParams(), nil, log, nil)
	if v := decideWx(t, w, wxTick()); v.Hold != HoldWaitingForIndexer || v.DecidedBy != "S1.guard" {
		t.Fatalf("waiting: %+v", v)
	}
	log.Err = nil
	if v := decideWx(t, w, wxTick()); v.Choice != decision.ChoiceBuy {
		t.Fatalf("recovered: %+v", v)
	}
}

// A G1 park is written to the guard log, survives a restart (a new instance), and never sells.
func TestWeathervaneParkSurvivesRestart(t *testing.T) {
	log := &MemoryGuardLog{}
	tick := wxTick()
	b := testBook(fill(t0.Add(-2*time.Hour), book.SideBuy, 150, 60_000_00000000, 1))
	tick.Book = &b
	w := newWx(t, DefaultWxParams(), nil, log, nil)
	v := decideWx(t, w, tick)
	if v.Hold != HoldGuardParked || v.DecidedBy != "G1" || v.Trip == nil || len(log.List) != 1 {
		t.Fatalf("park: %+v log %+v", v, log.List)
	}
	// Even with a perfect tick afterwards, a new instance on the same log stays parked.
	w2 := newWx(t, DefaultWxParams(), nil, log, nil)
	if v := decideWx(t, w2, wxTick()); v.Hold != HoldGuardParked || v.Choice != decision.ChoiceHold {
		t.Fatalf("after restart: %+v", v)
	}
	if err := w2.Resume(context.Background(), FarmhandResume{ParkedSequence: w2.GuardState().ParkedSequence}, t0); err == nil {
		t.Fatal("resume stub accepted")
	}
	if v := decideWx(t, w2, wxTick()); v.Hold != HoldGuardParked {
		t.Fatalf("after refused resume: %+v", v)
	}
}

// scripted is a decision provider that returns a fixed reading.
type scripted struct {
	ans   provider.Answer
	err   error
	calls int
	last  provider.Input
}

func (s *scripted) Name() string  { return provider.NameOpenRouter }
func (s *scripted) Model() string { return provider.OpenRouterModel }
func (s *scripted) Decide(_ context.Context, in provider.Input) (provider.Answer, error) {
	s.calls++
	s.last = in
	return s.ans, s.err
}

func answer(c decision.Choice, pf, pr float64, crit []provider.CriterionReading) provider.Answer {
	other := decision.ChoiceHold
	if c == decision.ChoiceHold {
		other = decision.ChoiceBuy
	}
	return provider.Answer{Provider: provider.NameOpenRouter, Model: provider.OpenRouterModel, Choice: c, Confidence: min(pf, pr),
		Reading: &provider.Reading{RequestHash: "0xabc", Forward: map[decision.Choice]float64{c: pf, other: 1 - pf},
			Reverse: map[decision.Choice]float64{c: pr, other: 1 - pr}, Criteria: crit, Rubric: provider.RubricScore}}
}

// Phase B asks the model in shadow; whatever it says, the action is Phase A's.
func TestWeathervanePhaseBShadow(t *testing.T) {
	p := DefaultWxParams()
	p.Phase, p.Rubric = PhaseB, provider.RubricScore
	base := decideWx(t, newWx(t, DefaultWxParams(), nil, &MemoryGuardLog{}, nil), wxTick())
	for _, m := range []*scripted{
		{ans: answer(decision.ChoiceBuy, 0.95, 0.93, agreeing(decision.ChoiceBuy, 3))},
		{ans: answer(decision.ChoiceHold, 0.95, 0.95, nil)},
		{err: provider.ErrRefusal},
	} {
		w := newWx(t, p, m, &MemoryGuardLog{}, nil)
		v := decideWx(t, w, wxTick())
		tr := w.LastTrace()
		if v != base || m.calls != 1 || tr.Model == nil || !tr.Model.Shadow || tr.Sizing.TierBps != TierSmallBps {
			t.Fatalf("shadow changed the action: %+v vs %+v (%+v)", v, base, tr.Model)
		}
		if m.last.Situation == nil || m.last.Strategy.Name != WxRulebook || len(m.last.Allowed) != 2 {
			t.Fatalf("model input %+v", m.last)
		}
	}
	// Nothing allowed: the model is not asked.
	m := &scripted{ans: answer(decision.ChoiceBuy, 0.9, 0.9, nil)}
	tick := wxTick()
	tick.News.Healthy = false
	decideWx(t, newWx(t, p, m, &MemoryGuardLog{}, nil), tick)
	if m.calls != 0 {
		t.Fatal("model asked with only hold allowed")
	}
}

type passGate struct{}

func (passGate) PhaseCEvidence() Evidence {
	return Evidence{StabilityPassed: true, AnchorsFrozen: true, OrderProbePassed: true, Confirmed: 30, Vetoed: 30, ConfirmedEdgeBps: 100}
}

func TestWeathervanePhaseC(t *testing.T) {
	p := DefaultWxParams()
	p.Phase, p.Rubric = PhaseC, provider.RubricScore
	if _, err := NewWeathervane(p, &scripted{}, &MemoryGuardLog{}, nil); err == nil {
		t.Fatal("phase C started without evidence")
	}
	if _, err := New(NameWeathervane, Deps{Weathervane: p, GuardLog: &MemoryGuardLog{},
		NewProvider: func(string) (provider.Provider, error) { return &scripted{}, nil }}); err == nil {
		t.Fatal("registry built phase C without evidence")
	}
	noScore := p
	noScore.Rubric = provider.RubricChecks
	if _, err := NewWeathervane(noScore, &scripted{}, &MemoryGuardLog{}, passGate{}); err == nil {
		t.Fatal("phase C without the score rubric")
	}
	confirm := &scripted{ans: answer(decision.ChoiceBuy, 0.9, 0.85, agreeing(decision.ChoiceBuy, 2))}
	w := newWx(t, p, confirm, &MemoryGuardLog{}, passGate{})
	v := decideWx(t, w, wxTick())
	if v.Choice != decision.ChoiceBuy || v.DecidedBy != "R12" || v.Confidence != 0.85 || w.LastTrace().Sizing.AmountIn.Int64() != 17_500_000 {
		t.Fatalf("confirmed: %+v %+v", v, w.LastTrace().Sizing)
	}
	veto := &scripted{ans: answer(decision.ChoiceHold, 0.9, 0.9, nil)}
	if v := decideWx(t, newWx(t, p, veto, &MemoryGuardLog{}, passGate{}), wxTick()); v.Hold != HoldModelSaysWait {
		t.Fatalf("veto: %+v", v)
	}
	down := &scripted{err: errors.New("transport")}
	if v := decideWx(t, newWx(t, p, down, &MemoryGuardLog{}, passGate{}), wxTick()); v.Hold != HoldModelUnavailable {
		t.Fatalf("down: %+v", v)
	}
	// G7: after 7 failed live asks of 20, even a confirming answer holds.
	flaky := &scripted{err: errors.New("transport")}
	w = newWx(t, p, flaky, &MemoryGuardLog{}, passGate{})
	for range 7 {
		decideWx(t, w, wxTick())
	}
	flaky.err, flaky.ans = nil, answer(decision.ChoiceBuy, 0.9, 0.9, agreeing(decision.ChoiceBuy, 3))
	if v := decideWx(t, w, wxTick()); v.Hold != HoldModelUnavailable || v.DecidedBy != "G7" {
		t.Fatalf("G7: %+v", v)
	}
	// No firm lean: the model is not asked in phase C.
	asked := &scripted{ans: answer(decision.ChoiceBuy, 0.99, 0.99, agreeing(decision.ChoiceBuy, 4))}
	tick := wxTick()
	tick.Market.MA7E8, tick.Market.MA30E8 = 50_000_00000000, 50_000_00000000
	tick.Market.RefE8, tick.Market.DayAgoE8 = 50_000_00000000, 50_000_00000000
	if v := decideWx(t, newWx(t, p, asked, &MemoryGuardLog{}, passGate{}), tick); v.Hold != HoldAlmanacNotFirm || asked.calls != 0 {
		t.Fatalf("no lean: %+v calls %d", v, asked.calls)
	}
}

// Vector 1 on the composed strategy: news never turns a hold into a trade or raises the size.
func TestWeathervaneNewsOnlyRemoves(t *testing.T) {
	facts := []news.Facts{{Healthy: true}, {Healthy: false}, {Healthy: true, SevereFlag: true}, {Healthy: true, MacroWindow: true},
		{Healthy: true, Storm: true}, {Healthy: true, Storm: true, StormUnknown: true}}
	for _, ma7 := range []int64{48_000_00000000, 50_000_00000000, 52_000_00000000} {
		for _, base := range []int64{0, 100_000, 300_000, 500_000} {
			mk := func(nf news.Facts) (Verdict, *WxSize) {
				tick := wxTick()
				tick.Market.MA7E8, tick.VaultBase, tick.News = ma7, big.NewInt(base), nf
				w := newWx(t, DefaultWxParams(), nil, &MemoryGuardLog{}, nil)
				v := decideWx(t, w, tick)
				return v, w.LastTrace().Sizing
			}
			v0, s0 := mk(news.Facts{Healthy: true})
			for _, nf := range facts[1:] {
				v, s := mk(nf)
				if v.Choice != decision.ChoiceHold && (v0.Choice == decision.ChoiceHold || v.Choice != v0.Choice) {
					t.Fatalf("news %+v turned %s into %s", nf, v0.Choice, v.Choice)
				}
				if s != nil && s0 != nil && s.AmountIn.Cmp(s0.AmountIn) > 0 {
					t.Fatalf("news %+v raised the size", nf)
				}
			}
		}
	}
}
