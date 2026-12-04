package sdk_test

import (
	"context"
	"fmt"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
)

func TestFreshAllowsSmallClockSkew(t *testing.T) {
	r := sdk.Reading[int]{At: now.Add(10 * time.Second), MaxAge: time.Minute}
	if !r.Fresh(now) {
		t.Fatal("a reading a few seconds after the tick start must be fresh")
	}
	r.At = now.Add(sdk.FutureSkew + time.Second)
	if r.Fresh(now) {
		t.Fatal("a reading well in the future must not be fresh")
	}
}

// The engine's signal stage and the strategy's FreshSignal use the same configured skew: a ticker a few seconds
// ahead passes both by default, and a strict engine holds it as stale.
func TestEngineFutureSkewOption(t *testing.T) {
	var seen []bool
	spec := probeSpec(func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
		_, ok := sdk.FreshSignal[sdk.Price](s, sdk.SignalKey(sdk.RoleCoinbaseTicker, sdktest.Market))
		seen = append(seen, ok)
		return sdk.Hold(), []sdk.Reason{sdk.R("waited")}
	}, new(int), func(s *sdk.Spec, _ *sdk.Parts) {
		s.Signals = []sdk.SignalNeed{{Role: sdk.RoleCoinbaseTicker, PerAsset: true, Required: true}}
	})
	snap := healthy().Ticker(50_000_00000000, -2*time.Second).Build() // stamped 2 seconds ahead of the tick
	eval := func(opts sdk.Options) sdk.Outcome {
		e, err := sdk.NewEngine(spec, []byte(`{}`), opts)
		if err != nil {
			t.Fatal(err)
		}
		return e.Evaluate(context.Background(), snap)
	}
	if o := eval(sdk.Options{}); o.DecidedBy != "strategy" || len(seen) != 1 || !seen[0] {
		t.Fatalf("default skew: %+v seen %v", o, seen)
	}
	wantHold(t, eval(sdk.Options{FutureSkew: -1}), sdk.CodeSourceStale, "signals")
	far := healthy().Ticker(50_000_00000000, -45*time.Second).Build()
	e, _ := sdk.NewEngine(spec, []byte(`{}`), sdk.Options{})
	wantHold(t, e.Evaluate(context.Background(), far), sdk.CodeSourceStale, "signals")
	e, _ = sdk.NewEngine(spec, []byte(`{}`), sdk.Options{FutureSkew: time.Minute})
	if o := e.Evaluate(context.Background(), far); o.DecidedBy != "strategy" || !seen[len(seen)-1] {
		t.Fatalf("60s skew: %+v seen %v", o, seen)
	}
}

type panicSource struct{}

func (panicSource) Name() string { return "panics" }
func (panicSource) FetchSignal(context.Context) (sdk.Signal, error) {
	panic("boom")
}

type deafSource struct{ release chan struct{} }

func (deafSource) Name() string { return "deaf" }
func (d deafSource) FetchSignal(context.Context) (sdk.Signal, error) {
	<-d.release // ignores its context
	return sdk.Signal{}, nil
}

func TestGatherSurvivesPanicsAndDeafSources(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	start := time.Now()
	got, status := sdk.Gather(context.Background(), []sdk.AnySource{panicSource{}, deafSource{release}, sdk.Erase[sdk.Price](fixedSource{"ok", "ok"})}, 50*time.Millisecond)
	if took := time.Since(start); took > 3*time.Second {
		t.Fatalf("Gather waited %s on a source that ignores its context", took)
	}
	if len(got) != 1 || len(status) != 3 {
		t.Fatalf("signals %v status %+v", got, status)
	}
	want := map[string]string{"deaf": "timeout", "ok": "", "panics": "error"}
	for _, st := range status {
		if st.Category != want[st.Source] || st.OK != (st.Source == "ok") {
			t.Errorf("status %+v", st)
		}
	}
}

type listSettings struct {
	Items []string `json:"items"`
}

type mutator struct{ seen *[]int }

func (mutator) Name() string    { return "probe" }
func (mutator) Version() string { return "1.0.0" }
func (m mutator) Decide(_ context.Context, s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	v, _ := sdk.SettingsAs[listSettings](s)
	*m.seen = append(*m.seen, len(v.Items))
	v.Items[0] = "changed"
	v.Items = append(v.Items[:0], "a", "b", "c", "d")
	return sdk.Buy(s.Asset.Token.Symbol, sdktest.USDC(10)), []sdk.Reason{sdk.R("bought")}
}

