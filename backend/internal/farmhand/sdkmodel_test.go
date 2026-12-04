package farmhand

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

type fakeChecker struct {
	in  []provider.BuyInput
	ans provider.BuyAnswer
	err error
}

func (f *fakeChecker) Model() string { return provider.OpenRouterModel }
func (f *fakeChecker) DecideBuy(_ context.Context, in provider.BuyInput) (provider.BuyAnswer, error) {
	f.in = append(f.in, in)
	return f.ans, f.err
}

func TestSDKModelSendsOnlyTypedFacts(t *testing.T) {
	c := &fakeChecker{ans: provider.BuyAnswer{PBuy: 0.6, Agree: true, RequestHash: "0xabc"}}
	m := SDKModel{Checker: c}
	a, err := m.AskBuy(context.Background(), sdk.BuyQuestion{Mandate: "weathervane", Facts: []sdk.Field{
		sdk.Name("trendDistance", "above"), sdk.Count("regimeAgeDays", 4),
	}})
	if err != nil || a.PBuy != 0.6 || !a.Consistent || a.Detail.(provider.BuyAnswer).RequestHash != "0xabc" {
		t.Fatalf("answer %+v %v", a, err)
	}
	in := c.in[0]
	if in.Strategy != "weathervane" || len(in.Facts) != 2 || in.Facts[0].Key != "trend_distance" || in.Facts[0].Label != "above" ||
		in.Facts[1].Key != "regime_age_days" || *in.Facts[1].Int != 4 {
		t.Fatalf("input %+v", in)
	}
	for _, f := range []sdk.Field{sdk.PriceE8("close", 1), sdk.Bps("dist", 300)} {
		if _, err := m.AskBuy(context.Background(), sdk.BuyQuestion{Mandate: "weathervane", Facts: []sdk.Field{f}}); !errors.Is(err, provider.ErrNoState) {
			t.Errorf("%s sent: %v", f.Kind, err)
		}
	}
	if len(c.in) != 1 {
		t.Fatal("an invalid question reached the model")
	}
}

// vetoReviewer stands in for a decision model that vetoes every buy.
type vetoReviewer struct{ calls *int }

func (vetoReviewer) Name() string { return "veto-test" }
func (v vetoReviewer) ReviewBuy(context.Context, sdk.Snapshot, sdk.Outcome) sdk.Review {
	*v.calls++
	r := sdk.R("not-now")
	return sdk.Review{Veto: &r, Detail: map[string]string{"verdict": "veto"}}
}

// The runner runs the buy review after the engine: a veto holds the tick before the policy, with nothing signed, and
// the review is in the audit record.
func TestSDKBuyReviewVetoHoldsTheTick(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceHold, 1), okSim)
	calls := 0
	spec := greedySpec(false)
	spec.Reviewer = func(any, sdk.DecisionModel) (sdk.Reviewer, error) { return vetoReviewer{&calls}, nil }
	withSDK(t, h, spec, `{}`)
	h.fh.ProviderTimeout = time.Second
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	o := rec.SDK.Outcome
	if calls != 1 || o.Action != sdk.ActionHold || o.Hold.Code != "not-now" || o.DecidedBy != "review:veto-test" ||
		o.Review == nil || o.Review.Effect != sdk.ReviewVeto || string(o.Review.Detail) != `{"verdict":"veto"}` {
		t.Fatalf("outcome %+v review %+v", o, o.Review)
	}
	if rec.Execution != nil && rec.Execution.Status == exec.StatusConfirmed || len(h.chain.Sent) != 0 {
		t.Fatalf("a vetoed buy was sent: %+v", rec.Execution)
	}
	if rec.Policy == nil || rec.Policy.Kind != decision.KindHold {
		t.Fatalf("policy %+v", rec.Policy)
	}
}
