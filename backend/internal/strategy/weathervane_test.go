package strategy

import (
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
)

func i64(v int64) *int64     { return &v }
func f64(v float64) *float64 { return &v }

func TestPointBands(t *testing.T) {
	type band struct {
		in   int64
		want int
	}
	tables := map[string]struct {
		f     func(int64) int
		cases []band
	}{
		"T1 trend": {TrendPoints, []band{{-501, -20}, {-500, -20}, {-499, -10}, {-150, -10}, {-149, 0}, {149, 0}, {150, 10}, {499, 10}, {500, 15}}},
		"T2 stretch": {StretchPoints, []band{{-601, 30}, {-600, 30}, {-599, 15}, {-200, 15}, {-199, 0}, {199, 0}, {200, -15},
			{599, -15}, {600, -30}}},
		"T3 mix": {MixPoints, []band{{2500, 25}, {2501, 10}, {3500, 10}, {3501, 0}, {4499, 0}, {4500, -10}, {5499, -10}, {5500, -25}}},
		"T4 day move": {DayMovePoints, []band{{-400, 10}, {-399, 5}, {-150, 5}, {-149, 0}, {149, 0}, {150, -5}, {399, -5},
			{400, -10}}},
		"T5 crowding": {func(f int64) int { return CrowdingPoints(&f, true) }, []band{{-100, 10}, {-99, 0}, {249, 0}, {250, -10},
			{499, -10}, {500, -20}}},
	}
	for name, tb := range tables {
		for _, c := range tb.cases {
			if got := tb.f(c.in); got != c.want {
				t.Errorf("%s(%d) = %d, want %d", name, c.in, got, c.want)
			}
		}
	}
	if CrowdingPoints(nil, true) != -20 || CrowdingPoints(nil, false) != 10 {
		t.Error("unknown crowding must score the worst case for the tested side")
	}
}

func TestNewsPointsOnlyPullTowardZero(t *testing.T) {
	cases := []struct {
		level NewsLevel
		sum   int
		want  int
	}{
		{NewsNone, 50, 0}, {NewsWatch, 50, -10}, {NewsAlert, 50, -20}, {NewsAlert, 12, -12}, {NewsAlert, -30, 0},
		{NewsWatch, 0, 0}, {NewsSevere, 50, 0}, {NewsUnknown, 50, 0},
	}
	for _, c := range cases {
		if got := NewsPoints(c.level, c.sum); got != c.want {
			t.Errorf("NewsPoints(%s, %d) = %d, want %d", c.level, c.sum, got, c.want)
		}
	}
}

func TestScoreLeans(t *testing.T) {
	zero := i64(0)
	cases := []struct {
		name string
		in   AlmanacInputs
		lean decision.Choice
		buy  int
	}{
		// rising +10, below avg +15, light field +25, drop +5, neutral 0 = 55, market 30.
		{"firm buy", AlmanacInputs{TrendBps: 200, StretchBps: -300, ShareBps: 2000, DayMoveBps: -200, FundingE2: zero}, decision.ChoiceBuy, 55},
		// light field and a small drop only: 30 is a lean, not firm.
		{"lean only", AlmanacInputs{ShareBps: 2000, DayMoveBps: -200, FundingE2: zero}, decision.ChoiceHold, 30},
		{"exactly 40", AlmanacInputs{StretchBps: -300, ShareBps: 2000, FundingE2: zero}, decision.ChoiceBuy, 40},
		// falling fast -20, well above avg -30, heavy -25, big rise -10, crowded long -20.
		{"firm sell", AlmanacInputs{TrendBps: -600, StretchBps: 700, ShareBps: 6000, DayMoveBps: 500, FundingE2: i64(600)}, decision.ChoiceSell, -105},
		{"unknown funding blocks a marginal buy", AlmanacInputs{StretchBps: -300, ShareBps: 2000}, decision.ChoiceHold, 20},
	}
	for _, c := range cases {
		a := Score(c.in)
		if a.Lean != c.lean || a.BuyTest.Score != c.buy {
			t.Errorf("%s: lean %s score %d, want %s %d (%+v)", c.name, a.Lean, a.BuyTest.Score, c.lean, c.buy, a.BuyTest)
		}
		if a.BuyTest.Market != a.BuyTest.Score-a.BuyTest.T3 {
			t.Errorf("%s: market score must leave out T3", c.name)
		}
	}
}

