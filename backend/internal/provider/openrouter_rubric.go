package provider

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
)

// Rubric selects the questions asked next to the action.
//
//   - RubricChecks (the default) asks the four yes/no Checks.
//   - RubricScore asks a strategy's rubric criteria as ordered 1-5 score questions. Only strategies with a rubric
//     (weathervane-btc) use it; others keep the checks. It is behind a flag until Phase B shadow data exists. The
//     opt-in live test (TestOpenRouterLiveScore) passed on 2026-12-04, so the specification's fallback (each criterion
//     as a pair of yes/no questions) is not built.
type Rubric string

const (
	RubricChecks Rubric = "checks"
	RubricScore  Rubric = "score"
)

// Valid reports whether r is a known rubric mode. The empty value means RubricChecks.
func (r Rubric) Valid() bool { return r == "" || r == RubricChecks || r == RubricScore }

// Criterion is one rubric question: an instruction and five ordered levels, from the strongest case for reducing the
// asset (level 1) to the strongest case for adding it (level 5).
type Criterion struct {
	ID           string
	Instructions string
	Levels       [5]string
}

// Rubrics are the code-owned rubric criteria per strategy. The model never sees a rubric the owner wrote.
var Rubrics = map[string][]Criterion{
	"weathervane-btc": {
		{
			ID:           "C1",
			Instructions: "Compare the situation with the owner's notes. Do the notes describe this as a moment to add BTC, to reduce it, or neither?",
			Levels: [5]string{
				"The notes plainly describe this as a moment to reduce BTC.",
				"The notes lean toward reducing BTC here.",
				"The notes say nothing clear about this situation, or point both ways.",
				"The notes lean toward adding BTC here.",
				"The notes plainly describe this as a moment to add BTC.",
			},
		},
		{
			ID:           "C2",
			Instructions: "Read the trend, the move against the 7-day average, and the day's move. Does this look like a dip inside an uptrend, a breakdown, or neither?",
			Levels: [5]string{
				"This is plainly a breakdown.",
				"This looks more like a breakdown than a dip.",
				"Neither a breakdown nor a dip in an uptrend.",
				"This looks more like a dip in an uptrend.",
				"This is plainly a dip in an uptrend.",
			},
		},
		{
			ID:           "C3",
			Instructions: "Weigh the weather, the crowding, and the gap to the reference price. How acceptable is adding risk right now?",
			Levels: [5]string{
				"These conditions plainly call for less risk.",
				"These conditions lean toward less risk.",
				"These conditions are neutral.",
				"These conditions make adding a little risk acceptable.",
				"These conditions are plainly calm enough to add risk.",
			},
		},
		{
			ID:           "C4",
			Instructions: "Given the BTC share of the field and where it sits in its band, should the BTC position grow, stay, or shrink?",
			Levels: [5]string{
				"The position should plainly shrink.",
				"The position should probably shrink.",
				"The position should stay as it is.",
				"The position should probably grow.",
				"The position should plainly grow.",
			},
		},
	},
}

// scoreTolerance is how far a score answer's reported expected level may be from the one its probabilities imply.
const scoreTolerance = 0.02

// CriterionReading is one criterion's probability over levels 1..5 (index 0 is level 1), averaged over both asks.
type CriterionReading struct {
	ID     string     `json:"id"`
	Levels [5]float64 `json:"levels"`
}

// rubricFor returns the rubric to ask for a strategy, or nil to ask the checks.
func rubricFor(mode Rubric, strategy string) []Criterion {
	if mode != RubricScore {
		return nil
	}
	return Rubrics[strategy]
}

// rubricQuestions encodes the rubric as request questions.
func rubricQuestions(rubric []Criterion) orQuestions {
	var qs orQuestions
	for _, c := range rubric {
		qs = append(qs, orQuestion{Key: c.ID, Type: "score", Instructions: c.Instructions + notesClause, Levels: c.Levels[:]})
	}
	return qs
}

type orScoreAnswer struct {
	Type          string             `json:"type"`
	Score         *float64           `json:"score"`
	Probabilities map[string]float64 `json:"probabilities"`
	// Legend echoes the levels and Confidence is undocumented; both are decoded and ignored.
	Legend     map[string]json.RawMessage `json:"legend"`
	Confidence *float64                   `json:"confidence"`
}

// decodeScore validates one score answer: exactly five levels keyed "0".."4", each in [0, 1], summing to 1 within
// 2 bps, and a reported score within 0.02 of the expected level its probabilities imply.
func decodeScore(raw json.RawMessage) ([5]float64, error) {
	var out [5]float64
	var a orScoreAnswer
	if err := strictDecode(raw, &a); err != nil {
		return out, err
	}
	if a.Type != "score" || a.Score == nil || len(a.Probabilities) != 5 {
		return out, fmt.Errorf("invalid score answer")
	}
	sum, exp := 0.0, 0.0
	for i := range 5 {
		p, ok := a.Probabilities[strconv.Itoa(i)]
		if !ok || !unit(p) {
			return out, fmt.Errorf("score level %d missing or invalid", i)
		}
		out[i] = p
		sum += p
		exp += float64(i) * p
	}
	if math.Abs(sum-1) > probSumTolerance {
		return out, fmt.Errorf("score probabilities sum to %.6f", sum)
	}
	if s := *a.Score; math.IsNaN(s) || s < 0 || s > 4 || math.Abs(s-exp) > scoreTolerance {
		return out, fmt.Errorf("score does not match its probabilities")
	}
	return out, nil
}
