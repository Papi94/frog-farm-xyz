package strategy

import (
	"math"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
)

// Weathervane's pure pieces: the almanac scorecard, the weather signal, and the pre-trade guide rules, plus the
// Phase A evaluation. The safeguards are in wxguard.go, the post-model rules in wxpost.go, sizing in wxsize.go, the
// model's situation labels in wxbucket.go, and the registered strategy that composes them in wxstrategy.go.

// Point bands for the almanac. Each signal is an integer in basis points (bps) unless noted.

// TrendPoints is T1 for g = (MA7/MA30 - 1) in bps.
func TrendPoints(g int64) int {
	switch {
	case g <= -500:
		return -20
	case g <= -150:
		return -10
	case g < 150:
		return 0
	case g < 500:
		return 10
	default:
		return 15
	}
}

// StretchPoints is T2 for s = (REF/MA7 - 1) in bps.
func StretchPoints(s int64) int {
	switch {
	case s <= -600:
		return 30
	case s <= -200:
		return 15
	case s < 200:
		return 0
	case s < 600:
		return -15
	default:
		return -30
	}
}

// MixPoints is T3 for the BTC share of the field in bps, against a 40% target.
func MixPoints(shareBps int64) int {
	d := shareBps - 4000
	switch {
	case d <= -1500:
		return 25
	case d <= -500:
		return 10
	case d < 500:
		return 0
	case d < 1500:
		return -10
	default:
		return -25
	}
}

// DayMovePoints is T4 for the 24-hour reference return in bps.
func DayMovePoints(r24 int64) int {
	switch {
	case r24 <= -400:
		return 10
	case r24 <= -150:
		return 5
	case r24 < 150:
		return 0
	case r24 < 400:
		return -5
	default:
		return -10
	}
}

// CrowdingPoints is T5 for the 8-hour-equivalent funding rate in hundredths of a bp. An unknown rate scores the
// worst case for the side being tested: -20 when testing a buy lean, +10 when testing a sell lean.
func CrowdingPoints(f8E2 *int64, testingBuy bool) int {
	if f8E2 == nil {
		if testingBuy {
			return -20
		}
		return 10
	}
	switch f := *f8E2; {
	case f <= -100:
		return 10
	case f < 250:
		return 0
	case f < 500:
		return -10
	default:
		return -20
	}
}

// NewsLevel is the news bucket for the Farmhand's scope.
type NewsLevel string

const (
	NewsNone    NewsLevel = "none"
	NewsWatch   NewsLevel = "watch"
	NewsAlert   NewsLevel = "alert"
	NewsSevere  NewsLevel = "severe"
	NewsUnknown NewsLevel = "unknown"
)

// NewsPoints is T6: it only pulls a positive score toward zero (watch 10, alert 20) and never creates a sell lean.
func NewsPoints(level NewsLevel, sumT1toT5 int) int {
	penalty := 0
	switch level {
	case NewsWatch:
		penalty = 10
	case NewsAlert:
		penalty = 20
	}
	return -min(penalty, max(0, sumT1toT5))
}

// AlmanacInputs are the almanac's signals.
type AlmanacInputs struct {
	TrendBps   int64
	StretchBps int64
	ShareBps   int64
	DayMoveBps int64
	// FundingE2 is nil when the funding rate is unknown.
	FundingE2 *int64
	// News is used for T6 only when NewsPenalty is on (news Phase N-C); otherwise T6 is 0.
	News        NewsLevel
	NewsPenalty bool
}

// Card is one scored almanac test.
type Card struct {
	T1 int `json:"T1"`
	T2 int `json:"T2"`
	T3 int `json:"T3"`
	T4 int `json:"T4"`
	T5 int `json:"T5"`
	T6 int `json:"T6"`
	// Score is T1+..+T6; Market leaves out T3, the field mix, so a light field alone cannot make a firm lean.
	Score  int `json:"score"`
	Market int `json:"market"`
}

// Almanac is the scorecard for one tick. With an unknown funding rate the buy and sell tests differ in T5.
type Almanac struct {
	BuyTest  Card            `json:"buyTest"`
	SellTest Card            `json:"sellTest"`
	Lean     decision.Choice `json:"lean"`
}

func card(in AlmanacInputs, testingBuy bool) Card {
	c := Card{
		T1: TrendPoints(in.TrendBps), T2: StretchPoints(in.StretchBps), T3: MixPoints(in.ShareBps),
		T4: DayMovePoints(in.DayMoveBps), T5: CrowdingPoints(in.FundingE2, testingBuy),
	}
	if in.NewsPenalty {
		c.T6 = NewsPoints(in.News, c.T1+c.T2+c.T3+c.T4+c.T5)
	}
	c.Score = c.T1 + c.T2 + c.T3 + c.T4 + c.T5 + c.T6
	c.Market = c.T1 + c.T2 + c.T4 + c.T5 + c.T6
	return c
}