func TestWeatherOf(t *testing.T) {
	cases := []struct {
		rv, med float64
		dvol    *float64
		want    Weather
	}{
		{0.5, 1, f64(40), WeatherCalm},
		{0.5, 1, nil, WeatherNormal},
		{0.5, 1, f64(50), WeatherNormal},
		{0.8, 1, f64(40), WeatherNormal},
		{2.1, 1, nil, WeatherStormy},
		{1, 1, f64(71), WeatherStormy},
		{1, 1, f64(70), WeatherNormal},
		{1, 0, nil, WeatherUnknown},
	}
	for _, c := range cases {
		if got := WeatherOf(c.rv, c.med, c.dvol); got != c.want {
			t.Errorf("WeatherOf(%v, %v, %v) = %s, want %s", c.rv, c.med, c.dvol, got, c.want)
		}
	}
}

// okFacts passes every guide rule.
func okFacts() WxFacts {
	return WxFacts{
		Now: t0, FeedKnown: true, RefAt: t0.Add(-time.Minute), CandlesAt: t0.Add(-time.Hour), TrendKnown: true,
		Weather: WeatherNormal, StretchBps: -300, ShareBps: 4000, FeedRefGap: 20, TypicalMove: 240,
		CostBps: 50, CostLimitBps: 100, NewsHealthy: true,
	}
}

func TestGuideRules(t *testing.T) {
	cases := []struct {
		name      string
		mutate    func(f *WxFacts)
		sellScore int
		buy, sell bool
		by        string
		reason    HoldReason
	}{
		{"all pass, trim allowed by score", func(f *WxFacts) {}, -20, true, true, "", ""},
		{"R4 no trim without a sell score", func(f *WxFacts) {}, -19, true, false, "", ""},
		{"R4 trims when heavy", func(f *WxFacts) { f.ShareBps = 6001 }, 0, false, true, "", ""},
		{"R1 trend unknown", func(f *WxFacts) { f.TrendKnown = false }, -40, false, false, "R1", HoldPriceStale},
		{"R1 reference stale", func(f *WxFacts) { f.RefAt = t0.Add(-901 * time.Second) }, -40, false, false, "R1", HoldPriceStale},
		{"R1 candles stale", func(f *WxFacts) { f.CandlesAt = t0.Add(-7201 * time.Second) }, -40, false, false, "R1", HoldPriceStale},
		{"R1 weather unknown", func(f *WxFacts) { f.Weather = WeatherUnknown }, -40, false, false, "R1", HoldPriceStale},
		{"R2 stormy", func(f *WxFacts) { f.Weather = WeatherStormy }, -40, false, true, "", ""},
		{"R3 chasing", func(f *WxFacts) { f.StretchBps = 401 }, -40, false, true, "", ""},
		{"R5 heavy", func(f *WxFacts) { f.ShareBps = 6000 }, -40, false, true, "", ""},
		{"R5 light", func(f *WxFacts) { f.ShareBps = 2000 }, -40, true, false, "", ""},
		{"R6 sold recently", func(f *WxFacts) { f.LastSellAt = ptime(t0.Add(-11 * time.Hour)) }, -40, false, true, "", ""},
		{"R6 bought recently", func(f *WxFacts) { f.LastBuyAt = ptime(t0.Add(-11 * time.Hour)) }, -40, true, false, "", ""},
		{"R6 after 12h", func(f *WxFacts) { f.LastBuyAt = ptime(t0.Add(-12 * time.Hour)) }, -40, true, true, "", ""},
		{"R7 out of line", func(f *WxFacts) { f.FeedRefGap = 151 }, -40, false, false, "R7", HoldRuleBlock},
		{"R8 too quiet", func(f *WxFacts) { f.TypicalMove = 149 }, -40, false, false, "R8", HoldRuleBlock},
		{"R28 cost", func(f *WxFacts) { f.CostBps = 101 }, -40, false, false, "R28", HoldRuleBlock},
		{"R18 severe news", func(f *WxFacts) { f.SevereNews = true }, -40, false, false, "R18", HoldRuleBlock},
		{"R20 macro window", func(f *WxFacts) { f.MacroWindow = true }, -40, false, false, "R20", HoldRuleBlock},
		{"R24 news storm", func(f *WxFacts) { f.NewsStorm = true }, -40, false, true, "", ""},
		{"R25 news down", func(f *WxFacts) { f.NewsHealthy = false }, -40, false, false, "R25", HoldNewsUnknown},
		{"buy and sell removed by different rules", func(f *WxFacts) {
			f.Weather = WeatherStormy
			f.LastBuyAt = ptime(t0.Add(-time.Hour))
		}, -40, false, false, "R6", HoldRuleBlock},
	}
	for _, c := range cases {
		f := okFacts()
		c.mutate(&f)
		a := GuideRules(f, c.sellScore)
		if a.Buy != c.buy || a.Sell != c.sell || a.HoldBy != c.by || a.HoldReason != c.reason {
			t.Errorf("%s: buy %v sell %v holdBy %q reason %q", c.name, a.Buy, a.Sell, a.HoldBy, a.HoldReason)
		}
		if len(a.Rules) != 13 {
			t.Errorf("%s: %d rules listed, want all 13", c.name, len(a.Rules))
		}
	}
}

