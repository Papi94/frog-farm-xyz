package sdk_test

import (
	"context"
	"math/big"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// watching is a probe strategy that also says what would make it act.
type watching struct {
	probe
	watch func(s sdk.Snapshot) []sdk.Reason
}

func (w watching) Watch(_ context.Context, s sdk.Snapshot) []sdk.Reason { return w.watch(s) }

// watchGuard passes and names a news line.
type watchGuard struct{}

func (watchGuard) Name() string                                            { return "watcher" }
func (watchGuard) Pre(context.Context, sdk.Snapshot) sdk.Check             { return sdk.Pass() }
func (watchGuard) Post(context.Context, sdk.Snapshot, sdk.Order) sdk.Check { return sdk.Pass() }
func (watchGuard) Watch(_ context.Context, s sdk.Snapshot) []sdk.Reason {
	return []sdk.Reason{sdk.R(sdk.CodeWatchNews, sdk.Name("event", "us-cpi"), sdk.At("at", s.Now.Add(time.Hour)))}
}

func watchSpec(decide func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason), watch func(s sdk.Snapshot) []sdk.Reason) sdk.Spec {
	calls := 0
	return probeSpec(decide, &calls, func(spec *sdk.Spec, p *sdk.Parts) {
		p.Strategy = watching{probe: probe{decide: decide, calls: &calls}, watch: watch}
		p.Guards = []sdk.Guard{watchGuard{}}
		spec.States = map[sdk.Code]sdk.State{"waited": sdk.StatePaused}
	})
}

func TestOutcomeStateAndWatch(t *testing.T) {
	lines := func(s sdk.Snapshot) []sdk.Reason {
		return []sdk.Reason{
			sdk.R(sdk.CodeWatchBuyLine, sdk.PriceE8("price", 51_500_00000000)),
			sdk.R(sdk.CodeWatchBuyLine, sdk.PriceE8("price", 1)),      // a repeated code is dropped
			sdk.R("not-a-watch-code", sdk.PriceE8("price", 1)),        // a code with no template is dropped
			sdk.R(sdk.CodeWatchDip, sdk.Field{Key: "BAD", Kind: "x"}), // an invalid line is dropped
			sdk.R(sdk.CodeWatchCloseAt, sdk.At("at", s.Now.Add(12*time.Hour))),
		}
	}
	held := func(sdk.Snapshot) (sdk.Intent, []sdk.Reason) { return sdk.Hold(), []sdk.Reason{sdk.R("waited")} }
	o := run(t, watchSpec(held, lines), healthy().Build())
	wantHold(t, o, "waited", "strategy")
	if o.State != sdk.StatePaused {
		t.Fatalf("state = %q, want the spec's paused", o.State)
	}
	want := []sdk.Code{sdk.CodeWatchBuyLine, sdk.CodeWatchCloseAt, sdk.CodeWatchNews}
	if len(o.Watch) != len(want) {
		t.Fatalf("watch = %+v", o.Watch)
	}
	for i, c := range want {
		if o.Watch[i].Code != c {
			t.Fatalf("watch[%d] = %s, want %s", i, o.Watch[i].Code, c)
		}
	}
	if p, _ := o.Watch[0].Field("price"); p.Int != 51_500_00000000 {
		t.Fatalf("buy line = %d", p.Int)
	}
	if len(o.Context) != 2 || o.Context[0].Key != "asset" || o.Context[1].Key != "stable" {
		t.Fatalf("context = %+v", o.Context)
	}

	// A hold code the spec does not map is waiting; a trade is buying, with the amount in its context.
	other := func(sdk.Snapshot) (sdk.Intent, []sdk.Reason) { return sdk.Hold(), []sdk.Reason{sdk.R("nope")} }
	if o := run(t, watchSpec(other, lines), healthy().Build()); o.State != sdk.StateWaiting || len(o.Watch) != 3 {
		t.Fatalf("other hold: state %q watch %+v", o.State, o.Watch)
	}
	o = run(t, watchSpec(buyRequest(big.NewInt(10_000_000)), lines), healthy().Build())
	if o.Action != sdk.ActionBuy || o.State != sdk.StateBuying || len(o.Watch) != 3 || len(o.Context) != 3 || o.Context[2].Key != "amount" {
		t.Fatalf("buy: %s state %q watch %d context %+v", o.Action, o.State, len(o.Watch), o.Context)
	}

	// Before the inputs pass their checks there is nothing to watch.
	stale := healthy().Oracle(func(p *sdk.OraclePrice) { p.Usable = false }).Build()
	if o := run(t, watchSpec(held, lines), stale); o.Hold == nil || o.Hold.Code != sdk.CodePriceStale || o.Watch != nil {
		t.Fatalf("stale: %+v", o)
	}

	// A panicking Watch is dropped; the decision stands.
	boom := func(sdk.Snapshot) []sdk.Reason { panic("boom") }
	if o := run(t, watchSpec(held, boom), healthy().Build()); o.Hold == nil || o.Hold.Code != "waited" || len(o.Watch) != 1 {
		t.Fatalf("panicking watch: %+v", o)
	}
}

func TestSpecStatesValidation(t *testing.T) {
	calls := 0
	for name, states := range map[string]map[sdk.Code]sdk.State{
		"undeclared code": {"other": sdk.StatePaused},
		"trade state":     {"waited": sdk.StateBuying},
		"starting":        {"waited": sdk.StateStarting},
		"unknown state":   {"waited": "sleeping"},
	} {
		spec := probeSpec(nil, &calls, func(s *sdk.Spec, _ *sdk.Parts) { s.States = states })
		if spec.Validate() == nil {
			t.Errorf("%s: spec accepted", name)
		}
	}
	ok := probeSpec(nil, &calls, func(s *sdk.Spec, _ *sdk.Parts) {
		s.States = map[sdk.Code]sdk.State{"waited": sdk.StateParked, sdk.CodeWindow: sdk.StatePaused}
	})
	if err := ok.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestFormatSeconds(t *testing.T) {
	for s, want := range map[int64]string{
		59: "59 seconds", 60: "60 seconds", 120: "2 minutes", 3600: "1 hour", 5400: "1 hour 30 minutes",
		3660: "1 hour 1 minute", 7260: "2 hours 1 minute", 9000: "2 hours 30 minutes", 7200: "2 hours", 86400: "24 hours",
		172800: "2 days",
	} {
		if got := sdk.FormatField(sdk.Field{Key: "d", Kind: sdk.KindSeconds, Int: s}); got != want {
			t.Errorf("%d s = %q, want %q", s, got, want)
		}
	}
}
