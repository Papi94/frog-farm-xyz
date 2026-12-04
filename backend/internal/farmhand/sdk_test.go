package farmhand

import (
	"context"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/trenchdigger"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// greedy asks for far more than any permit allows, or holds with a typed code.
type greedy struct{ hold bool }

func (greedy) Name() string    { return "greedy-test" }
func (greedy) Version() string { return "1.0.0" }
func (g greedy) Decide(_ context.Context, s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	if g.hold {
		return sdk.Hold(), []sdk.Reason{sdk.R("not-now")}
	}
	huge, _ := new(big.Int).SetString("1000000000000000000000000000000", 10)
	return sdk.Buy(s.Asset.Token.Symbol, huge), []sdk.Reason{sdk.R("want-all")}
}

type noSettings struct{}

func greedySpec(hold bool) sdk.Spec {
	return sdk.Spec{
		Name: "greedy-test", Title: "Greedy", Version: "1.0.0", Rulebook: "greedy-test-1.0.0",
		Settings: sdk.CodecFunc("greedy-test.v1", func(raw []byte) (noSettings, error) {
			var v noSettings
			return v, sdk.DecodeStrict(raw, &v)
		}),
		Codes:   []sdk.Code{"not-now", "want-all"},
		Journal: map[sdk.Code]string{"not-now": "Held.", "want-all": "Bought {amount}."},
		Build:   func(any) (sdk.Parts, error) { return sdk.Parts{Strategy: greedy{hold: hold}}, nil },
	}
}

func withSDK(t *testing.T, h *harness, spec sdk.Spec, settings string, sources ...sdk.AnySource) {
	t.Helper()
	eng, err := sdk.NewEngine(spec, []byte(settings), sdk.Options{})
	if err != nil {
		t.Fatal(err)
	}
	h.fh.SDK = &SDKRunner{Engine: eng, Sources: sources, FetchTimeout: time.Second, Market: "NVDA-USD", BookReadable: true}
	h.fh.Policy = h.fh.Policy.ForStrategy(decision.Strategy{Name: spec.Name, Version: spec.Version})
}

// The strategy asks for 10^30; the engine clamps to the 100 USDC per-trade cap, and the policy, the floor, the
// simulation, the signature, and the audit record are the existing path.
func TestSDKStrategyRunsThroughPolicyAndExec(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceHold, 1), okSim)
	withSDK(t, h, greedySpec(false), `{}`)
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.SDK == nil || rec.SDK.Outcome.Order == nil || rec.SDK.Outcome.Order.LimitedBy != "per-trade-cap" ||
		rec.SDK.Outcome.Order.AmountIn.Cmp(big.NewInt(100e6)) != 0 {
		t.Fatalf("sdk outcome %+v", rec.SDK)
	}
	if rec.Execution == nil || rec.Execution.Status != exec.StatusConfirmed || len(h.chain.Sent) != 1 {
		t.Fatalf("execution %+v", rec.Execution)
	}
	d, err := decision.Decode(rec.Decision, now)
	if err != nil {
		t.Fatal(err)
	}
	if d.AmountIn.Int64() != 100e6 || d.MinAmountOut.Int64() != 13e6 || d.Strategy.Name != "greedy-test" ||
		d.Provider.Name != provider.NameRules || d.Provider.Model != "greedy-test-1.0.0" {
		t.Fatalf("decision %+v provider %+v", d, d.Provider)
	}
	if rec.Strategy.Name != "greedy-test" || rec.Farmhand != "greedy-test" || rec.Provider.Name != "rules" {
		t.Fatalf("record names %+v %+v", rec.Strategy, rec.Provider)
	}
	if len(h.fh.SDK.Book) != 1 || h.fh.SDK.Book[0].Out.Int64() != 13_700_000 {
		t.Fatalf("book %+v", h.fh.SDK.Book)
	}
	book, err := LoadSDKBook(h.logPath, "greedy-test")
	if err != nil || len(book) != 1 || book[0].Amount.Int64() != 25e6 {
		// The receipt's Executed event in the harness says 25 USDC in, and the chain wins over the order.
		t.Fatalf("book from log %+v %v", book, err)
	}
	text, _ := readLog(t, h.logPath)
	assertNoSecrets(t, text, h.key)
}