// Score computes the almanac. A buy lean is firm at score >= +40 with market score >= +10. A sell lean is firm at
// score <= -40 with market score <= -10 or a share above 60%. Anything else is no lean (hold): leans of 20-39 are
// shown but never trade.
func Score(in AlmanacInputs) Almanac {
	a := Almanac{BuyTest: card(in, true), SellTest: card(in, false), Lean: decision.ChoiceHold}
	switch {
	case a.BuyTest.Score >= 40 && a.BuyTest.Market >= 10:
		a.Lean = decision.ChoiceBuy
	case a.SellTest.Score <= -40 && (a.SellTest.Market <= -10 || in.ShareBps > 6000):
		a.Lean = decision.ChoiceSell
	}
	return a
}

// Weather is the X9 bucket.
type Weather string

const (
	WeatherCalm    Weather = "calm"
	WeatherNormal  Weather = "normal"
	WeatherStormy  Weather = "stormy"
	WeatherUnknown Weather = "unknown"
)

// WeatherOf buckets realised volatility rv against its 30-day median, with the DVOL index when known. Stormy when rv
// is above twice the median or DVOL is above 70. Calm only when rv is below 0.8 times the median and DVOL is known and
// below 50, so an unknown DVOL can never be calm (and never unlock the full size tier).
func WeatherOf(rv, median float64, dvol *float64) Weather {
	if math.IsNaN(rv) || math.IsNaN(median) || rv < 0 || median <= 0 {
		return WeatherUnknown
	}
	if rv > 2*median || (dvol != nil && *dvol > 70) {
		return WeatherStormy
	}
	if rv < 0.8*median && dvol != nil && *dvol < 50 {
		return WeatherCalm
	}
	return WeatherNormal
}

// WxFacts are the inputs of Weathervane's pre-trade guide rules.
type WxFacts struct {
	Now time.Time
	// Missing names essential inputs that are unknown; any makes R1 hold.
	Missing []string
	// Prices and data health. Zero times mean unknown.
	FeedKnown    bool
	RefAt        time.Time
	CandlesAt    time.Time
	TrendKnown   bool
	Weather      Weather
	StretchBps   int64
	ShareBps     int64
	FeedRefGap   int64 // |X1/REF - 1| in bps
	TypicalMove  int64 // X11 in bps
	CostBps      int64 // per side
	CostLimitBps int64 // 100 on Hedera
	// Book (chain).
	LastBuyAt, LastSellAt *time.Time
	// News, Phase N-A: health, an active severe flag, a macro quiet window, and a news storm.
	NewsHealthy bool
	SevereNews  bool
	MacroWindow bool
	NewsStorm   bool
}

// RuleResult is one rule's outcome, listed for the journal whether or not it fired.
type RuleResult struct {
	ID     string `json:"id"`
	Result string `json:"res"` // pass, hold, block-buy, block-sell
}

// Allowed is the outcome of the pre-trade rules.
type Allowed struct {
	Buy   bool         `json:"buy"`
	Sell  bool         `json:"sell"`
	Rules []RuleResult `json:"rules"`
	// BuyBlockedBy and SellBlockedBy name the first rule that removed each side. HoldBy names the rule that removed
	// the last action, and HoldReason its typed reason.
	BuyBlockedBy  string     `json:"buyBlockedBy,omitempty"`
	SellBlockedBy string     `json:"sellBlockedBy,omitempty"`
	HoldBy        string     `json:"holdBy,omitempty"`
	HoldReason    HoldReason `json:"holdReason,omitempty"`
}

// GuideRules applies the pre-trade rules in order and returns what is still allowed. Rules only remove actions.
// sellScore is the almanac's sell-test score, used by R4.
func GuideRules(f WxFacts, sellScore int) Allowed {
	a := Allowed{Buy: true, Sell: true}
	mark := func(id string, holdAll, noBuy, noSell bool) {
		noBuy, noSell = noBuy || holdAll, noSell || holdAll
		res := "pass"
		switch {
		case noBuy && noSell:
			res = "hold"
		case noBuy:
			res = "block-buy"
		case noSell:
			res = "block-sell"
		}
		a.Rules = append(a.Rules, RuleResult{ID: id, Result: res})
		if noBuy && a.Buy {
			a.Buy, a.BuyBlockedBy = false, id
		}
		if noSell && a.Sell {
			a.Sell, a.SellBlockedBy = false, id
		}
		if !a.Buy && !a.Sell && a.HoldBy == "" {
			a.HoldBy, a.HoldReason = id, ruleHoldReason(id)
		}
	}
	refAge, candleAge := age(f.Now, f.RefAt), age(f.Now, f.CandlesAt)
	r1 := len(f.Missing) > 0 || !f.FeedKnown || !f.TrendKnown || f.Weather == WeatherUnknown || f.Weather == "" ||
		refAge > 900 || candleAge > 7200
	mark("R1", r1, false, false)
	mark("R2", false, f.Weather == WeatherStormy, false)
	mark("R3", false, f.StretchBps > 400, false)
	mark("R4", false, false, !(f.ShareBps >= 3500 && (sellScore <= -20 || f.ShareBps > 6000)))
	mark("R5", false, f.ShareBps >= 6000, f.ShareBps <= 2000)
	within12h := func(t *time.Time) bool { return t != nil && !t.After(f.Now) && f.Now.Sub(*t) < 12*time.Hour }
	mark("R6", false, within12h(f.LastSellAt), within12h(f.LastBuyAt))
	mark("R7", f.FeedRefGap > 150, false, false)
	mark("R8", f.TypicalMove < 150, false, false)
	mark("R28", f.CostBps > f.CostLimitBps, false, false)
	mark("R18", f.SevereNews, false, false)
	mark("R20", f.MacroWindow, false, false)
	mark("R24", false, f.NewsStorm, false)
	mark("R25", !f.NewsHealthy, false, false)
	return a
}

