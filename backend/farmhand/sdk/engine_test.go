package sdk_test

import (
	"context"
	"encoding/json"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
)

var now = time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

// probe is a test strategy whose answer each test sets.
type probe struct {
	decide func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason)
	calls  *int
}

func (p probe) Name() string    { return "probe" }
func (p probe) Version() string { return "1.0.0" }
func (p probe) Decide(_ context.Context, s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	*p.calls++
	return p.decide(s)
}

type emptySettings struct{}

func probeSpec(decide func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason), calls *int, edit ...func(*sdk.Spec, *sdk.Parts)) sdk.Spec {
	spec := sdk.Spec{
		Name: "probe", Title: "Probe", Version: "1.0.0", Rulebook: "probe-1.0.0",
		Settings: sdk.CodecFunc("probe.v1", func(raw []byte) (emptySettings, error) {
			var v emptySettings
			return v, sdk.DecodeStrict(raw, &v)
		}),
		Codes:   []sdk.Code{"bought", "waited", "capped", "nope"},
		Journal: map[sdk.Code]string{"bought": "Bought {amount} of {asset}.", "waited": "Waited.", "capped": "Capped.", "nope": "Vetoed."},
	}
	parts := sdk.Parts{Strategy: probe{decide: decide, calls: calls}}
	for _, e := range edit {
		e(&spec, &parts)
	}
	spec.Build = func(any) (sdk.Parts, error) { return parts, nil }
	return spec
}

func buyRequest(amount *big.Int) func(sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	return func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
		return sdk.Buy(s.Asset.Token.Symbol, amount), []sdk.Reason{sdk.R("bought")}
	}
}

func run(t *testing.T, spec sdk.Spec, snap sdk.Snapshot) sdk.Outcome {
	t.Helper()
	return sdktest.Evaluate(t, spec, `{}`, snap)
}

func healthy() *sdktest.Builder { return sdktest.New(now, 50_000_00000000) }

func wantHold(t *testing.T, o sdk.Outcome, code sdk.Code, by string) {
	t.Helper()
	if o.Action != sdk.ActionHold || o.Hold == nil || o.Hold.Code != code || o.DecidedBy != by || o.Order != nil {
		t.Fatalf("want hold %s by %s, got %+v (hold %+v)", code, by, o, o.Hold)
	}
}

func wantBuy(t *testing.T, o sdk.Outcome, amount *big.Int, limitedBy string) {
	t.Helper()
	if o.Action != sdk.ActionBuy || o.Order == nil || o.Order.AmountIn.Cmp(amount) != 0 || o.Order.LimitedBy != limitedBy {
		t.Fatalf("want buy %s limited by %s, got %+v order %+v hold %+v", amount, limitedBy, o, o.Order, o.Hold)
	}
}

// The core invariant: a strategy that requests more than the permit allows is clamped to the cap, or holds when its
// spec asks for that. No path lets the request through.
func TestOverCapRequestIsClampedOrHeld(t *testing.T) {
	huge, _ := new(big.Int).SetString("1000000000000000000000000", 10)
	var calls int
	o := run(t, probeSpec(buyRequest(huge), &calls), healthy().Build())
	wantBuy(t, o, sdktest.USDC(20), "per-trade-cap")
	if o.Order.Requested.Cmp(huge) != 0 {
		t.Fatalf("requested = %s", o.Order.Requested)
	}
	if o.Journal != "Bought 20 tUSDC of tWBTC." {
		t.Fatalf("journal = %q", o.Journal)
	}

	o = run(t, probeSpec(buyRequest(huge), &calls), healthy().Grant(func(g *sdk.Grant) { g.Remaining = sdktest.USDC(7) }).Build())
	wantBuy(t, o, sdktest.USDC(7), "budget")

	o = run(t, probeSpec(buyRequest(huge), &calls), healthy().StableBalance(sdktest.USDC(3)).Build())
	wantBuy(t, o, sdktest.USDC(3), "balance")

	holdSpec := probeSpec(buyRequest(sdktest.USDC(21)), &calls, func(s *sdk.Spec, _ *sdk.Parts) { s.OverCap = sdk.OverCapHold })
	wantHold(t, run(t, holdSpec, healthy().Build()), sdk.CodeOverCap, "clamp")

	holdSpec = probeSpec(buyRequest(sdktest.USDC(20)), &calls, func(s *sdk.Spec, _ *sdk.Parts) { s.OverCap = sdk.OverCapHold })
	wantBuy(t, run(t, holdSpec, healthy().Build()), sdktest.USDC(20), "request")
}

