package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"regexp"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
)

// The buy check is the decision model's only role for rules-led Farmhands: a rules strategy has already proposed a
// sized buy, and the model is asked whether to go ahead or hold off. It is offered exactly hold and buy, in both
// orders, so it can never propose a sell or start a trade, and the caller uses the answer only to veto. The state is
// a code-owned mandate and typed facts: labels from code-defined closed sets and whole numbers. There is no notes
// field and no news.

// BuyMandates are the code-owned mandate sentences for buy checks, by strategy.
var BuyMandates = map[string]string{
	"weathervane": "Follow the daily trend: hold a steady share of one asset while its daily close is in a confirmed uptrend against its moving average, and hold cash after the trend breaks.",
}

const buyInstructions = "A rules-based strategy proposes buying the asset now. Judge from the typed facts alone whether this is a sound entry for the mandate. Choosing hold vetoes the buy. Code sets the trade size and limits, and nothing here can make the trade larger."

var buyOptionText = map[decision.Choice]string{
	decision.ChoiceHold: "Hold off: the facts make this entry weak, late, or too risky for the mandate.",
	decision.ChoiceBuy:  "Go ahead: the facts support adding the asset now under the mandate.",
}

var buyOptions = []decision.Choice{decision.ChoiceHold, decision.ChoiceBuy}

// MaxBuyFacts bounds the facts in one buy check.
const MaxBuyFacts = 12

// MaxBuyFactInt bounds a whole-number fact.
const MaxBuyFactInt = 1_000_000