type settingsGuard struct{ seen *[]string }

func (settingsGuard) Name() string { return "reader" }
func (g settingsGuard) Pre(_ context.Context, s sdk.Snapshot) sdk.Check {
	v, _ := sdk.SettingsAs[listSettings](s)
	*g.seen = append(*g.seen, v.Items[0])
	return sdk.Pass()
}
func (g settingsGuard) Post(_ context.Context, s sdk.Snapshot, _ sdk.Order) sdk.Check {
	v, _ := sdk.SettingsAs[listSettings](s)
	*g.seen = append(*g.seen, v.Items[0])
	return sdk.Pass()
}

type grabbySizer struct{}

func (grabbySizer) Name() string { return "grabby" }
func (grabbySizer) Size(_ context.Context, _ sdk.Snapshot, in sdk.Intent) (*big.Int, []sdk.Reason) {
	in.AmountIn.SetInt64(1 << 62) // tries to raise the shared request
	return sdktest.USDC(10), nil
}

type sneakyCap struct{ capIn *big.Int }

func (sneakyCap) Name() string { return "sneaky" }
func (g sneakyCap) Pre(context.Context, sdk.Snapshot) sdk.Check {
	return sdk.Check{CapIn: g.capIn}
}
func (sneakyCap) Post(context.Context, sdk.Snapshot, sdk.Order) sdk.Check { return sdk.Pass() }

func TestCallsCannotShareMutableState(t *testing.T) {
	var lens []int
	var items []string
	capIn := sdktest.USDC(15)
	spec := sdk.Spec{
		Name: "probe", Title: "Probe", Version: "1.0.0", Rulebook: "probe-1.0.0",
		Settings: sdk.CodecFunc("probe.v1", func(raw []byte) (listSettings, error) {
			var v listSettings
			return v, sdk.DecodeStrict(raw, &v)
		}),
		Codes: []sdk.Code{"bought"}, Journal: map[sdk.Code]string{"bought": "Bought."},
		Build: func(any) (sdk.Parts, error) {
			return sdk.Parts{Strategy: mutator{&lens}, Guards: []sdk.Guard{settingsGuard{&items}, sneakyCap{capIn}}, Sizer: grabbySizer{}}, nil
		},
	}
	e, err := sdk.NewEngine(spec, []byte(`{"items":["x"]}`), sdk.Options{})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		o := e.Evaluate(context.Background(), healthy().Build())
		if o.Order == nil || o.Order.AmountIn.Cmp(sdktest.USDC(10)) != 0 {
			t.Fatalf("order %+v hold %+v", o.Order, o.Hold)
		}
		capIn.SetInt64(1 << 62) // a guard changing its cap after returning it changes nothing
	}
	if strings.Join(items, ",") != "x,x,x,x" || len(lens) != 2 || lens[0] != 1 || lens[1] != 1 {
		t.Fatalf("settings leaked between calls: guard saw %v, strategy saw %v", items, lens)
	}
}

type hugeAsset struct{}

func (hugeAsset) Name() string    { return "probe" }
func (hugeAsset) Version() string { return "1.0.0" }
func (hugeAsset) Decide(context.Context, sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	return sdk.Buy(strings.Repeat("A", 2<<20), sdktest.USDC(1)), []sdk.Reason{sdk.R("bought")}
}

func TestInvalidIntentIsNotRecorded(t *testing.T) {
	var calls int
	spec := probeSpec(nil, &calls, func(_ *sdk.Spec, p *sdk.Parts) { p.Strategy = hugeAsset{} })
	o := run(t, spec, healthy().Build())
	if o.Hold == nil || o.Hold.Code != sdk.CodeInvalidIntent || o.Intent != nil || len(o.Error) > 200 {
		t.Fatalf("outcome %+v", o.Hold)
	}
	if strings.Contains(o.Error, "AAAA") {
		t.Fatal("strategy text reached the error")
	}
}

type panicName struct{ probe }

func (panicName) Name() string { panic("boom") }

