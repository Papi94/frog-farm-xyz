package strategy

import (
	"math"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// Phase is Weathervane's rollout phase. Each phase is part of the rulebook (paramsHash).
type Phase string

const (
	// PhaseA trades firm almanac leans at the small tier and never asks the model.
	PhaseA Phase = "A"
	// PhaseB asks the model in shadow on every tick where something besides hold is allowed, and records what it
	// would have done; the action is Phase A's.
	PhaseB Phase = "B"
	// PhaseC asks the model only for a firm lean and trades only when it confirms (R9-R11), with the tier from R12.
	// It is entered only through the evidence gate.
	PhaseC Phase = "C"
)

// Valid reports whether p is a known phase.
func (p Phase) Valid() bool { return p == PhaseA || p == PhaseB || p == PhaseC }

// Criterion verdicts and strengths, derived by code from a criterion's level probabilities.
const (
	LeanBuy  = "lean-buy"
	LeanSell = "lean-sell"
	Neutral  = "neutral"

	StrengthWeak     = "weak"
	StrengthModerate = "moderate"
	StrengthStrong   = "strong"
)

// CriterionVerdict is one rubric criterion read by code. LevelBps are the probabilities of levels 1..5 in bps;
// ExpectedBps is the expected level times 1e4.
type CriterionVerdict struct {
	ID          string   `json:"id"`
	LevelBps    [5]int64 `json:"lv"`
	ExpectedBps int64    `json:"expectedBps"`
	Verdict     string   `json:"verdict"`
	Strength    string   `json:"strength"`
}

// DeriveCriterion reads a criterion: lean-buy when the expected level is at least 3.50 and levels 4 and 5 hold at
// least 55%, lean-sell for the mirror (at most 2.50, levels 1 and 2 at least 55%), else neutral. Strength is the
// distance of the expected level from 3: under 0.50 weak, under 1.25 moderate, else strong.
func DeriveCriterion(id string, levels [5]float64) CriterionVerdict {
	c := CriterionVerdict{ID: id}
	for i, p := range levels {
		c.LevelBps[i] = int64(math.Round(p * 1e4))
		c.ExpectedBps += int64(i+1) * c.LevelBps[i]
	}
	switch {
	case c.ExpectedBps >= 35_000 && c.LevelBps[3]+c.LevelBps[4] >= 5_500:
		c.Verdict = LeanBuy
	case c.ExpectedBps <= 25_000 && c.LevelBps[0]+c.LevelBps[1] >= 5_500:
		c.Verdict = LeanSell
	default:
		c.Verdict = Neutral
	}
	d := c.ExpectedBps - 30_000
	if d < 0 {
		d = -d
	}
	switch {
	case d < 5_000:
		c.Strength = StrengthWeak
	case d < 12_500:
		c.Strength = StrengthModerate
	default:
		c.Strength = StrengthStrong
	}
	return c
}

// ShadowReading is the decision model's reading: the choice both orders agreed on, the probability of that choice in
// each order, and the rubric criteria when they were asked.
type ShadowReading struct {
	Choice      decision.Choice
	PFwd, PRev  float64
	OrdersAgree bool
	Unavailable bool
	// Invalid marks an answer that failed strict decoding (invalid-model-answer).
	Invalid  bool
	Criteria []provider.CriterionReading
}

// ReadingFromAnswer turns a provider answer (or its error) into a reading. The probabilities come from each order's
// distribution, never the provider's confidence field.
func ReadingFromAnswer(a provider.Answer, err error) ShadowReading {
	if err != nil {
		return ShadowReading{Unavailable: true, Invalid: provider.HoldCode(err) == provider.HoldInvalidModelAnswer}
	}
	r := a.Reading
	if r == nil {
		return ShadowReading{Unavailable: true, Invalid: true}
	}
	sr := ShadowReading{Choice: a.Choice, OrdersAgree: r.HoldReason != provider.HoldModelOrdersDisagree, Criteria: r.Criteria}
	if r.HoldReason == provider.HoldModelOrdersDisagree {
		// Report the forward top choice's probabilities so the journal can show the disagreement.
		best, top := decision.ChoiceHold, -1.0
		for c, p := range r.Forward {
			if p > top {
				best, top = c, p
			}
		}
		sr.Choice = best
	}
	sr.PFwd, sr.PRev = r.Forward[sr.Choice], r.Reverse[sr.Choice]
	return sr
}

// PostResult is the outcome of R9-R12 for a firm lean.
type PostResult struct {
	Rules    []RuleResult       `json:"rules"`
	Pass     bool               `json:"pass"`
	Hold     HoldReason         `json:"hold,omitempty"`
	By       string             `json:"by,omitempty"`
	TierBps  int64              `json:"tierBps"`
	PBps     int64              `json:"pBps"`
	PRevBps  int64              `json:"pRevBps"`
	Criteria []CriterionVerdict `json:"criteria,omitempty"`
	// Agreeing is the number of criteria leaning the chosen way at moderate or stronger.
	Agreeing int `json:"agreeing"`
}

// Post-rule bars, in bps of probability.
const (
	barBps     = 8000
	fullBarBps = 9200
)

// PostRules applies R9-R12 to the model's reading of a firm lean, in order; the first failure holds:
//   - R9: the same choice in both option orders, at 0.80 or more in both; a confirmed hold is model-says-wait;
//   - R10: at least two criteria lean the chosen way at moderate or stronger, and none strongly against;
//   - R11: the choice equals the firm lean;
//   - R12: medium tier, or full with 0.92 in both orders, at least three agreeing criteria, and calm weather.
//
// Without rubric criteria, R10 fails closed (checks-disagree). The caller decides whether the result acts (Phase C)
// or is only recorded (Phase B).
func PostRules(lean decision.Choice, r ShadowReading, weather Weather) PostResult {
	out := PostResult{}
	add := func(id, res string) { out.Rules = append(out.Rules, RuleResult{ID: id, Result: res}) }
	fail := func(id string, reason HoldReason) PostResult {
		add(id, "hold")
		out.Hold, out.By = reason, id
		return out
	}
	if r.Unavailable {
		reason := HoldModelUnavailable
		if r.Invalid {
			reason = HoldInvalidModelAnswer
		}
		out.Hold, out.By = reason, stageModel
		return out
	}
	out.PBps, out.PRevBps = int64(math.Round(r.PFwd*1e4)), int64(math.Round(r.PRev*1e4))
	for _, c := range r.Criteria {
		out.Criteria = append(out.Criteria, DeriveCriterion(c.ID, c.Levels))
	}
	// R9.
	if !r.OrdersAgree {
		return fail("R9", HoldModelOrdersDisagree)
	}
	if out.PBps < barBps || out.PRevBps < barBps {
		return fail("R9", HoldModelBelowBar)
	}
	if r.Choice == decision.ChoiceHold {
		return fail("R9", HoldModelSaysWait)
	}
	add("R9", "pass")
	// R10.
	want, against := LeanBuy, LeanSell
	if r.Choice == decision.ChoiceSell {
		want, against = LeanSell, LeanBuy
	}
	strongAgainst := false
	for _, c := range out.Criteria {
		if c.Verdict == want && c.Strength != StrengthWeak {
			out.Agreeing++
		}
		if c.Verdict == against && c.Strength == StrengthStrong {
			strongAgainst = true
		}
	}
	if len(out.Criteria) == 0 || out.Agreeing < 2 || strongAgainst {
		return fail("R10", HoldChecksDisagree)
	}
	add("R10", "pass")
	// R11.
	if r.Choice != lean {
		return fail("R11", HoldAlmanacDisagrees)
	}
	add("R11", "pass")
	// R12.
	out.TierBps = TierMediumBps
	if out.PBps >= fullBarBps && out.PRevBps >= fullBarBps && out.Agreeing >= 3 && weather == WeatherCalm {
		out.TierBps = TierFullBps
	}
	add("R12", "tier-cap")
	out.Pass = true
	return out
}