var (
	buyFactKeyPattern   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`)
	buyFactLabelPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
)

// BuyFact is one typed fact: a label from a code-defined closed set, or a whole number. A label is one lowercase
// word or hyphenated words, so it cannot carry free text.
type BuyFact struct {
	Key   string
	Label string
	Int   *int64
}

// BuyInput is a buy check's whole input.
type BuyInput struct {
	// Strategy selects the mandate in BuyMandates.
	Strategy string
	Facts    []BuyFact
}

// BuyAnswer is the model's reading of a proposed buy.
type BuyAnswer struct {
	Model string `json:"model"`
	// PBuy is the buy probability averaged over the forward and reverse asks.
	PBuy float64 `json:"pBuy"`
	// Agree is true when both asks have the same most probable option and neither ties.
	Agree bool `json:"agree"`
	// HoldReason is model-orders-disagree or model-tie when Agree is false.
	HoldReason    string                      `json:"holdReason,omitempty"`
	Forward       map[decision.Choice]float64 `json:"forward"`
	Reverse       map[decision.Choice]float64 `json:"reverse"`
	RequestHash   string                      `json:"requestHash"`
	ServedBy      string                      `json:"servedBy,omitempty"`
	GenerationIDs []string                    `json:"generationIds,omitempty"`
	Cached        bool                        `json:"cached"`
	CostUSD       float64                     `json:"costUsd"`
}

func (a BuyAnswer) clone() BuyAnswer {
	cp := func(m map[decision.Choice]float64) map[decision.Choice]float64 {
		out := make(map[decision.Choice]float64, len(m))
		for k, v := range m {
			out[k] = v
		}
		return out
	}
	a.Forward, a.Reverse = cp(a.Forward), cp(a.Reverse)
	a.GenerationIDs = append([]string(nil), a.GenerationIDs...)
	return a
}

// orFacts encodes the facts as a JSON object in the given order.
type orFacts []BuyFact

func (fs orFacts) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, f := range fs {
		if i > 0 {
			b.WriteByte(',')
		}
		var v any = f.Label
		if f.Int != nil {
			v = *f.Int
		}
		if err := writeKV(&b, f.Key, v); err != nil {
			return nil, err
		}
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

type orBuyState struct {
	Mandate  string  `json:"mandate"`
	Proposal string  `json:"proposal"`
	Facts    orFacts `json:"facts"`
}

type orBuyRequest struct {
	Model     string      `json:"model"`
	State     orBuyState  `json:"state"`
	Questions orQuestions `json:"questions"`
	Provider  orRouting   `json:"provider"`
}

// buildBuyState validates the input and returns the typed state.
func buildBuyState(in BuyInput) (orBuyState, error) {
	mandate, ok := BuyMandates[in.Strategy]
	if !ok {
		return orBuyState{}, fmt.Errorf("%w: no buy mandate for strategy %q", ErrNoState, in.Strategy)
	}
	if len(in.Facts) == 0 || len(in.Facts) > MaxBuyFacts {
		return orBuyState{}, fmt.Errorf("%w: a buy check needs 1 to %d facts", ErrNoState, MaxBuyFacts)
	}
	seen := map[string]bool{}
	facts := make(orFacts, 0, len(in.Facts))
	for _, f := range in.Facts {
		switch {
		case !buyFactKeyPattern.MatchString(f.Key) || seen[f.Key]:
			return orBuyState{}, fmt.Errorf("%w: invalid or repeated fact key", ErrNoState)
		case f.Int == nil && !buyFactLabelPattern.MatchString(f.Label):
			return orBuyState{}, fmt.Errorf("%w: fact %s needs a label or a number", ErrNoState, f.Key)
		case f.Int != nil && (f.Label != "" || *f.Int < 0 || *f.Int > MaxBuyFactInt):
			return orBuyState{}, fmt.Errorf("%w: fact %s is out of range", ErrNoState, f.Key)
		}
		seen[f.Key] = true
		c := BuyFact{Key: f.Key, Label: f.Label}
		if f.Int != nil {
			v := *f.Int
			c.Int = &v
		}
		facts = append(facts, c)
	}
	return orBuyState{Mandate: mandate, Proposal: string(decision.ChoiceBuy), Facts: facts}, nil
}

// buildBuyRequest encodes one buy check with the options in the given order.
func buildBuyRequest(st orBuyState, options []decision.Choice) ([]byte, error) {
	crit := make(orCriteria, len(options))
	for i, c := range options {
		crit[i] = orCriterion{Key: string(c), Text: buyOptionText[c]}
	}
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(orBuyRequest{
		Model: OpenRouterModel, State: st,
		Questions: orQuestions{{Key: QuestionAction, Type: "choice", Instructions: buyInstructions, Criteria: crit}},
		Provider:  orRouting{Only: []string{"liquid"}, AllowFallbacks: false, ZDR: true, DataCollection: "deny"},
	}); err != nil {
		return nil, err
	}
	body := bytes.TrimRight(b.Bytes(), "\n")
	if len(body) > MaxRequestBytes {
		return nil, fmt.Errorf("provider request exceeds %d bytes", MaxRequestBytes)
	}
	return body, nil
}

// DecideBuy asks the pinned model whether a proposed buy should go ahead, with the options hold and buy in forward
// and reverse order, concurrently. It returns the averaged buy probability and whether the two orders agree. Any
// refusal, malformed answer, wrong model, or HTTP failure is an error; the caller holds the buy.
func (o *OpenRouter) DecideBuy(ctx context.Context, in BuyInput) (BuyAnswer, error) {
	a, err := o.decideBuy(ctx, in)
	return a, o.scrub(err)
}

func (o *OpenRouter) decideBuy(ctx context.Context, in BuyInput) (BuyAnswer, error) {
	st, err := buildBuyState(in)
	if err != nil {
		return BuyAnswer{}, err
	}
	fwd, err := buildBuyRequest(st, buyOptions)
	if err != nil {
		return BuyAnswer{}, err
	}
	rev, err := buildBuyRequest(st, reversed(buyOptions))
	if err != nil {
		return BuyAnswer{}, err
	}
	if err := checkOrders(fwd, rev, buyOptions); err != nil {
		return BuyAnswer{}, err
	}
	hash := RequestHash(fwd, rev)
	now := o.now()
	if e, ok := o.cachedEntry(hash, now); ok && e.buy != nil {
		a := e.buy.clone()
		a.Cached = true
		return a, nil
	}
	if wait := o.backoff(now); wait > 0 {
		return BuyAnswer{}, &RateLimitError{RetryAfter: wait}
	}
	res, err := o.askBoth(ctx, fwd, rev, nil)
	if err != nil {
		return BuyAnswer{}, err
	}
	a, err := combineBuy(res[0], res[1], hash)
	if err != nil {
		return BuyAnswer{}, err
	}
	c := a.clone()
	o.store(hash, cacheEntry{buy: &c}, o.now())
	return a, nil
}

// combineBuy merges the forward and reverse buy checks.
func combineBuy(fwd, rev orResponse, hash string) (BuyAnswer, error) {
	pf, bf, err := probabilities(fwd.choice, buyOptions)
	if err != nil {
		return BuyAnswer{}, err
	}
	pr, br, err := probabilities(rev.choice, reversed(buyOptions))
	if err != nil {
		return BuyAnswer{}, err
	}
	cost := 0.0
	for _, r := range []orResponse{fwd, rev} {
		if r.Usage.Cost != nil {
			cost += *r.Usage.Cost
		}
	}
	a := BuyAnswer{
		Model: OpenRouterModel, PBuy: (pf[decision.ChoiceBuy] + pr[decision.ChoiceBuy]) / 2, Agree: true,
		Forward: pf, Reverse: pr, RequestHash: hash, ServedBy: fwd.Provider, GenerationIDs: []string{fwd.ID, rev.ID},
		CostUSD: cost,
	}
	switch {
	case tieIn(pf) || tieIn(pr):
		a.Agree, a.HoldReason = false, HoldModelTie
	case bf != br:
		a.Agree, a.HoldReason = false, HoldModelOrdersDisagree
	}
	if math.IsNaN(a.PBuy) || !unit(a.PBuy) {
		return BuyAnswer{}, fmt.Errorf("%w: buy probability out of range", ErrBadResponse)
	}
	return a, nil
}