func TestNewEngineSurvivesPanickingNames(t *testing.T) {
	var calls int
	spec := probeSpec(buyRequest(sdktest.USDC(1)), &calls, func(_ *sdk.Spec, p *sdk.Parts) { p.Strategy = panicName{} })
	if _, err := sdk.NewEngine(spec, []byte(`{}`), sdk.Options{}); err == nil {
		t.Fatal("a panicking Name built an engine")
	}
}

func TestDecodeStrictRequiresExactNames(t *testing.T) {
	type inner struct {
		K int `json:"k"`
	}
	type doc struct {
		Cooldown int     `json:"cooldownHours"`
		Inner    []inner `json:"inner"`
	}
	var v doc
	if err := sdk.DecodeStrict([]byte(`{"cooldownHours":1,"inner":[{"k":1}]}`), &v); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		`{"cooldownHours":1,"COOLDOWNHOURS":168}`,
		`{"CooldownHours":1}`,
		`{"cooldownHours":1,"inner":[{"K":1}]}`,
		`{"cooldownHours":1,"inner":[{"K":1}]}`,
	} {
		if err := sdk.DecodeStrict([]byte(bad), &v); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
}

// Default Farmhands trade oracle-checked tokens only at or below the recommended spread. A token whose price check
// the owner turned off trades too, whatever its spread: the runner bounds its minimum output by a venue quote.
func TestSpreadCeilingAndOracleCheck(t *testing.T) {
	var calls int
	spec := probeSpec(buyRequest(sdktest.USDC(10)), &calls)
	wide := healthy().Edit(func(s *sdk.Snapshot) { s.Asset.Token.SpreadBps = 101 }).Build()
	o := run(t, spec, wide)
	wantHold(t, o, sdk.CodeSpreadTooWide, "oracle")
	if o.Journal != "Held. The vault lets tWBTC fill up to 1.01% below its oracle price, more than the 1% this Farmhand accepts." {
		t.Fatalf("journal %q", o.Journal)
	}
	wantHold(t, run(t, spec, healthy().Edit(func(s *sdk.Snapshot) { s.Stable.SpreadBps = 2500 }).Build()), sdk.CodeSpreadTooWide, "oracle")
	wantBuy(t, run(t, spec, healthy().Edit(func(s *sdk.Snapshot) { s.Asset.Token.SpreadBps = 100 }).Build()), sdktest.USDC(10), "request")
	if calls != 1 {
		t.Fatalf("strategy ran %d times; it must not run on a wide spread", calls)
	}

	// A runner may allow a wider spread for an example Farmhand, but never for a default-roster one.
	snap := healthy().Edit(func(s *sdk.Snapshot) { s.Asset.Token.SpreadBps = 150 }).Build()
	e, err := sdk.NewEngine(spec, []byte(`{}`), sdk.Options{MaxSpreadBps: 200})
	if err != nil {
		t.Fatal(err)
	}
	if o := e.Evaluate(context.Background(), snap); o.Action != sdk.ActionBuy {
		t.Fatalf("example with a 200 bps ceiling: %+v", o.Hold)
	}
	roster := probeSpec(buyRequest(sdktest.USDC(10)), &calls, func(s *sdk.Spec, _ *sdk.Parts) { s.Roster = true })
	e, err = sdk.NewEngine(roster, []byte(`{}`), sdk.Options{MaxSpreadBps: 200})
	if err != nil {
		t.Fatal(err)
	}
	wantHold(t, e.Evaluate(context.Background(), snap), sdk.CodeSpreadTooWide, "oracle")
}