// Shadow records what the model would have done. It never changes the action.
type Shadow struct {
	Asked bool `json:"asked"`
	// WouldTrade is true when the model would have confirmed the firm lean under R9-R11; Post has the detail,
	// including the tier R12 would have allowed.
	WouldTrade bool            `json:"wouldTrade"`
	Choice     decision.Choice `json:"choice,omitempty"`
	PBps       int64           `json:"pBps"`
	PRevBps    int64           `json:"pRevBps"`
	Post       *PostResult     `json:"post,omitempty"`
}

// WxOutcome is one Phase A tick.
type WxOutcome struct {
	Verdict Verdict
	Almanac Almanac
	Allowed Allowed
	// TierBps is the size tier as a share of the per-trade cap. Phase A only trades the small tier (40%).
	TierBps int64
	Shadow  Shadow
}

// TierSmallBps is the Phase A size tier.
const TierSmallBps = 4000

// EvaluatePhaseA runs the guide rules and the almanac gate. The model reading, when given, is recorded as a shadow and
// never affects the verdict or the tier.
func EvaluatePhaseA(f WxFacts, in AlmanacInputs, reading *ShadowReading) WxOutcome {
	alm := Score(in)
	allowed := GuideRules(f, alm.SellTest.Score)
	out := WxOutcome{Almanac: alm, Allowed: allowed}
	out.Verdict = phaseAVerdict(alm, allowed)
	if out.Verdict.Choice != decision.ChoiceHold {
		out.TierBps = TierSmallBps
	}
	if reading != nil && (allowed.Buy || allowed.Sell) {
		out.Shadow = Shadow{Asked: true}
		if !reading.Unavailable {
			out.Shadow.Choice = reading.Choice
			out.Shadow.PBps = int64(math.Round(reading.PFwd * 1e4))
			out.Shadow.PRevBps = int64(math.Round(reading.PRev * 1e4))
			if alm.Lean != decision.ChoiceHold {
				post := PostRules(alm.Lean, *reading, f.Weather)
				out.Shadow.Post, out.Shadow.WouldTrade = &post, post.Pass
			}
		}
	}
	return out
}

// phaseAVerdict trades a firm lean whose side is still allowed. When a rule removed the lean's side, that rule is the
// decisive reason; with no firm lean, the hold names the rule that removed everything, or the almanac.
func phaseAVerdict(alm Almanac, a Allowed) Verdict {
	switch alm.Lean {
	case decision.ChoiceBuy:
		if !a.Buy {
			return hold(ruleHoldReason(a.BuyBlockedBy), a.BuyBlockedBy)
		}
		return Verdict{Choice: decision.ChoiceBuy, Confidence: 1, DecidedBy: "S5b"}
	case decision.ChoiceSell:
		if !a.Sell {
			return hold(ruleHoldReason(a.SellBlockedBy), a.SellBlockedBy)
		}
		return Verdict{Choice: decision.ChoiceSell, Confidence: 1, DecidedBy: "S5b"}
	}
	if !a.Buy && !a.Sell {
		return hold(a.HoldReason, a.HoldBy)
	}
	return hold(HoldAlmanacNotFirm, "S5b")
}

// ruleHoldReason is the typed hold reason for a guide rule.
func ruleHoldReason(id string) HoldReason {
	switch id {
	case "R1":
		return HoldPriceStale
	case "R25":
		return HoldNewsUnknown
	case "G3":
		return HoldBuysPaused
	case "S2.buy-permit", "S2.sell-permit":
		return HoldPermitExpired
	case "S2.buy-budget", "S2.sell-budget":
		return HoldBudgetSpent
	default:
		return HoldRuleBlock
	}
}
