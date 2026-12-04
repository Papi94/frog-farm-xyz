package weathervane

import (
	"errors"
	"math"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// The decision model, STRATEGY.md section 5, as a buy veto only. Weathervane 2 never asks the model about a sell, so
// it can never delay a risk-off exit, and the model never sizes, starts, or flips a trade. With decisionModel on it
// starts in shadow: the reading is recorded and does not change the decision until the operator's evidence gate
// enables the veto. The model sees only typed facts, never headlines or free text.
//
// TODO(model): wire an OpenRouter asker for the pinned liquid/d1.3-ultra-20261130 model (internal/provider) that asks
// Q1 to Q3 as typed questions, plus the runner hook that records the shadow reading. Until then the spec refuses
// decisionModel on at startup.

// Facts is the model's whole input: typed numbers and code-defined labels only.
type Facts struct {
	Asset           string  `json:"asset"`
	ProposedAction  string  `json:"proposed_action"`
	ReasonCode      string  `json:"reason_code"`
	LastDailyClose  float64 `json:"last_daily_close"`
	MA              float64 `json:"ma50"`
	DistPct         float64 `json:"dist_ma50_pct"`
	BufferPct       float64 `json:"hysteresis_buffer_pct"`
	Regime          string  `json:"regime"`
	CurrentSharePct float64 `json:"current_share_pct"`
	TargetSharePct  float64 `json:"target_share_pct"`
	Weather         string  `json:"weather"`
	OracleVsSpotBps int64   `json:"oracle_vs_spot_bps"`
}

// Reading is the model's answer: Q1 the probability of an unresolved acute shock, Q2 the probabilities of the four
// alignment levels A to D, Q3 the probability of abnormal stress.
type Reading struct {
	Q1Yes float64    `json:"q1Yes"`
	Q2    [4]float64 `json:"q2"`
	Q3Yes float64    `json:"q3Yes"`
}

// Validate checks every probability is in [0, 1] and Q2 sums to 1 within 2 bps.
func (r Reading) Validate() error {
	ok := func(p float64) bool { return !math.IsNaN(p) && p >= 0 && p <= 1 }
	sum := 0.0
	for _, p := range r.Q2 {
		if !ok(p) {
			return errors.New("q2 probability out of range")
		}
		sum += p
	}
	if !ok(r.Q1Yes) || !ok(r.Q3Yes) || math.Abs(sum-1) > 0.0002 {
		return errors.New("invalid model reading")
	}
	return nil
}

// Verdict applies STRATEGY.md 5's thresholds to a proposed action. Sells always pass. For a buy, Q1 at or above 0.65
// vetoes with model-news-veto; Q2 confirms when P(A) + P(B) is at least 0.70, else vetoes with model-low-conviction
// as model-veto. Q3's half-size tier is not applied: the model may only veto. An invalid reading vetoes with
// model-fallback, the fail-safe.
func Verdict(action sdk.Action, r Reading, err error) (confirm bool, code sdk.Code) {
	if action != sdk.ActionBuy {
		return true, ""
	}
	if err != nil || r.Validate() != nil {
		return false, CodeModelFallback
	}
	if r.Q1Yes >= 0.65 {
		return false, CodeModelNewsVeto
	}
	if r.Q2[0]+r.Q2[1] < 0.70 {
		return false, CodeModelVeto
	}
	return true, ""
}
