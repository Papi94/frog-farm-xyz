package sdk_test

import (
	"context"
	"encoding/json"
	"math/big"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
)

// stubReviewer returns a fixed review and counts its calls.
type stubReviewer struct {
	rv    sdk.Review
	panic bool
	calls *int
}

func (s stubReviewer) Name() string { return "stub" }
func (s stubReviewer) ReviewBuy(_ context.Context, _ sdk.Snapshot, o sdk.Outcome) sdk.Review {
	*s.calls++
	if s.panic {
		panic("boom")
	}
	o.Order.AmountIn.SetInt64(1) // a reviewer's copy: this must not reach the engine's outcome
	return s.rv
}

func reviewSpec(decide func(sdk.Snapshot) (sdk.Intent, []sdk.Reason), r stubReviewer) sdk.Spec {
	spec := probeSpec(decide, new(int), func(s *sdk.Spec, _ *sdk.Parts) {
		s.Sells = true
		s.Codes = append(s.Codes, "looked")
		s.Journal["looked"] = "Looked at the buy."
	})
	spec.Reviewer = func(any, sdk.DecisionModel) (sdk.Reviewer, error) { return r, nil }
	return spec
}

func reviewRun(t *testing.T, spec sdk.Spec, snap sdk.Snapshot) (before, after sdk.Outcome) {
	t.Helper()
	e, err := sdk.NewEngine(spec, []byte(`{}`), sdk.Options{})
	if err != nil {
		t.Fatal(err)
	}
	before = e.Evaluate(context.Background(), snap)
	keep, _ := json.Marshal(before)
	after = e.ReviewBuy(context.Background(), snap, before)
	if now, _ := json.Marshal(before); string(now) != string(keep) {
		t.Fatal("ReviewBuy changed its input outcome")
	}
	return before, after
}

func sellRequest(amount *big.Int) func(sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	return func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
		return sdk.Sell(s.Asset.Token.Symbol, amount), []sdk.Reason{sdk.R("bought")}
	}
}

// A reviewer is never called on a sell or a hold, so it cannot hold back an exit.
func TestReviewerNeverSeesSellsOrHolds(t *testing.T) {
	calls := 0
	veto := sdk.R("nope")
	r := stubReviewer{rv: sdk.Review{Veto: &veto}, calls: &calls}
	snap := healthy().AssetBalance(big.NewInt(100_000)).SellGrant(big.NewInt(40_000), big.NewInt(400_000)).Build()
	for name, d := range map[string]func(sdk.Snapshot) (sdk.Intent, []sdk.Reason){
		"sell": sellRequest(big.NewInt(40_000)),
		"hold": func(sdk.Snapshot) (sdk.Intent, []sdk.Reason) { return sdk.Hold(), []sdk.Reason{sdk.R("waited")} },
	} {
		before, after := reviewRun(t, reviewSpec(d, r), snap)
		a, _ := json.Marshal(before)
		b, _ := json.Marshal(after)
		if string(a) != string(b) || after.Review != nil {
			t.Fatalf("%s changed: %s", name, b)
		}
	}
	if calls != 0 {
		t.Fatalf("reviewer called %d times", calls)
	}
}