var firmBuy = AlmanacInputs{TrendBps: 200, StretchBps: -300, ShareBps: 2000, DayMoveBps: -200, FundingE2: i64(0)}

func TestPhaseA(t *testing.T) {
	f := okFacts()
	f.ShareBps = 2000
	out := EvaluatePhaseA(f, firmBuy, nil)
	if out.Verdict.Choice != decision.ChoiceBuy || out.TierBps != TierSmallBps || out.Verdict.DecidedBy != "S5b" || out.Shadow.Asked {
		t.Fatalf("firm buy: %+v", out)
	}
	weak := firmBuy
	weak.TrendBps, weak.StretchBps = 0, 0
	if out := EvaluatePhaseA(f, weak, nil); out.Verdict.Hold != HoldAlmanacNotFirm || out.TierBps != 0 {
		t.Fatalf("no firm lean: %+v", out.Verdict)
	}
	stormy := f
	stormy.Weather = WeatherStormy
	if out := EvaluatePhaseA(stormy, firmBuy, nil); out.Verdict.Hold != HoldRuleBlock || out.Verdict.DecidedBy != "R2" {
		t.Fatalf("buy lean blocked by R2: %+v", out.Verdict)
	}
	down := f
	down.NewsHealthy = false
	if out := EvaluatePhaseA(down, firmBuy, &ShadowReading{Choice: decision.ChoiceBuy, PFwd: 0.9, PRev: 0.9, OrdersAgree: true}); out.Verdict.Hold != HoldNewsUnknown || out.Shadow.Asked {
		t.Fatalf("news down: %+v (the model is not asked when nothing is allowed)", out)
	}
}

// TestShadowNeverChangesTheAction: whatever the model reads, the verdict and tier are the almanac's.
func TestShadowNeverChangesTheAction(t *testing.T) {
	f := okFacts()
	f.ShareBps = 2000
	base := EvaluatePhaseA(f, firmBuy, nil)
	readings := []*ShadowReading{
		{Choice: decision.ChoiceBuy, PFwd: 0.95, PRev: 0.93, OrdersAgree: true, Criteria: agreeing(decision.ChoiceBuy, 3)},
		{Choice: decision.ChoiceSell, PFwd: 0.99, PRev: 0.99, OrdersAgree: true},
		{Choice: decision.ChoiceHold, PFwd: 0.9, PRev: 0.9, OrdersAgree: true},
		{Choice: decision.ChoiceBuy, PFwd: 0.85, PRev: 0.79, OrdersAgree: true},
		{Choice: decision.ChoiceBuy, PFwd: 0.9, PRev: 0.9, OrdersAgree: false},
		{Unavailable: true},
	}
	wantWould := []bool{true, false, false, false, false, false}
	for i, r := range readings {
		out := EvaluatePhaseA(f, firmBuy, r)
		if out.Verdict != base.Verdict || out.TierBps != base.TierBps {
			t.Errorf("reading %d changed the action: %+v vs %+v", i, out.Verdict, base.Verdict)
		}
		if !out.Shadow.Asked || out.Shadow.WouldTrade != wantWould[i] {
			t.Errorf("reading %d: shadow %+v, want wouldTrade %v", i, out.Shadow, wantWould[i])
		}
	}
}