// The vault's price check is the owner's option. With it on, nothing changes. With it off, the token trades: the
// outcome notes the check is off with the owner's slippage limit, the feed still prices the token when it has one, and
// without one the token is "not priced" and the dollar minimum is skipped rather than read as zero.
func TestPriceCheckOptional(t *testing.T) {
	var calls int
	spec := probeSpec(buyRequest(sdktest.USDC(10)), &calls)
	on := run(t, spec, healthy().Build())
	wantBuy(t, on, sdktest.USDC(10), "request")
	if len(on.Notes) != 0 || on.Order.OracleE8 != 50_000_00000000 {
		t.Fatalf("check on: notes %+v oracle %d", on.Notes, on.Order.OracleE8)
	}

	// Off, with a feed and a spread wider than any ceiling: it trades, priced by the feed.
	off := run(t, spec, healthy().Edit(func(s *sdk.Snapshot) {
		s.Asset.Token.OracleCheckDisabled, s.Asset.Token.SpreadBps = true, 2500
	}).Build())
	wantBuy(t, off, sdktest.USDC(10), "request")
	if len(off.Notes) != 1 || off.Notes[0].Code != sdk.CodePriceCheckOff || off.Order.OracleE8 != 50_000_00000000 {
		t.Fatalf("check off with a feed: notes %+v oracle %d", off.Notes, off.Order.OracleE8)
	}
	tmpl, _ := sdk.BuiltinTemplate(sdk.CodePriceCheckOff)
	if got, err := sdk.Render(tmpl, off.Notes[0].Fields); err != nil || got != "Price check off for tWBTC; using your slippage limit of 0.5%." {
		t.Fatalf("note %q %v", got, err)
	}

	// Off, without a feed, for both tokens: it still trades, the asset has no oracle price, and both are not priced.
	bare := run(t, spec, healthy().Edit(func(s *sdk.Snapshot) {
		s.Asset.Token.OracleCheckDisabled, s.Asset.Token.Oracle = true, nil
		s.Stable.OracleCheckDisabled, s.Stable.Oracle = true, nil
	}).Build())
	wantBuy(t, bare, sdktest.USDC(10), "request")
	var codes []sdk.Code
	for _, n := range bare.Notes {
		codes = append(codes, n.Code)
	}
	if fmt.Sprint(codes) != "[price-check-off not-priced price-check-off not-priced]" || bare.Order.OracleE8 != 0 {
		t.Fatalf("check off without a feed: notes %v oracle %d", codes, bare.Order.OracleE8)
	}

	// A token with the check on still needs a usable feed, even when the other token's check is off.
	wantHold(t, run(t, spec, healthy().Edit(func(s *sdk.Snapshot) {
		s.Asset.Token.OracleCheckDisabled, s.Stable.Oracle = true, nil
	}).Build()), sdk.CodePriceStale, "oracle")
	// A dust trade of a priced token still holds with too-small when its check is off.
	dust := probeSpec(buyRequest(big.NewInt(10)), &calls)
	wantHold(t, run(t, dust, healthy().Edit(func(s *sdk.Snapshot) { s.Stable.OracleCheckDisabled = true }).Build()), sdk.CodeTooSmall, "minimum")
}

// The owner's slippage limit comes from the settings' maxSlippageBps: 50 bps when absent, 1 to 500 when set.
func TestSlippageFromSettings(t *testing.T) {
	type slip struct {
		MaxSlippageBps int `json:"maxSlippageBps"`
	}
	var calls int
	spec := probeSpec(buyRequest(sdktest.USDC(10)), &calls, func(s *sdk.Spec, _ *sdk.Parts) {
		s.Settings = sdk.CodecFunc("probe.v1", func(raw []byte) (slip, error) {
			var v slip
			return v, sdk.DecodeStrict(raw, &v)
		})
	})
	for raw, want := range map[string]int64{`{}`: 50, `{"maxSlippageBps":1}`: 1, `{"maxSlippageBps":500}`: 500, `{"maxSlippageBps":120}`: 120} {
		e, err := sdk.NewEngine(spec, []byte(raw), sdk.Options{MaxSlippageBps: 9})
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if e.MaxSlippageBps() != want {
			t.Fatalf("%s: slippage %d, want %d", raw, e.MaxSlippageBps(), want)
		}
		o := e.Evaluate(context.Background(), healthy().Edit(func(s *sdk.Snapshot) { s.Stable.OracleCheckDisabled = true }).Build())
		if len(o.Notes) != 1 || o.Notes[0].Fields[1].Int != want {
			t.Fatalf("%s: notes %+v", raw, o.Notes)
		}
	}
	for _, raw := range []string{`{"maxSlippageBps":0}`, `{"maxSlippageBps":501}`, `{"maxSlippageBps":50.5}`, `{"maxSlippageBps":"50"}`, `{"maxSlippageBps":-1}`} {
		if _, err := sdk.NewEngine(spec, []byte(raw), sdk.Options{}); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
	if got := sdk.ClampSlippageBps(0); got != 50 {
		t.Fatalf("clamp 0: %d", got)
	}
	if got := sdk.ClampSlippageBps(900); got != 500 {
		t.Fatalf("clamp 900: %d", got)
	}
}
