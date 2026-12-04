package policy

import (
	"context"
	"errors"
	"math/big"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
)

type fakePreflight struct {
	checks []Check
	err    error
	got    []PreflightRequest
}

func (f *fakePreflight) Check(_ context.Context, r PreflightRequest) ([]Check, error) {
	f.got = append(f.got, r)
	return f.checks, f.err
}

func TestPreflightReceivesExpectedOutput(t *testing.T) {
	p, _, snap := setup(t)
	pf := &fakePreflight{checks: []Check{{Name: "operator-gas-low", OK: true}}}
	p.cfg.Preflight = pf
	res := decide(t, p, snap, answer(decision.ChoiceBuy, 0.9))
	if res.Kind != decision.KindSwap || len(pf.got) != 1 {
		t.Fatalf("result %+v, preflight calls %d", res, len(pf.got))
	}
	r := pf.got[0]
	// 25 USDC at NVDAc $180 is 0.13888888 NVDAc: fair value, above the 13000000 floor.
	if r.Side != "buy" || r.Adapter != adapter || r.TokenIn != usdc || r.TokenOut != nvdac ||
		r.AmountIn.Int64() != 25e6 || r.MinAmountOut.Int64() != 13_000_000 || r.ExpectedOut.Int64() != 13_888_888 {
		t.Fatalf("request %+v", r)
	}
	if last := res.Checks[len(res.Checks)-1]; last.Name != "operator-gas-low" || !last.OK {
		t.Fatalf("preflight check not recorded: %+v", res.Checks)
	}

	// Without usable prices the expected output falls back to the floor.
	snap.Stock.Price.Usable = false
	pf.got = nil
	_ = decide(t, p, snap, answer(decision.ChoiceBuy, 0.9))
	if len(pf.got) != 1 || pf.got[0].ExpectedOut.Int64() != 13_000_000 {
		t.Fatalf("fallback expected output %+v", pf.got)
	}
}

func TestPreflightFailureHoldsWithItsName(t *testing.T) {
	for _, name := range []string{"operator-gas-low", "adapter-inventory", "gas-price"} {
		p, _, snap := setup(t)
		p.cfg.Preflight = &fakePreflight{checks: []Check{
			{Name: "gas-price", OK: name != "gas-price", Detail: "price"},
			{Name: name, OK: false, Detail: "not enough"},
		}}
		res := decide(t, p, snap, answer(decision.ChoiceBuy, 0.9))
		if res.Kind != decision.KindHold || res.Decision.Kind != decision.KindHold {
			t.Fatalf("%s: swap despite failed preflight: %+v", name, res)
		}
		if want := name + ": "; len(res.Reason) < len(want) || res.Reason[:len(want)] != want {
			t.Fatalf("%s: reason %q", name, res.Reason)
		}
		if res.Decision.Provider == nil || res.Decision.Provider.Answer.Choice != decision.ChoiceBuy {
			t.Fatalf("%s: hold lost the provider answer", name)
		}
		if res.Floor == nil || res.Route == nil {
			t.Fatalf("%s: hold should still show the floor and route", name)
		}
	}
}

func TestPreflightErrorIsAChainError(t *testing.T) {
	p, _, snap := setup(t)
	p.cfg.Preflight = &fakePreflight{err: errors.New("rpc down")}
	if _, err := p.Decide(context.Background(), now, snap, answer(decision.ChoiceSell, 0.9), nil); err == nil {
		t.Fatal("preflight error swallowed")
	}
}

func TestPreflightSellExpectedOutput(t *testing.T) {
	p, r, snap := setup(t)
	r.floor = big.NewInt(20_000_000)
	pf := &fakePreflight{}
	p.cfg.Preflight = pf
	res := decide(t, p, snap, answer(decision.ChoiceSell, 0.9))
	if res.Kind != decision.KindSwap || len(pf.got) != 1 {
		t.Fatalf("sell: %+v", res)
	}
	// 25 USDC of NVDAc is 13888888 units in; at $180 that is worth 24999998 USDC units out.
	if g := pf.got[0]; g.Side != "sell" || g.TokenOut != usdc || g.AmountIn.Int64() != 13_888_888 || g.ExpectedOut.Int64() != 24_999_998 {
		t.Fatalf("sell request %+v", g)
	}
}