// Even if a caller skipped the SDK engine and passed the raw request, the policy clamps it again with on-chain reads.
func TestPolicyClampsAnUnclampedTarget(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceHold, 1), okSim)
	snap, _ := h.fh.Snapshots.Read(context.Background(), h.fh.Request)
	ans := provider.Answer{Provider: provider.NameRules, Model: "greedy-test-1.0.0", Choice: decision.ChoiceBuy, Confidence: 1}
	huge, _ := new(big.Int).SetString("1000000000000000000000000000000", 10)
	res, err := h.fh.Policy.DecideSized(context.Background(), now, snap, ans, nil, huge)
	if err != nil {
		t.Fatal(err)
	}
	if res.Kind != decision.KindSwap || res.Decision.AmountIn.Int64() != 100e6 || res.Decision.MinAmountOut.Int64() != 13e6 {
		t.Fatalf("result %+v", res)
	}
	res, err = h.fh.Policy.DecideSized(context.Background(), now, snap, ans, nil, nil)
	if err != nil || res.Kind != decision.KindHold {
		t.Fatalf("nil target: %+v %v", res, err)
	}
}

func TestSDKHoldIsAuditedWithItsCode(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 1), okSim)
	withSDK(t, h, greedySpec(true), `{}`)
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.Execution != nil || len(h.chain.Sent) != 0 || rec.Policy == nil || rec.Policy.Kind != decision.KindHold {
		t.Fatalf("hold tick %+v", rec)
	}
	last := rec.Policy.Checks[len(rec.Policy.Checks)-1]
	if last.Name != "not-now" || last.OK {
		t.Fatalf("checks %+v", rec.Policy.Checks)
	}
	if rec.Answer != nil {
		t.Fatal("the mock provider must not be asked when an SDK strategy decides")
	}
}

type stubSource struct {
	name  string
	value func() (time.Time, any)
}

func (s stubSource) Name() string { return s.name }
func (s stubSource) FetchSignal(context.Context) (sdk.Signal, error) {
	at, v := s.value()
	return sdk.Signal{Source: s.name, At: at, MaxAge: 25 * time.Hour, Value: v}, nil
}

// Trench Digger runs end to end: a 10% day drop buys 10 USDC, and two hours later its own 12-hour cooldown holds.
func TestTrenchDiggerThroughTheRunner(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceHold, 1), okSim)
	clock := now
	h.fh.Now = func() time.Time { return clock }
	price := int64(180e8)
	hourly := func() (time.Time, any) {
		end := clock.Truncate(time.Hour)
		cs := make(sdk.Candles, 48)
		for i := range cs {
			c := price
			if i == 48-25 {
				c = 200e8
			}
			cs[i] = sdk.Candle{Start: end.Add(-time.Duration(48-i) * time.Hour), Interval: time.Hour, LowE8: c, HighE8: c, OpenE8: c, CloseE8: c}
		}
		return end, cs
	}
	settings := `{"schemaVersion":"1","farmhand":"trench-digger","rulebook":"trench-digger-1.0.0","chainId":8453,
"stable":"` + strings.ToLower(usdc.Hex()) + `","assets":["` + strings.ToLower(nvdac.Hex()) + `"],
"triggers":[{"kind":"drop24hPct","pct":5}],"buySize":"10","cooldownHours":12,"maxBuysPerDay":2,
"priceSource":"coinbase","maxSourceGapPct":2}`
	withSDK(t, h, trenchdigger.Spec(), settings,
		stubSource{sdk.SignalKey(sdk.RoleCoinbaseTicker, "NVDA-USD"), func() (time.Time, any) { return clock, sdk.Price{PriceE8: price} }},
		stubSource{sdk.SignalKey(sdk.RoleChainlinkRound, "NVDA-USD"), func() (time.Time, any) { return clock, sdk.Round{AnswerE8: price, UpdatedAt: clock} }},
		stubSource{sdk.SignalKey(sdk.RoleCoinbaseHourly, "NVDA-USD"), hourly},
	)
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.Execution == nil || rec.Execution.Status != exec.StatusConfirmed {
		t.Fatalf("first tick: %+v %+v", rec.SDK.Outcome.Hold, rec.Policy)
	}
	if j := rec.SDK.Outcome.Journal; j != "Bought 10 USDC of NVDAc. NVDAc dropped 10% in 24 hours." {
		t.Fatalf("journal %q", j)
	}
	d, _ := decision.Decode(rec.Decision, now)
	if d.AmountIn.Int64() != 10e6 || d.Strategy.Name != "trench-digger" {
		t.Fatalf("decision %+v", d)
	}

	clock = now.Add(2 * time.Hour)
	rec, err = h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.SDK == nil || rec.SDK.Outcome.Hold == nil || rec.SDK.Outcome.Hold.Code != trenchdigger.CodeCooldown || len(h.chain.Sent) != 1 {
		t.Fatalf("second tick: %+v", rec.SDK)
	}
}