type capGuard struct {
	name      string
	pre, post *big.Int
	veto      *sdk.Reason
	panicPre  bool
}

func (g capGuard) Name() string { return g.name }
func (g capGuard) Pre(context.Context, sdk.Snapshot) sdk.Check {
	if g.panicPre {
		panic("boom")
	}
	if g.veto != nil {
		return sdk.Veto(*g.veto)
	}
	if g.pre != nil {
		return sdk.Cap(g.pre, sdk.R("capped"))
	}
	return sdk.Pass()
}
func (g capGuard) Post(_ context.Context, _ sdk.Snapshot, o sdk.Order) sdk.Check {
	if g.post != nil {
		return sdk.Cap(g.post, sdk.R("capped"))
	}
	return sdk.Pass()
}

type bigSizer struct{ v *big.Int }

func (s bigSizer) Name() string { return "big" }
func (s bigSizer) Size(context.Context, sdk.Snapshot, sdk.Intent) (*big.Int, []sdk.Reason) {
	return s.v, nil
}

func TestGuardsAndSizersOnlyLower(t *testing.T) {
	var calls int
	withGuard := func(g capGuard) sdk.Spec {
		return probeSpec(buyRequest(sdktest.USDC(10)), &calls, func(_ *sdk.Spec, p *sdk.Parts) { p.Guards = []sdk.Guard{g} })
	}
	// A cap above the request, or a post cap above the size, changes nothing.
	wantBuy(t, run(t, withGuard(capGuard{name: "loose", pre: sdktest.USDC(1_000_000)}), healthy().Build()), sdktest.USDC(10), "request")
	wantBuy(t, run(t, withGuard(capGuard{name: "loose", post: sdktest.USDC(1_000_000)}), healthy().Build()), sdktest.USDC(10), "request")
	// Lower caps apply.
	wantBuy(t, run(t, withGuard(capGuard{name: "tight", pre: sdktest.USDC(4)}), healthy().Build()), sdktest.USDC(4), "guard:tight")
	wantBuy(t, run(t, withGuard(capGuard{name: "tight", post: sdktest.USDC(5)}), healthy().Build()), sdktest.USDC(5), "guard:tight")
	// A zero cap or a veto holds.
	wantHold(t, run(t, withGuard(capGuard{name: "zero", pre: new(big.Int)}), healthy().Build()), sdk.CodeTooSmall, "guard:zero")
	veto := sdk.R("nope")
	calls = 0
	wantHold(t, run(t, withGuard(capGuard{name: "v", veto: &veto}), healthy().Build()), "nope", "guard:v")
	if calls != 0 {
		t.Fatal("a pre-guard veto must stop the tick before the strategy runs")
	}
	bad := sdk.R("Free text is not a code")
	wantHold(t, run(t, withGuard(capGuard{name: "v", veto: &bad}), healthy().Build()), sdk.CodeInvalidIntent, "guard:v")
	wantHold(t, run(t, withGuard(capGuard{name: "p", panicPre: true}), healthy().Build()), sdk.CodeStrategyError, "guard:p")

	// A sizer above the request is ignored; below it applies.
	sized := func(v *big.Int) sdk.Spec {
		return probeSpec(buyRequest(sdktest.USDC(10)), &calls, func(_ *sdk.Spec, p *sdk.Parts) { p.Sizer = bigSizer{v} })
	}
	wantBuy(t, run(t, sized(sdktest.USDC(500)), healthy().Build()), sdktest.USDC(10), "request")
	wantBuy(t, run(t, sized(sdktest.USDC(6)), healthy().Build()), sdktest.USDC(6), "sizer")
	wantHold(t, run(t, sized(nil), healthy().Build()), sdk.CodeTooSmall, "sizer")
}

