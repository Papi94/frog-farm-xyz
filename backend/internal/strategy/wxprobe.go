package strategy

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sort"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// Phase C evidence harnesses. They run offline against recorded states and a decision provider without a reading
// cache; their results feed an EvidenceGate. None of them changes a live tick.

// OrderSample is the top option's probability in the forward and reverse option orders for one recorded state.
type OrderSample struct {
	PFwd, PRev float64
}

// OrderProbeResult says whether the option order reaches the model.
type OrderProbeResult struct {
	States      int     `json:"states"`
	MeanAbsDiff float64 `json:"meanAbsDiff"`
	ShareOver1  float64 `json:"shareOver1pp"`
	Pass        bool    `json:"pass"`
}

// Order probe criterion: at least 50 borderline states, a mean |p_fwd - p_rev| of at least 0.005, and at least 20%
// of states differing by 0.01 or more. Otherwise order is being normalised somewhere and Phase C is refused.
const (
	probeMinStates = 50
	probeMeanDiff  = 0.005
	probeBigDiff   = 0.01
	probeBigShare  = 0.20
)

// OrderProbe evaluates recorded samples.
func OrderProbe(samples []OrderSample) OrderProbeResult {
	r := OrderProbeResult{States: len(samples)}
	if len(samples) == 0 {
		return r
	}
	big := 0
	for _, s := range samples {
		d := math.Abs(s.PFwd - s.PRev)
		r.MeanAbsDiff += d
		if d >= probeBigDiff {
			big++
		}
	}
	r.MeanAbsDiff /= float64(len(samples))
	r.ShareOver1 = float64(big) / float64(len(samples))
	r.Pass = r.States >= probeMinStates && r.MeanAbsDiff >= probeMeanDiff && r.ShareOver1 >= probeBigShare
	return r
}

// ProbeState is one recorded, bucket-only state.
type ProbeState struct {
	ID        string             `json:"id"`
	Situation provider.Situation `json:"situation"`
	Allowed   []decision.Choice  `json:"allowed"`
	Notes     string             `json:"notes"`
}

// derived is what code reads from one answer: the action (with R9's bar) and each criterion's verdict.
type derived map[string]string

func deriveAnswer(a provider.Answer) (derived, error) {
	r := a.Reading
	if r == nil {
		return nil, errors.New("answer without a reading")
	}
	d := derived{}
	pass := r.HoldReason == "" && r.Forward[a.Choice] >= 0.8 && r.Reverse[a.Choice] >= 0.8
	d["action"] = fmt.Sprintf("%s/%v", a.Choice, pass)
	for _, c := range r.Criteria {
		d[c.ID] = DeriveCriterion(c.ID, c.Levels).Verdict
	}
	return d, nil
}

// StabilityResult has each question's flip rate: the share of asks whose derived value differs from that state's
// most common value.
type StabilityResult struct {
	States    int                `json:"states"`
	Asks      int                `json:"asks"`
	FlipRates map[string]float64 `json:"flipRates"`
	Errors    int                `json:"errors"`
	Pass      bool               `json:"pass"`
}

// MaxFlipRate is the stability bar: no question flips more than 10% of the time.
const MaxFlipRate = 0.10

// StabilityTest asks every state asks times (each ask covers both option orders) and measures flips. Any provider
// error counts against the pass. The provider must not cache readings (OpenRouterOptions.NoCache).
func StabilityTest(ctx context.Context, model provider.Provider, states []ProbeState, asks int) (StabilityResult, error) {
	res := StabilityResult{States: len(states), Asks: asks, FlipRates: map[string]float64{}}
	if len(states) == 0 || asks < 2 {
		return res, errors.New("stability test needs states and at least two asks each")
	}
	flips, totals := map[string]int{}, map[string]int{}
	for _, st := range states {
		counts := map[string]map[string]int{}
		var seen []derived
		for range asks {
			if err := ctx.Err(); err != nil {
				return res, err
			}
			sit := st.Situation
			a, err := model.Decide(ctx, provider.Input{
				Strategy: provider.Strategy{Name: WxRulebook, Version: WxVersion, Notes: st.Notes}, Situation: &sit, Allowed: st.Allowed,
			})
			if err != nil {
				res.Errors++
				continue
			}
			if a.Reading != nil && a.Reading.Cached {
				return res, errors.New("stability test needs a provider without a reading cache")
			}
			d, err := deriveAnswer(a)
			if err != nil {
				res.Errors++
				continue
			}
			seen = append(seen, d)
			for q, v := range d {
				if counts[q] == nil {
					counts[q] = map[string]int{}
				}
				counts[q][v]++
			}
		}
		for q, vs := range counts {
			mode := 0
			for _, n := range vs {
				mode = max(mode, n)
			}
			flips[q] += len(seen) - mode
			totals[q] += len(seen)
		}
	}
	res.Pass = res.Errors == 0
	for q, n := range totals {
		res.FlipRates[q] = float64(flips[q]) / float64(n)
		if res.FlipRates[q] > MaxFlipRate {
			res.Pass = false
		}
	}
	return res, nil
}

// AnchorReading is a frozen anchor state's recorded reading, in bps.
type AnchorReading struct {
	Choice   decision.Choice     `json:"choice"`
	PBps     int64               `json:"pBps"`
	PRevBps  int64               `json:"pRevBps"`
	Criteria map[string][5]int64 `json:"criteria"`
}

// AnchorFromAnswer records an answer as an anchor reading.
func AnchorFromAnswer(a provider.Answer) AnchorReading {
	r := AnchorReading{Choice: a.Choice, Criteria: map[string][5]int64{}}
	if a.Reading != nil {
		r.PBps = int64(math.Round(a.Reading.Forward[a.Choice] * 1e4))
		r.PRevBps = int64(math.Round(a.Reading.Reverse[a.Choice] * 1e4))
		for _, c := range a.Reading.Criteria {
			r.Criteria[c.ID] = DeriveCriterion(c.ID, c.Levels).LevelBps
		}
	}
	return r
}

// AnchorDrift compares today's anchor readings with the frozen ones and returns the ids that changed in any way, or
// went missing; any drift is an owner alert.
func AnchorDrift(frozen, now map[string]AnchorReading) []string {
	var out []string
	for id, f := range frozen {
		n, ok := now[id]
		if !ok || n.Choice != f.Choice || n.PBps != f.PBps || n.PRevBps != f.PRevBps || len(n.Criteria) != len(f.Criteria) {
			out = append(out, id)
			continue
		}
		for c, lv := range f.Criteria {
			if n.Criteria[c] != lv {
				out = append(out, id)
				break
			}
		}
	}
	sort.Strings(out)
	return out
}
