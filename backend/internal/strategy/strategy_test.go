package strategy

import (
	"context"
	"errors"
	"math/big"
	"reflect"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

func TestRegistryNames(t *testing.T) {
	want := []string{"jev", "mock", "openrouter", "rules.dca"}
	if got := Names(); !reflect.DeepEqual(got, want) {
		t.Fatalf("names = %v, want %v", got, want)
	}
	for _, n := range []string{"jev", "mock", "openrouter"} {
		s, _ := Lookup(n)
		if s.Kind != KindModel || !s.UsesModel || s.UsesNews {
			t.Errorf("%s spec = %+v", n, s)
		}
	}
	if _, err := New("rules.weathervane", Deps{}); err == nil {
		t.Error("unregistered strategy built")
	}
}

// fakeProvider returns a fixed answer or error.
type fakeProvider struct {
	name string
	ans  provider.Answer
	err  error
}

func (f fakeProvider) Name() string  { return f.name }
func (f fakeProvider) Model() string { return "jev-1.14.0" }
func (f fakeProvider) Decide(context.Context, provider.Input) (provider.Answer, error) {
	return f.ans, f.err
}

func modelWith(t *testing.T, name string, p provider.Provider) Strategy {
	t.Helper()
	s, err := New(name, Deps{NewProvider: func(string) (provider.Provider, error) { return p, nil }})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestModelStrategyMock(t *testing.T) {
	s, err := New("mock", Deps{NewProvider: func(n string) (provider.Provider, error) {
		return provider.NewMock("mock-1", decision.ChoiceSell, 0.9), nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	v, err := s.Decide(context.Background(), Input{})
	if err != nil || v.Choice != decision.ChoiceSell || v.Confidence != 0.9 || v.DecidedBy != "S6" || v.Validate() != nil {
		t.Fatalf("%+v %v", v, err)
	}
}

func TestModelStrategyMapsAnswers(t *testing.T) {
	ans := func(c decision.Choice, conf float64, reading *provider.Reading) provider.Answer {
		return provider.Answer{Provider: "openrouter", Model: provider.OpenRouterModel, Choice: c, Confidence: conf, Reading: reading}
	}
	cases := []struct {
		name    string
		p       fakeProvider
		allowed []decision.Choice
		choice  decision.Choice
		hold    HoldReason
		wantErr bool
	}{
		{"buy", fakeProvider{name: "openrouter", ans: ans(decision.ChoiceBuy, 0.88, nil)}, nil, decision.ChoiceBuy, "", false},
		{"model waits", fakeProvider{name: "openrouter", ans: ans(decision.ChoiceHold, 0.8, nil)}, nil, decision.ChoiceHold, HoldModelSaysWait, false},
		{"orders disagree", fakeProvider{name: "openrouter", ans: ans(decision.ChoiceHold, 0,
			&provider.Reading{HoldReason: provider.HoldModelOrdersDisagree})}, nil, decision.ChoiceHold, HoldModelOrdersDisagree, false},
		{"tie", fakeProvider{name: "openrouter", ans: ans(decision.ChoiceHold, 0,
			&provider.Reading{HoldReason: provider.HoldModelTie})}, nil, decision.ChoiceHold, HoldModelBelowBar, false},
		{"outside allowed", fakeProvider{name: "openrouter", ans: ans(decision.ChoiceSell, 0.9, nil)},
			[]decision.Choice{decision.ChoiceHold, decision.ChoiceBuy}, decision.ChoiceHold, HoldInvalidModelAnswer, true},
		{"invalid confidence", fakeProvider{name: "openrouter", ans: ans(decision.ChoiceBuy, 1.5, nil)}, nil, decision.ChoiceHold, HoldInvalidModelAnswer, true},
		{"unavailable", fakeProvider{name: "openrouter", err: &provider.StatusError{Status: 503, Transient: true}}, nil, decision.ChoiceHold, HoldModelUnavailable, true},
		{"refusal", fakeProvider{name: "openrouter", err: provider.ErrRefusal}, nil, decision.ChoiceHold, HoldInvalidModelAnswer, true},
		{"notes", fakeProvider{name: "openrouter", err: provider.ErrNotes}, nil, decision.ChoiceHold, HoldConfigError, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := modelWith(t, "openrouter", tc.p)
			v, err := s.Decide(context.Background(), Input{Model: provider.Input{Allowed: tc.allowed}})
			if (err != nil) != tc.wantErr || v.Choice != tc.choice || v.Hold != tc.hold || v.Validate() != nil {
				t.Fatalf("verdict %+v err %v", v, err)
			}
		})
	}
}

func TestModelStrategyRejectsMismatchedProvider(t *testing.T) {
	if _, err := New("openrouter", Deps{NewProvider: func(string) (provider.Provider, error) {
		return fakeProvider{name: "jev"}, nil
	}}); err == nil {
		t.Error("jev provider accepted as openrouter")
	}
	if _, err := New("jev", Deps{}); err == nil {
		t.Error("model strategy built without a provider constructor")
	}
	// An answer claiming another provider is invalid.
	s := modelWith(t, "jev", fakeProvider{name: "jev", ans: provider.Answer{Provider: "mock", Model: "m-1", Choice: decision.ChoiceBuy, Confidence: 1}})
	if v, err := s.Decide(context.Background(), Input{}); err == nil || v.Hold != HoldInvalidModelAnswer {
		t.Fatalf("%+v %v", v, err)
	}
}

func TestVerdictValidate(t *testing.T) {
	bad := []Verdict{
		{Choice: "short", DecidedBy: "x"},
		{Choice: decision.ChoiceHold, DecidedBy: "x"},
		{Choice: decision.ChoiceHold, Hold: "because", DecidedBy: "x"},
		{Choice: decision.ChoiceBuy, Hold: HoldNotDue, DecidedBy: "x"},
		{Choice: decision.ChoiceBuy, Confidence: 2, DecidedBy: "x"},
		{Choice: decision.ChoiceBuy, Confidence: 1},
	}
	for _, v := range bad {
		if v.Validate() == nil {
			t.Errorf("accepted %+v", v)
		}
	}
	for _, r := range HoldReasons() {
		if (Verdict{Choice: decision.ChoiceHold, Hold: r, DecidedBy: "x"}).Validate() != nil {
			t.Errorf("hold reason %s rejected", r)
		}
	}
}

type floors struct {
	checked bool
	floor   *big.Int
	err     error
	gotAmt  *big.Int
}

func (f *floors) PriceFloor(_ context.Context, _, amountIn *big.Int) (bool, *big.Int, error) {
	f.gotAmt = amountIn
	return f.checked, f.floor, f.err
}

func TestBuildOrderUsesVaultFloor(t *testing.T) {
	buy := Verdict{Choice: decision.ChoiceBuy, Confidence: 1, DecidedBy: "R26"}
	fl := &floors{checked: true, floor: big.NewInt(10_900)}
	o, err := BuildOrder(context.Background(), buy, big.NewInt(1), big.NewInt(10_000_000), fl, VenueQuote{})
	if err != nil {
		t.Fatal(err)
	}
	if o.MinAmountOut().Int64() != 10_900 || o.AmountIn().Int64() != 10_000_000 || fl.gotAmt.Int64() != 10_000_000 ||
		o.Side() != decision.ChoiceBuy || o.GrantID().Int64() != 1 {
		t.Fatalf("order = %s", o)
	}
	for name, f := range map[string]*floors{
		"unchecked, no quote": {checked: false, floor: big.NewInt(0)},
		"zero":                {checked: true, floor: big.NewInt(0)},
		"nil":                 {checked: true},
		"error":               {err: errors.New("rpc down")},
	} {
		if _, err := BuildOrder(context.Background(), buy, big.NewInt(1), big.NewInt(1), f, VenueQuote{}); !errors.Is(err, ErrNoFloor) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	h := Verdict{Choice: decision.ChoiceHold, Hold: HoldNotDue, DecidedBy: "R26"}
	if _, err := BuildOrder(context.Background(), h, big.NewInt(1), big.NewInt(1), fl, VenueQuote{}); err == nil {
		t.Error("hold became an order")
	}
	if _, err := BuildOrder(context.Background(), buy, big.NewInt(1), big.NewInt(0), fl, VenueQuote{}); err == nil {
		t.Error("zero amount accepted")
	}
}

// With the vault's price check off the floor is zero, and the order's minimum is the venue quote less the owner's
// slippage limit; with the check on the quote can only raise the floor.
func TestBuildOrderWithPriceCheckOff(t *testing.T) {
	buy := Verdict{Choice: decision.ChoiceBuy, Confidence: 1, DecidedBy: "R26"}
	off := &floors{checked: false, floor: big.NewInt(0)}
	q := VenueQuote{Quote: minout.Quote{AmountOut: big.NewInt(11_000)}, SlippageBps: 100}
	o, err := BuildOrder(context.Background(), buy, big.NewInt(1), big.NewInt(10_000_000), off, q)
	if err != nil || o.MinAmountOut().Int64() != 10_890 {
		t.Fatalf("off: %v %v", o, err)
	}
	if _, err := BuildOrder(context.Background(), buy, big.NewInt(1), big.NewInt(10_000_000), off,
		VenueQuote{Err: errors.New("QuoterV2 reverted")}); !errors.Is(err, ErrNoFloor) || !strings.Contains(err.Error(), "quote-unavailable") {
		t.Fatalf("off, no quote: %v", err)
	}
	on := &floors{checked: true, floor: big.NewInt(10_900)}
	if o, err := BuildOrder(context.Background(), buy, big.NewInt(1), big.NewInt(10_000_000), on, VenueQuote{Quote: minout.Quote{AmountOut: big.NewInt(12_000)}}); err != nil || o.MinAmountOut().Int64() != 11_940 {
		t.Fatalf("on, quote above: %v %v", o, err)
	}
}