// grid enumerates almanac inputs across every band of every signal.
func grid(fn func(AlmanacInputs)) {
	vals := []int64{-700, -400, -160, 0, 160, 400, 700}
	shares := []int64{1500, 3000, 4000, 5000, 6500}
	funding := []*int64{nil, i64(-200), i64(0), i64(300), i64(600)}
	for _, g := range vals {
		for _, s := range vals {
			for _, sh := range shares {
				for _, r := range vals {
					for _, fu := range funding {
						fn(AlmanacInputs{TrendBps: g, StretchBps: s, ShareBps: sh, DayMoveBps: r, FundingE2: fu})
					}
				}
			}
		}
	}
}

// Vector 1: news none / watch / alert / severe / unknown never turns a hold into a trade, never flips the side, and
// never raises the tier.
func TestVectorNewsOnlyRemoves(t *testing.T) {
	grid(func(in AlmanacInputs) {
		f := okFacts()
		f.ShareBps, f.StretchBps = in.ShareBps, in.StretchBps
		none := EvaluatePhaseA(f, in, nil)
		for _, level := range []NewsLevel{NewsWatch, NewsAlert, NewsSevere, NewsUnknown} {
			fn, inN := f, in
			inN.News, inN.NewsPenalty = level, true
			fn.SevereNews = level == NewsSevere
			fn.NewsHealthy = level != NewsUnknown
			out := EvaluatePhaseA(fn, inN, nil)
			if out.Verdict.Choice != decision.ChoiceHold &&
				(none.Verdict.Choice == decision.ChoiceHold || out.Verdict.Choice != none.Verdict.Choice) {
				t.Fatalf("news %s turned %s into %s for %+v", level, none.Verdict.Choice, out.Verdict.Choice, in)
			}
			if out.TierBps > none.TierBps {
				t.Fatalf("news %s raised the tier for %+v", level, in)
			}
		}
	})
}

// Vector 2: an unknown funding rate never creates a lean that the worst case (-20 for buys, +10 for sells) would not.
func TestVectorUnknownCrowdingFailsClosed(t *testing.T) {
	grid(func(in AlmanacInputs) {
		if in.FundingE2 != nil {
			return
		}
		lean := Score(in).Lean
		worstBuy, worstSell := in, in
		worstBuy.FundingE2, worstSell.FundingE2 = i64(600), i64(-200)
		if lean == decision.ChoiceBuy && Score(worstBuy).Lean != decision.ChoiceBuy {
			t.Fatalf("unknown funding created a buy lean for %+v", in)
		}
		if lean == decision.ChoiceSell && Score(worstSell).Lean != decision.ChoiceSell {
			t.Fatalf("unknown funding created a sell lean for %+v", in)
		}
	})
}

// Vector 3: an unknown DVOL never gives calm weather, so it can never unlock the full tier; Phase A never exceeds
// the small tier.
func TestVectorUnknownDVOLNeverCalm(t *testing.T) {
	for rv := 0.0; rv <= 3; rv += 0.05 {
		if WeatherOf(rv, 1, nil) == WeatherCalm {
			t.Fatalf("calm without DVOL at rv %v", rv)
		}
	}
	grid(func(in AlmanacInputs) {
		f := okFacts()
		f.Weather = WeatherCalm
		if out := EvaluatePhaseA(f, in, nil); out.TierBps > TierSmallBps {
			t.Fatalf("Phase A tier %d", out.TierBps)
		}
	})
}