func TestPermitOracleAndSignalsRunFirst(t *testing.T) {
	cases := []struct {
		name string
		b    *sdktest.Builder
		code sdk.Code
		by   string
	}{
		{"revoked", healthy().Grant(func(g *sdk.Grant) { g.Revoked = true }), sdk.CodePermitExpired, "permit"},
		{"expired", healthy().Grant(func(g *sdk.Grant) { g.Expiry = now }), sdk.CodePermitExpired, "permit"},
		{"adapter off", healthy().Grant(func(g *sdk.Grant) { g.AdapterEnabled = false }), sdk.CodePermitExpired, "permit"},
		{"no grant", healthy().Edit(func(s *sdk.Snapshot) { s.Asset.Buy = nil }), sdk.CodeNoPermit, "permit"},
		{"budget", healthy().Grant(func(g *sdk.Grant) { g.Remaining = new(big.Int) }), sdk.CodeBudgetSpent, "permit"},
		{"window", healthy().Grant(func(g *sdk.Grant) { g.Window.Remaining = 0 }), sdk.CodeWindow, "permit"},
		{"oracle", healthy().Oracle(func(o *sdk.OraclePrice) { o.Usable = false }), sdk.CodePriceStale, "oracle"},
		{"no time", healthy().Edit(func(s *sdk.Snapshot) { s.Now = time.Time{} }), sdk.CodeConfigError, "input"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var calls int
			wantHold(t, run(t, probeSpec(buyRequest(sdktest.USDC(10)), &calls), c.b.Build()), c.code, c.by)
			if calls != 0 {
				t.Fatal("strategy ran after a failed runner check")
			}
		})
	}

	var calls int
	withSignal := probeSpec(buyRequest(sdktest.USDC(10)), &calls, func(s *sdk.Spec, _ *sdk.Parts) {
		s.Signals = []sdk.SignalNeed{{Role: sdk.RoleCoinbaseTicker, PerAsset: true, Required: true}}
	})
	o := run(t, withSignal, healthy().Build())
	wantHold(t, o, sdk.CodeSourceStale, "signals")
	if f, _ := o.Hold.Field("source"); f.Text != "coinbase.ticker/BTC-USD" {
		t.Fatalf("source field = %+v", f)
	}
	if o.Journal != "Held. Price data from coinbase.ticker/BTC-USD is missing or out of date." {
		t.Fatalf("journal = %q", o.Journal)
	}
	wantHold(t, run(t, withSignal, healthy().Ticker(50_000_00000000, 6*time.Minute).Build()), sdk.CodeSourceStale, "signals")
	wantHold(t, run(t, withSignal, healthy().Ticker(50_000_00000000, -time.Minute).Build()), sdk.CodeSourceStale, "signals")
	if calls != 0 {
		t.Fatal("strategy ran with a stale required signal")
	}
	wantBuy(t, run(t, withSignal, healthy().Ticker(50_000_00000000, time.Minute).Build()), sdktest.USDC(10), "request")
}

func TestMisbehavingStrategiesHold(t *testing.T) {
	var calls int
	cases := []struct {
		name   string
		decide func(sdk.Snapshot) (sdk.Intent, []sdk.Reason)
		code   sdk.Code
		by     string
	}{
		{"panic", func(sdk.Snapshot) (sdk.Intent, []sdk.Reason) { panic("boom") }, sdk.CodeStrategyError, "strategy"},
		{"no reason", func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
			return sdk.Buy(s.Asset.Token.Symbol, sdktest.USDC(1)), nil
		}, sdk.CodeInvalidIntent, "intent"},
		{"free text", func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
			return sdk.Hold(), []sdk.Reason{sdk.R("BTC looks cheap, buy now!")}
		}, sdk.CodeInvalidIntent, "intent"},
		{"free text field", func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
			return sdk.Hold(), []sdk.Reason{sdk.R("waited", sdk.Name("why", "see https://example.com"))}
		}, sdk.CodeInvalidIntent, "intent"},
		{"other asset", func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
			return sdk.Buy("ETH", sdktest.USDC(1)), []sdk.Reason{sdk.R("bought")}
		}, sdk.CodeInvalidIntent, "intent"},
		{"zero size", func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
			return sdk.Buy(s.Asset.Token.Symbol, new(big.Int)), []sdk.Reason{sdk.R("bought")}
		}, sdk.CodeInvalidIntent, "intent"},
		{"sell from buy-only", func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
			return sdk.Sell(s.Asset.Token.Symbol, big.NewInt(1000)), []sdk.Reason{sdk.R("bought")}
		}, sdk.CodeInvalidIntent, "intent"},
		{"unknown action", func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
			return sdk.Intent{Action: "borrow", Asset: s.Asset.Token.Symbol, AmountIn: big.NewInt(1)}, []sdk.Reason{sdk.R("bought")}
		}, sdk.CodeInvalidIntent, "intent"},
		{"tiny", buyRequest(big.NewInt(500_000)), sdk.CodeTooSmall, "minimum"},
		{"hold", func(sdk.Snapshot) (sdk.Intent, []sdk.Reason) { return sdk.Hold(), []sdk.Reason{sdk.R("waited")} }, "waited", "strategy"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			wantHold(t, run(t, probeSpec(c.decide, &calls), healthy().AssetBalance(big.NewInt(1e8)).Build()), c.code, c.by)
		})
	}
}

