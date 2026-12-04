package strategy

import (
	"context"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

func TestOrderProbe(t *testing.T) {
	var pass, flat []OrderSample
	for i := range 60 {
		d := 0.0
		if i%3 == 0 {
			d = 0.02
		}
		pass = append(pass, OrderSample{PFwd: 0.85, PRev: 0.85 - d})
		flat = append(flat, OrderSample{PFwd: 0.85, PRev: 0.85})
	}
	if r := OrderProbe(pass); !r.Pass || r.States != 60 {
		t.Fatalf("probe %+v", r)
	}
	if r := OrderProbe(flat); r.Pass {
		t.Fatal("identical orders passed: order is being normalised")
	}
	if r := OrderProbe(pass[:49]); r.Pass {
		t.Fatal("too few states passed")
	}
}

// cycling returns its answers in turn.
type cycling struct {
	answers []provider.Answer
	i       int
}

func (c *cycling) Name() string  { return provider.NameOpenRouter }
func (c *cycling) Model() string { return provider.OpenRouterModel }
func (c *cycling) Decide(context.Context, provider.Input) (provider.Answer, error) {
	a := c.answers[c.i%len(c.answers)]
	c.i++
	return a, nil
}

func TestStabilityTest(t *testing.T) {
	st := []ProbeState{{ID: "s1", Situation: SituationOf(okFacts(), firmBuy), Allowed: []decision.Choice{decision.ChoiceHold, decision.ChoiceBuy}}}
	steady := &cycling{answers: []provider.Answer{answer(decision.ChoiceBuy, 0.9, 0.9, agreeing(decision.ChoiceBuy, 2))}}
	r, err := StabilityTest(context.Background(), steady, st, 15)
	if err != nil || !r.Pass || r.FlipRates["action"] != 0 || len(r.FlipRates) != 5 {
		t.Fatalf("steady %+v %v", r, err)
	}
	// One flip in five crosses the 10% bar.
	var as []provider.Answer
	for i := range 5 {
		p := 0.9
		if i == 4 {
			p = 0.79
		}
		as = append(as, answer(decision.ChoiceBuy, p, 0.9, agreeing(decision.ChoiceBuy, 2)))
	}
	r, _ = StabilityTest(context.Background(), &cycling{answers: as}, st, 15)
	if r.Pass || r.FlipRates["action"] < 0.19 {
		t.Fatalf("flaky %+v", r)
	}
	cached := answer(decision.ChoiceBuy, 0.9, 0.9, nil)
	cached.Reading.Cached = true
	if _, err := StabilityTest(context.Background(), &cycling{answers: []provider.Answer{cached}}, st, 3); err == nil {
		t.Fatal("cached readings accepted")
	}
}

func TestAnchorDrift(t *testing.T) {
	a := AnchorFromAnswer(answer(decision.ChoiceBuy, 0.9, 0.88, agreeing(decision.ChoiceBuy, 2)))
	frozen := map[string]AnchorReading{"a1": a, "a2": a}
	moved := AnchorFromAnswer(answer(decision.ChoiceBuy, 0.9, 0.88, agreeing(decision.ChoiceBuy, 3)))
	got := AnchorDrift(frozen, map[string]AnchorReading{"a1": a, "a2": moved})
	if len(got) != 1 || got[0] != "a2" {
		t.Fatalf("drift %v", got)
	}
	if got := AnchorDrift(frozen, map[string]AnchorReading{"a1": a}); len(got) != 1 || got[0] != "a2" {
		t.Fatalf("missing anchor %v", got)
	}
}