func TestReviewerCanOnlyVetoOrLower(t *testing.T) {
	calls := 0
	buy := buyRequest(sdktest.USDC(20))
	veto, capped, note := sdk.R("nope"), sdk.R("capped"), sdk.R("looked")

	// Veto: a hold decided by the review, journal from the veto.
	_, o := reviewRun(t, reviewSpec(buy, stubReviewer{rv: sdk.Review{Veto: &veto, Detail: map[string]int{"x": 1}}, calls: &calls}), healthy().Build())
	wantHold(t, o, "nope", "review:stub")
	if o.Journal != "Vetoed." || o.Review.Effect != sdk.ReviewVeto || string(o.Review.Detail) != `{"x":1}` || o.Intent == nil {
		t.Fatalf("veto outcome %+v review %+v", o, o.Review)
	}

	// A larger cap is ignored: never enlarges.
	_, o = reviewRun(t, reviewSpec(buy, stubReviewer{rv: sdk.Review{CapIn: sdktest.USDC(500), CapReason: &capped}, calls: &calls}), healthy().Build())
	wantBuy(t, o, sdktest.USDC(20), "request")

	// A smaller cap lowers the size, and the journal names the new amount.
	_, o = reviewRun(t, reviewSpec(buy, stubReviewer{rv: sdk.Review{CapIn: sdktest.USDC(7), CapReason: &capped}, calls: &calls}), healthy().Build())
	wantBuy(t, o, sdktest.USDC(7), "review:stub")
	if o.Journal != "Bought 7 tUSDC of tWBTC." || o.Review.Effect != sdk.ReviewCap {
		t.Fatalf("cap journal %q review %+v", o.Journal, o.Review)
	}

	// A cap under the minimum trade holds with too-small.
	_, o = reviewRun(t, reviewSpec(buy, stubReviewer{rv: sdk.Review{CapIn: big.NewInt(10)}, calls: &calls}), healthy().Build())
	wantHold(t, o, sdk.CodeTooSmall, "review:stub")

	// A note changes nothing but is added to the decision's reasons.
	before, o := reviewRun(t, reviewSpec(buy, stubReviewer{rv: sdk.Review{Note: &note}, calls: &calls}), healthy().Build())
	wantBuy(t, o, before.Order.AmountIn, before.Order.LimitedBy)
	if len(o.Reasons) != len(before.Reasons)+1 || o.Reasons[len(o.Reasons)-1].Code != "looked" || o.Journal != before.Journal {
		t.Fatalf("note: %+v", o)
	}

	// Fail closed for buys: a panic, a malformed veto, or a malformed note holds.
	_, o = reviewRun(t, reviewSpec(buy, stubReviewer{panic: true, calls: &calls}), healthy().Build())
	wantHold(t, o, sdk.CodeStrategyError, "review:stub")
	bad := sdk.R("Not A Code")
	_, o = reviewRun(t, reviewSpec(buy, stubReviewer{rv: sdk.Review{Veto: &bad}, calls: &calls}), healthy().Build())
	wantHold(t, o, sdk.CodeInvalidIntent, "review:stub")
	_, o = reviewRun(t, reviewSpec(buy, stubReviewer{rv: sdk.Review{Note: &bad}, calls: &calls}), healthy().Build())
	wantHold(t, o, sdk.CodeInvalidIntent, "review:stub")
}

func TestBuyQuestionCarriesOnlyNamesAndCounts(t *testing.T) {
	ok := sdk.BuyQuestion{Mandate: "weathervane", Facts: []sdk.Field{sdk.Name("trend", "above"), sdk.Count("days", 3)}}
	if err := ok.Validate(); err != nil {
		t.Fatal(err)
	}
	for name, q := range map[string]sdk.BuyQuestion{
		"price":     {Mandate: "weathervane", Facts: []sdk.Field{sdk.PriceE8("close", 1)}},
		"amount":    {Mandate: "weathervane", Facts: []sdk.Field{sdk.Amount("held", big.NewInt(1), 6, "tUSDC")}},
		"free text": {Mandate: "weathervane", Facts: []sdk.Field{sdk.Name("note", "buy now please")}},
		"repeated":  {Mandate: "weathervane", Facts: []sdk.Field{sdk.Count("a", 1), sdk.Count("a", 2)}},
		"mandate":   {Mandate: "Weathervane!", Facts: ok.Facts},
		"empty":     {Mandate: "weathervane"},
	} {
		if q.Validate() == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestProbField(t *testing.T) {
	for p, want := range map[float64]string{0.41: "0.41", 0.29: "0.29", 0.54996: "0.5499", 1: "1.00", 0: "0.00", 0.6: "0.60", 1.5: "1.00", -1: "0.00"} {
		if got := sdk.FormatField(sdk.Prob("p", p)); got != want {
			t.Errorf("Prob(%v) = %q, want %q", p, got, want)
		}
	}
	if (sdk.Field{Key: "p", Kind: sdk.KindProb, Int: 10_001}).Validate() == nil {
		t.Error("probability above 1 accepted")
	}
}