func TestStrategyCannotChangeWhatTheRunnerReads(t *testing.T) {
	var calls int
	spec := probeSpec(func(s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
		// Try to widen the permit and the balance through the snapshot.
		s.Asset.Buy.MaxPerTrade.SetInt64(1 << 62)
		s.Asset.Buy.Remaining.SetInt64(1 << 62)
		s.Stable.Balance.SetInt64(1 << 62)
		return sdk.Buy(s.Asset.Token.Symbol, big.NewInt(1<<60)), []sdk.Reason{sdk.R("bought")}
	}, &calls)
	snap := healthy().Build()
	o := run(t, spec, snap)
	wantBuy(t, o, sdktest.USDC(20), "per-trade-cap")
	if snap.Asset.Buy.MaxPerTrade.Cmp(sdktest.USDC(20)) != 0 || snap.Stable.Balance.Cmp(sdktest.USDC(1000)) != 0 {
		t.Fatal("the strategy changed the caller's snapshot")
	}
}

func TestSpecValidation(t *testing.T) {
	var calls int
	base := func() sdk.Spec { return probeSpec(buyRequest(sdktest.USDC(1)), &calls) }
	if err := base().Validate(); err != nil {
		t.Fatal(err)
	}
	bad := map[string]func(*sdk.Spec){
		"parentheses":      func(s *sdk.Spec) { s.Journal["waited"] = "Waited (a bit)." },
		"em dash":          func(s *sdk.Spec) { s.Journal["waited"] = "Waited — a bit." },
		"en dash":          func(s *sdk.Spec) { s.Journal["waited"] = "Waited – a bit." },
		"missing template": func(s *sdk.Spec) { delete(s.Journal, "waited") },
		"undeclared":       func(s *sdk.Spec) { s.Journal["other"] = "Other." },
		"bad placeholder":  func(s *sdk.Spec) { s.Journal["waited"] = "Waited {not a key}." },
		"bad name":         func(s *sdk.Spec) { s.Name = "Probe" },
		"bad version":      func(s *sdk.Spec) { s.Version = "v1" },
		"bad rulebook":     func(s *sdk.Spec) { s.Rulebook = "probe" },
		"no settings":      func(s *sdk.Spec) { s.Settings = nil },
		"bad role":         func(s *sdk.Spec) { s.Signals = []sdk.SignalNeed{{Role: "Coinbase Ticker"}} },
		"over-cap":         func(s *sdk.Spec) { s.OverCap = "raise" },
	}
	for name, edit := range bad {
		s := base()
		s.Journal = map[sdk.Code]string{}
		for k, v := range base().Journal {
			s.Journal[k] = v
		}
		edit(&s)
		if s.Validate() == nil {
			t.Errorf("%s: spec accepted", name)
		}
	}
}

func TestRegister(t *testing.T) {
	var calls int
	spec := probeSpec(buyRequest(sdktest.USDC(1)), &calls)
	spec.Name = "probe-registered"
	sdk.Register(spec)
	if _, ok := sdk.Lookup("probe-registered"); !ok {
		t.Fatal("not registered")
	}
	defer func() {
		if recover() == nil {
			t.Fatal("duplicate registration did not panic")
		}
	}()
	sdk.Register(spec)
}

