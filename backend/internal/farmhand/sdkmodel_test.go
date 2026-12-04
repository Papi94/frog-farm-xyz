package farmhand

import (
	"context"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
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
	// The provider's two kinds of disagreement stay apart: a tie sets Tie, different orders do not.
	q := sdk.BuyQuestion{Mandate: "weathervane", Facts: []sdk.Field{sdk.Name("trendDistance", "above")}}
	for _, c2 := range []struct {
		reason string
		tie    bool
	}{{provider.HoldModelTie, true}, {provider.HoldModelOrdersDisagree, false}} {
		c.ans = provider.BuyAnswer{PBuy: 0.5, Agree: false, HoldReason: c2.reason}
		if a, err := m.AskBuy(context.Background(), q); err != nil || a.Consistent || a.Tie != c2.tie {
			t.Fatalf("%s: %+v %v", c2.reason, a, err)
		}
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

// capReviewer stands in for a reviewer that lowers every buy to a fixed amount.
type capReviewer struct{ to *big.Int }

func (capReviewer) Name() string { return "cap-test" }
func (c capReviewer) ReviewBuy(context.Context, sdk.Snapshot, sdk.Outcome) sdk.Review {
	r := sdk.R("want-all")
	return sdk.Review{CapIn: new(big.Int).Set(c.to), CapReason: &r}
}

// A buy the reviewer lowers reaches the policy, the simulation, and the signed transaction at the lowered amount,
// with the vault's oracle floor read again for that amount rather than for the engine's size.
func TestSDKBuyReviewCapReachesPolicyAndSimulation(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceHold, 1), okSim)
	// The floor scales with the amount, as the vault's does: USDC in at $180 per NVDAc, less 2%.
	floorFor := func(in *big.Int) *big.Int {
		v := new(big.Int).Mul(in, big.NewInt(100*98))
		return v.Quo(v, big.NewInt(180*100))
	}
	var floorReads []*big.Int
	h.chain.Handle(vaultAddr, vault.ABI, "priceFloor", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		in := args[1].(*big.Int)
		floorReads = append(floorReads, new(big.Int).Set(in))
		return vault.ABI.Methods["priceFloor"].Outputs.Pack(true, floorFor(in))
	})
	var executed [][2]*big.Int
	h.chain.Handle(vaultAddr, vault.ABI, "execute", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		in, minOut := args[1].(*big.Int), args[2].(*big.Int)
		executed = append(executed, [2]*big.Int{new(big.Int).Set(in), new(big.Int).Set(minOut)})
		return vault.ABI.Methods["execute"].Outputs.Pack(new(big.Int).Add(minOut, big.NewInt(1000)))
	})
	lowered := big.NewInt(40e6)
	spec := greedySpec(false)
	spec.Reviewer = func(any, sdk.DecisionModel) (sdk.Reviewer, error) { return capReviewer{lowered}, nil }
	withSDK(t, h, spec, `{}`)
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	o := rec.SDK.Outcome
	if o.Action != sdk.ActionBuy || o.Order.AmountIn.Cmp(lowered) != 0 || o.Order.LimitedBy != "review:cap-test" ||
		o.Review == nil || o.Review.Effect != sdk.ReviewCap {
		t.Fatalf("outcome %+v order %+v review %+v", o.Action, o.Order, o.Review)
	}
	d, err := decision.Decode(rec.Decision, now)
	if err != nil {
		t.Fatal(err)
	}
	want := floorFor(lowered)
	if d.AmountIn.Cmp(lowered) != 0 || d.MinAmountOut.Cmp(want) != 0 || rec.Policy.TargetIn.Cmp(lowered) != 0 {
		t.Fatalf("decision in %s min %s target %s, want %s and %s", d.AmountIn, d.MinAmountOut, rec.Policy.TargetIn, lowered, want)
	}
	if len(floorReads) != 1 || floorReads[0].Cmp(lowered) != 0 {
		t.Fatalf("floor read for %v", floorReads)
	}
	if len(executed) == 0 || rec.Execution == nil || rec.Execution.Status != exec.StatusConfirmed || len(h.chain.Sent) != 1 {
		t.Fatalf("execution %+v", rec.Execution)
	}
	for _, e := range executed {
		if e[0].Cmp(lowered) != 0 || e[1].Cmp(want) != 0 {
			t.Fatalf("execute called with %s, %s", e[0], e[1])
		}
	}
}
