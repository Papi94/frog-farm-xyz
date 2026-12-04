package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

// The score fixtures follow the documented answer shape (type, score, probabilities keyed "0".."4", legend,
// confidence), with level probabilities close to the 2026-12-04 live run. They were written for tests.

var buyOnly = []decision.Choice{decision.ChoiceHold, decision.ChoiceBuy}

func scoreServer(t *testing.T) *orServer {
	return &orServer{fwd: fixture(t, "score_fwd.json"), rev: fixture(t, "score_rev.json")}
}

func newScoreOR(t *testing.T, s *orServer) *OpenRouter {
	t.Helper()
	o, _ := newOR(t, s)
	o.rubric = RubricScore
	return o
}

func scoreInput() Input {
	in := wxInput
	in.Allowed = buyOnly
	return in
}

func TestOpenRouterScoreRubric(t *testing.T) {
	s := scoreServer(t)
	o := newScoreOR(t, s)
	a, err := o.Decide(context.Background(), scoreInput())
	if err != nil {
		t.Fatal(err)
	}
	r := a.Reading
	if a.Choice != decision.ChoiceBuy || r.Rubric != RubricScore || len(r.Criteria) != 4 || len(r.Checks) != 0 {
		t.Fatalf("answer %+v reading %+v", a, r)
	}
	for i, c := range r.Criteria {
		if c.ID != Rubrics["weathervane-btc"][i].ID {
			t.Errorf("criterion %d is %s", i, c.ID)
		}
		sum := 0.0
		for _, p := range c.Levels {
			sum += p
		}
		if math.Abs(sum-1) > 2e-4 {
			t.Errorf("%s levels sum to %v", c.ID, sum)
		}
	}
	// Each request asks the action and exactly the four score questions, with the levels as an ordered list.
	for _, b := range s.bodies {
		var req struct {
			Questions map[string]struct {
				Type     string          `json:"type"`
				Criteria json.RawMessage `json:"criteria"`
			} `json:"questions"`
		}
		if err := json.Unmarshal(b, &req); err != nil {
			t.Fatal(err)
		}
		if len(req.Questions) != 5 || req.Questions["action"].Type != "choice" {
			t.Fatalf("questions %v", req.Questions)
		}
		for _, c := range Rubrics["weathervane-btc"] {
			q := req.Questions[c.ID]
			var levels []string
			if q.Type != "score" || json.Unmarshal(q.Criteria, &levels) != nil || len(levels) != 5 || levels[0] != c.Levels[0] || levels[4] != c.Levels[4] {
				t.Fatalf("%s: %s %s", c.ID, q.Type, q.Criteria)
			}
		}
	}
}

// The checks rubric stays the default, and strategies without a rubric keep the checks in score mode.
func TestOpenRouterRubricDefaults(t *testing.T) {
	if _, err := NewOpenRouter(OpenRouterOptions{APIKey: redact.NewSecret(orKey), Rubric: "noul-pairs"}); err == nil {
		t.Fatal("unknown rubric accepted")
	}
	o, err := NewOpenRouter(OpenRouterOptions{APIKey: redact.NewSecret(orKey)})
	if err != nil || o.rubric != RubricChecks {
		t.Fatalf("default rubric %q (%v)", o.rubric, err)
	}
	if rubricFor(RubricScore, "stock-trader") != nil || rubricFor(RubricChecks, "weathervane-btc") != nil {
		t.Fatal("rubric selection")
	}
}

func TestOpenRouterScoreGoldenRequest(t *testing.T) {
	st, err := buildState(wxInput)
	if err != nil {
		t.Fatal(err)
	}
	got, err := buildRequestQ(st, buyOnly, questionSet{mode: RubricScore, rubric: Rubrics["weathervane-btc"]})
	if err != nil {
		t.Fatal(err)
	}
	const name = "request_score_fwd.golden.json"
	path := filepath.Join("testdata", "openrouter", name)
	if *update {
		if err := os.WriteFile(path, append(got, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if want := fixture(t, name); !bytes.Equal(got, want) {
		t.Errorf("score request bytes changed\n got %s\nwant %s", got, want)
	}
}

func TestOpenRouterScoreRejectsBadAnswers(t *testing.T) {
	c1 := func(m map[string]any) map[string]any { return m["answers"].(map[string]any)["C1"].(map[string]any) }
	cases := map[string]func(m map[string]any){
		"sum off":            func(m map[string]any) { c1(m)["probabilities"].(map[string]any)["4"] = 0.95 },
		"score mismatch":     func(m map[string]any) { c1(m)["score"] = 3.5 },
		"score out of range": func(m map[string]any) { c1(m)["score"] = 4.5 },
		"missing level":      func(m map[string]any) { delete(c1(m)["probabilities"].(map[string]any), "2") },
		"extra level":        func(m map[string]any) { c1(m)["probabilities"].(map[string]any)["5"] = 0.0 },
		"level out of range": func(m map[string]any) { c1(m)["probabilities"].(map[string]any)["0"] = -0.0002 },
		"no score":           func(m map[string]any) { delete(c1(m), "score") },
		"unknown field":      func(m map[string]any) { c1(m)["reasoning"] = "x" },
		"wrong type":         func(m map[string]any) { c1(m)["type"] = "noul" },
		"missing criterion":  func(m map[string]any) { delete(m["answers"].(map[string]any), "C3") },
		"refusal":            func(m map[string]any) { m["answers"].(map[string]any)["C2"] = map[string]any{"type": "refusal"} },
	}
	for name, f := range cases {
		s := scoreServer(t)
		s.fwd = edit(t, s.fwd, f)
		o := newScoreOR(t, s)
		_, err := o.Decide(context.Background(), scoreInput())
		if err == nil || HoldCode(err) != HoldInvalidModelAnswer {
			t.Errorf("%s: err = %v", name, err)
		}
		if name == "refusal" && !errors.Is(err, ErrRefusal) {
			t.Errorf("refusal: %v", err)
		}
	}
}

// A score answer to a checks request (or the reverse) is a different question set and is rejected.
func TestOpenRouterRubricMismatchRejected(t *testing.T) {
	o, _ := newOR(t, scoreServer(t))
	if _, err := o.Decide(context.Background(), scoreInput()); HoldCode(err) != HoldInvalidModelAnswer {
		t.Fatalf("checks request with score answers: %v", err)
	}
	s := buyServer(t)
	o2 := newScoreOR(t, s)
	if _, err := o2.Decide(context.Background(), wxInput); HoldCode(err) != HoldInvalidModelAnswer {
		t.Fatalf("score request with check answers: %v", err)
	}
}

// NoCache makes every ask reach the model, for the stability test and anchor re-asks.
func TestOpenRouterNoCache(t *testing.T) {
	s := buyServer(t)
	o, _ := newOR(t, s)
	o.noCache = true
	for range 2 {
		a, err := o.Decide(context.Background(), wxInput)
		if err != nil || a.Reading.Cached {
			t.Fatalf("%+v %v", a, err)
		}
	}
	if s.calls.Load() != 4 {
		t.Fatalf("calls = %d, want 4", s.calls.Load())
	}
}