func TestRender(t *testing.T) {
	got, err := sdk.Render("Bought {amount} of {asset}. {asset} dropped {drop} in 24 hours, from {ref} after {wait}.", []sdk.Field{
		sdk.Amount("amount", sdktest.USDC(20), 6, "USDC"), sdk.Symbol("asset", "BTC"), sdk.Bps("drop", 410),
		sdk.PriceE8("ref", 5_234_567_00000000/100), sdk.Seconds("wait", 6*time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := "Bought 20 USDC of BTC. BTC dropped 4.1% in 24 hours, from $52,345.67 after 6 hours."; got != want {
		t.Fatalf("got %q", got)
	}
	if _, err := sdk.Render("Needs {missing}.", nil); err == nil {
		t.Fatal("missing field rendered")
	}
}

func TestDecodeStrict(t *testing.T) {
	type doc struct {
		A int            `json:"a"`
		B map[string]int `json:"b"`
	}
	var v doc
	if err := sdk.DecodeStrict([]byte(`{"a":1,"b":{"x":2}}`), &v); err != nil || v.A != 1 {
		t.Fatalf("valid: %v", err)
	}
	for _, in := range []string{`{"a":1,"a":2}`, `{"a":1,"b":{"x":1,"x":2}}`, `{"a":1,"c":2}`, `{"a":1} {}`, "\xef\xbb\xbf{\"a\":1}", `[`} {
		if err := sdk.DecodeStrict([]byte(in), &v); err == nil {
			t.Errorf("accepted %q", in)
		}
	}
}

func TestParseE8(t *testing.T) {
	good := map[string]int64{"50286.18": 5_028_618_000_000, "1": 100_000_000, "0.000000019": 1, "0.5": 50_000_000}
	for in, want := range good {
		if got, err := sdk.ParseE8(in); err != nil || got != want {
			t.Errorf("%s: %d %v", in, got, err)
		}
	}
	for _, in := range []string{"", "-1", "+1", "1e5", "01", "1.", ".5", " 1", "1,000", "NaN", "99999999999999999999"} {
		if _, err := sdk.ParseE8(in); err == nil {
			t.Errorf("accepted %q", in)
		}
	}
	if g := sdk.GapBps(102, 100); g != 200 {
		t.Fatal(g)
	}
	if d := sdk.DropBps(96, 100); d != 400 {
		t.Fatal(d)
	}
}

type slowSource struct{ name string }

func (s slowSource) Name() string { return s.name }
func (s slowSource) Fetch(ctx context.Context) (sdk.Reading[sdk.Price], error) {
	<-ctx.Done()
	return sdk.Reading[sdk.Price]{}, ctx.Err()
}

type fixedSource struct{ name, report string }

func (s fixedSource) Name() string { return s.name }
func (s fixedSource) Fetch(context.Context) (sdk.Reading[sdk.Price], error) {
	return sdk.Reading[sdk.Price]{Source: s.report, At: now, MaxAge: time.Minute, Value: sdk.Price{PriceE8: 1}}, nil
}

func TestGather(t *testing.T) {
	got, status := sdk.Gather(context.Background(), []sdk.AnySource{
		sdk.Erase[sdk.Price](slowSource{"slow"}), sdk.Erase[sdk.Price](fixedSource{"ok", "ok"}),
		sdk.Erase[sdk.Price](fixedSource{"liar", "someone-else"}),
	}, 50*time.Millisecond)
	if len(got) != 1 || got["ok"].Value.(sdk.Price).PriceE8 != 1 {
		t.Fatalf("signals = %+v", got)
	}
	b, _ := json.Marshal(status)
	if want := `[{"source":"liar","ok":false,"category":"error"},{"source":"ok","ok":true},{"source":"slow","ok":false,"category":"timeout"}]`; string(b) != want {
		t.Fatalf("status = %s", b)
	}
	snap := sdk.Snapshot{Now: now, Signals: got}
	if r, ok := sdk.FreshSignal[sdk.Price](snap, "ok"); !ok || r.Value.PriceE8 != 1 {
		t.Fatal("typed read failed")
	}
	if _, ok := sdk.SignalAs[sdk.Candles](snap, "ok"); ok {
		t.Fatal("wrong type read succeeded")
	}
}

func TestBookPnL(t *testing.T) {
	b := sdk.Book{Trades: []sdk.Trade{
		{Time: now, Side: sdk.ActionBuy, Asset: "tWBTC", Amount: sdktest.USDC(100), Out: big.NewInt(200_000)},
		{Time: now, Side: sdk.ActionBuy, Asset: "tWBTC", Amount: sdktest.USDC(100), Out: big.NewInt(250_000)},
	}}
	snap := healthy().Build()
	p := b.PnL(snap.Asset, snap.Stable, 50_000_00000000)
	// 0.0045 BTC at 50,000 = 225 USD; spent 200.
	if p.ValueE8 != 225_00000000 || p.ResultE8 != 25_00000000 {
		t.Fatalf("pnl = %+v", p)
	}
	if n := b.CountSince("tWBTC", sdk.ActionBuy, now); n != 2 {
		t.Fatal(n)
	}
	if !strings.Contains(sdk.FormatE8(-1_234_567_89000000), "-$1,234,567.89") {
		t.Fatal(sdk.FormatE8(-1_234_567_89000000))
	}
}

// Signals the built parts add are fetched and checked like the spec's own; a role listed by both is refused.
func TestPartsSignals(t *testing.T) {
	var calls int
	ticker := sdk.SignalNeed{Role: sdk.RoleCoinbaseTicker, PerAsset: true, Required: true}
	fromParts := probeSpec(buyRequest(sdktest.USDC(10)), &calls, func(_ *sdk.Spec, p *sdk.Parts) {
		p.Signals = []sdk.SignalNeed{ticker}
	})
	eng, err := sdk.NewEngine(fromParts, []byte(`{}`), sdk.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if s := eng.Signals(); len(s) != 1 || s[0] != ticker || len(fromParts.Signals) != 0 {
		t.Fatalf("signals %+v", s)
	}
	if k := eng.SignalKeys("BTC-USD"); len(k) != 1 || k[0] != "coinbase.ticker/BTC-USD" {
		t.Fatalf("keys %v", k)
	}
	wantHold(t, run(t, fromParts, healthy().Build()), sdk.CodeSourceStale, "signals")
	wantBuy(t, run(t, fromParts, healthy().Ticker(50_000_00000000, time.Minute).Build()), sdktest.USDC(10), "request")

	twice := probeSpec(buyRequest(sdktest.USDC(10)), &calls, func(s *sdk.Spec, p *sdk.Parts) {
		s.Signals = []sdk.SignalNeed{ticker}
		p.Signals = []sdk.SignalNeed{ticker}
	})
	if _, err := sdk.NewEngine(twice, []byte(`{}`), sdk.Options{}); err == nil || !strings.Contains(err.Error(), "listed twice") {
		t.Fatalf("duplicate role: %v", err)
	}
}

// A reading stamped within the future skew is fresh and reports age 0, as the market reader reports a Chainlink
// round; one further ahead is stale and keeps its negative age.
func TestSignalAgeWithinTheSkew(t *testing.T) {
	var calls int
	spec := probeSpec(buyRequest(sdktest.USDC(10)), &calls, func(s *sdk.Spec, _ *sdk.Parts) {
		s.Signals = []sdk.SignalNeed{{Role: sdk.RoleCoinbaseTicker, PerAsset: true, Required: true}}
	})
	for _, c := range []struct {
		ahead time.Duration
		fresh bool
		age   int64
	}{{10 * time.Second, true, 0}, {30 * time.Second, true, 0}, {time.Minute, false, -60}, {-90 * time.Second, true, 90}} {
		o := run(t, spec, healthy().Ticker(50_000_00000000, -c.ahead).Build())
		if len(o.Signals) != 1 || !o.Signals[0].Present || o.Signals[0].Fresh != c.fresh || o.Signals[0].AgeSeconds != c.age {
			t.Fatalf("%s ahead: %+v", c.ahead, o.Signals)
		}
	}
}