func TestSDKBookFromAuditLog(t *testing.T) {
	order := `{"side":"buy","asset":"tWBTC","grantId":1,"tokenIn":"0x1","tokenOut":"0x2","requested":10,"amountIn":10,"limitedBy":"request"}`
	line := func(exec string) string {
		return `{"time":"2026-12-03T16:00:00Z","dryRun":false,"sdk":{"outcome":{"strategy":"td","order":` + order + `}},"execution":` + exec + "}\n"
	}
	log := line(`{"status":"confirmed","submitted":true,"signed":true,"executed":[{"amountIn":7}]}`) + // no amountOut
		line(`{"status":"dry-run","simulation":{"ok":true}}`) + // a dry run in a live book: skipped
		`{"time":"2026-12-03T16:05:00Z","sdk":{"outc` // truncated by a crash
	book, err := sdkBookFrom(strings.NewReader(log), "td")
	if err != nil || len(book) != 1 || book[0].Amount.Int64() != 7 || book[0].Out != nil {
		t.Fatalf("book %+v %v", book, err)
	}
	if _, err := sdkBookFrom(strings.NewReader(`{"time":`+"\n"+line(`{"status":"confirmed","submitted":true}`)), "td"); err == nil {
		t.Fatal("a corrupt line before the end must fail")
	}
}

// The bridge passes the vault's oracle-check flag and spread to the engine, which then holds before the strategy.
func TestSDKSnapshotCarriesTokenSafetySettings(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceHold, 1), okSim)
	snap, _ := h.fh.Snapshots.Read(context.Background(), h.fh.Request)
	snap.Stock.Config.OracleCheckDisabled = true
	snap.Quote.Config.MaxSpreadBps = 250
	v, err := SDKSnapshot(now, snap, "NVDA-USD", nil, sdk.Book{Readable: true}, true)
	if err != nil {
		t.Fatal(err)
	}
	if !v.Asset.Token.OracleCheckDisabled || v.Stable.SpreadBps != 250 || v.Stable.OracleCheckDisabled {
		t.Fatalf("tokens %+v %+v", v.Asset.Token, v.Stable)
	}
	h.fh.Snapshots = fixedSnapshot{snap}
	withSDK(t, h, greedySpec(false), `{}`)
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.SDK == nil || rec.SDK.Outcome.Hold == nil || rec.SDK.Outcome.Hold.Code != sdk.CodeOracleUnchecked || len(h.chain.Sent) != 0 {
		t.Fatalf("outcome %+v", rec.SDK)
	}
}
