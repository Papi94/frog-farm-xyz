package farmhand

import (
	"context"
	"math/big"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/trenchdigger"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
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
	book, err := LoadSDKBookFor(h.logPath, BookFilter{Strategy: "greedy-test", ChainID: 8453, Vault: vaultAddr, Grants: []*big.Int{big.NewInt(1)}})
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

// seller asks to sell everything.
type seller struct{}

func (seller) Name() string    { return "greedy-test" }
func (seller) Version() string { return "1.0.0" }
func (seller) Decide(_ context.Context, s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	return sdk.Sell(s.Asset.Token.Symbol, big.NewInt(1e8)), []sdk.Reason{sdk.R("want-all")}
}

// The hosted runner's fleet-wide gas hold reaches buys only: a buy the strategy decided is held with the gate's check
// as the reason and nothing is signed, while a sell never asks the gate.
func TestBuyGateHoldsOnlyBuys(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceHold, 1), okSim)
	withSDK(t, h, greedySpec(false), `{}`)
	asked := 0
	h.fh.BuyGate = func() *policy.Check {
		asked++
		return &policy.Check{Name: "operator-gas-low", OK: false, Detail: "fleet: below the reserve"}
	}
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if asked != 1 || rec.Policy == nil || rec.Policy.Kind != decision.KindHold || rec.Policy.Reason != "operator-gas-low" ||
		rec.Execution != nil || len(h.chain.Sent) != 0 || rec.SDK.Outcome.Action != sdk.ActionBuy {
		t.Fatalf("buy not held by the gate: asked %d policy %+v", asked, rec.Policy)
	}

	h = newHarness(t, provider.NewMock("mock-1", decision.ChoiceHold, 1), okSim)
	spec := greedySpec(false)
	spec.Sells = true
	spec.Build = func(any) (sdk.Parts, error) { return sdk.Parts{Strategy: seller{}}, nil }
	withSDK(t, h, spec, `{}`)
	h.fh.BuyGate = func() *policy.Check { t.Fatal("a sell asked the buy gate"); return nil }
	if _, err := h.fh.Tick(context.Background()); err != nil {
		t.Fatal(err)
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
"priceSource":"coinbase","maxSourceGapPct":2,"newsGate":"off"}`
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
	td := BookFilter{Strategy: "td", ChainID: 296, Vault: vaultAddr, Grants: []*big.Int{big.NewInt(1)}}
	line := func(chain, vault, grant, exec string) string {
		order := `{"side":"buy","asset":"tWBTC","grantId":` + grant + `,"tokenIn":"0x1","tokenOut":"0x2","requested":10,"amountIn":10,"limitedBy":"request"}`
		return `{"time":"2026-12-03T16:00:00Z","chainId":` + chain + `,"vault":"` + vault + `","dryRun":false,"sdk":{"outcome":{"strategy":"td","order":` +
			order + `}},"execution":` + exec + "}\n"
	}
	ours, other := vaultAddr.Hex(), "0x2000000000000000000000000000000000000002"
	sent := `{"status":"confirmed","submitted":true,"signed":true}`
	log := line("296", ours, "1", `{"status":"confirmed","submitted":true,"signed":true,"executed":[{"amountIn":7}]}`) + // no amountOut
		line("296", ours, "1", `{"status":"dry-run","simulation":{"ok":true}}`) + // a dry run in a live book: skipped
		line("296", other, "1", sent) + // another vault
		line("296", ours, "9", sent) + // another grant
		line("84532", ours, "1", sent) + // another chain
		`{"time":"2026-12-03T16:05:00Z","sdk":{"outc` // truncated by a crash
	book, err := sdkBookFrom(strings.NewReader(log), td)
	if err != nil || len(book) != 1 || book[0].Amount.Int64() != 7 || book[0].Out != nil {
		t.Fatalf("book %+v %v", book, err)
	}
	// The deprecated loader still matches by strategy alone.
	all, err := sdkBookFrom(strings.NewReader(log), BookFilter{Strategy: "td", anyScope: true})
	if err != nil || len(all) != 4 {
		t.Fatalf("unscoped book %d %v", len(all), err)
	}
	if _, err := sdkBookFrom(strings.NewReader(`{"time":`+"\n"+line("296", ours, "1", sent)), td); err == nil {
		t.Fatal("a corrupt line before the end must fail")
	}
}

// parker parks on every tick and records the book it saw.
type parker struct{ seen *[]sdk.Book }

func (parker) Name() string    { return "parker-test" }
func (parker) Version() string { return "1.0.0" }
func (p parker) Decide(_ context.Context, s sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	*p.seen = append(*p.seen, s.Book)
	return sdk.Hold(), []sdk.Reason{sdk.R("parked")}
}

func parkerSpec(seen *[]sdk.Book) sdk.Spec {
	return sdk.Spec{
		Name: "parker-test", Title: "Parker", Version: "1.0.0", Rulebook: "parker-test-1.0.0",
		Settings: sdk.CodecFunc("parker-test.v1", func(raw []byte) (map[string]int, error) {
			var v map[string]int
			return v, sdk.DecodeStrict(raw, &v)
		}),
		Codes: []sdk.Code{"parked"}, Journal: map[sdk.Code]string{"parked": "Parked."}, Parks: []sdk.Code{"parked"},
		Build: func(any) (sdk.Parts, error) { return sdk.Parts{Strategy: parker{seen: seen}}, nil },
	}
}

// A park code latches on the tick it first appears and is shown to the strategy on later ticks, with the reset time.
func TestSDKParkLatches(t *testing.T) {
	var seen []sdk.Book
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 1), okSim)
	withSDK(t, h, parkerSpec(&seen), `{}`)
	for range 2 {
		if _, err := h.fh.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(seen) != 2 || seen[0].Parked != nil || seen[1].Parked == nil || seen[1].Parked.Code != "parked" {
		t.Fatalf("books %+v", seen)
	}
	if seen[1].ResetAt.IsZero() {
		t.Fatal("no reset time")
	}
}

// The audit log restores the park only under the same settings: new owner settings are the resume.
func TestSDKHistoryFromAuditLog(t *testing.T) {
	var seen []sdk.Book
	spec := parkerSpec(&seen)
	rec := func(at, hash, hold string, dry bool) string {
		d := "false"
		if dry {
			d = "true"
		}
		return `{"time":"` + at + `","dryRun":` + d + `,"sdk":{"outcome":{"strategy":"parker-test","settingsHash":"` + hash +
			`","action":"hold","hold":{"code":"` + hold + `"}}}}` + "\n"
	}
	log := rec("2026-12-01T00:00:00Z", "0xold", "parked", false) +
		rec("2026-12-02T00:00:00Z", "0xnew", "not-yet", false) +
		rec("2026-12-02T06:00:00Z", "0xnew", "parked", true) +
		rec("2026-12-03T00:00:00Z", "0xnew", "parked", false)
	path := t.TempDir() + "/audit.jsonl"
	if err := writeFile(path, log); err != nil {
		t.Fatal(err)
	}
	all := BookFilter{Strategy: spec.Name, anyScope: true}
	hist, err := LoadSDKHistory(path, all, spec, "0xnew")
	if err != nil {
		t.Fatal(err)
	}
	if !hist.ResetAt.Equal(time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)) || hist.Parked == nil ||
		!hist.Parked.At.Equal(time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)) || hist.ParkedDry == nil {
		t.Fatalf("history %+v", hist)
	}
	r := SDKRunner{Parked: hist.Parked, ParkedDry: hist.ParkedDry, ResetAt: hist.ResetAt}
	if b := r.bookFor(false); b.Parked == nil || b.Parked.DryRun {
		t.Fatalf("live book %+v", b)
	}
	// Settings sent after the park: no park, and the reset is unknown until the first tick runs them.
	hist, _ = LoadSDKHistory(path, all, spec, "0xnewer")
	if hist.Parked != nil || !hist.ResetAt.IsZero() {
		t.Fatalf("resumed history %+v", hist)
	}
	// Scoped to another vault, the log's records do not count.
	other := BookFilter{Strategy: spec.Name, ChainID: 8453, Vault: common.HexToAddress("0x00000000000000000000000000000000000000aa"),
		Grants: []*big.Int{big.NewInt(1)}}
	if hist, _ = LoadSDKHistory(path, other, spec, "0xnew"); hist.Parked != nil || !hist.ResetAt.IsZero() {
		t.Fatalf("another vault's park leaked: %+v", hist)
	}
	// A dry-run park is shown to dry runs only.
	r = SDKRunner{ParkedDry: &sdk.Park{Code: "parked", DryRun: true}}
	if r.bookFor(false).Parked != nil || r.bookFor(true).Parked == nil {
		t.Fatal("dry-run park leaked into a live book")
	}
}

func writeFile(path, s string) error { return os.WriteFile(path, []byte(s), 0o600) }
