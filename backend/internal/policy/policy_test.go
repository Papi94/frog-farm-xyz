package policy

import (
	"bytes"
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

var (
	now       = time.Date(2026, 12, 3, 16, 0, 0, 0, time.UTC) // Thursday 11:00 New York
	vaultAddr = common.HexToAddress("0x1000000000000000000000000000000000000001")
	operator  = common.HexToAddress("0x2000000000000000000000000000000000000002")
	adapter   = common.HexToAddress("0x3000000000000000000000000000000000000003")
	usdc      = common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
	nvdac     = common.HexToAddress("0xb20000000000000000000078ee7ce2fE4908108C")
	usdcFeed  = common.HexToAddress("0x7e860098F58bBFC8648a4311b374B1D669a2bc6B")
	nvdaFeed  = common.HexToAddress("0x04689a41629776563E6822F76f2e57D148d28513")
	buyPath   = common.FromHex("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913000bb8b20000000000000000000078ee7ce2fe4908108c")
	sellPath  = common.FromHex("0xb20000000000000000000078ee7ce2fe4908108c000bb8833589fcd6edb6e08f4c7c32d4f71b54bda02913")
)

type fakeReader struct {
	grants  map[int64]vault.Grant
	tokens  map[common.Address]vault.TokenConfig
	allowed map[common.Hash]bool
	floor   *big.Int
	checked bool
	floorEr error
	adapter bool
	floorIn []*big.Int
	limits  map[int64]vault.RateLimit
}

func (f *fakeReader) GetGrant(_ context.Context, id *big.Int) (vault.Grant, error) {
	return f.grants[id.Int64()], nil
}
func (f *fakeReader) GetToken(_ context.Context, t common.Address) (vault.TokenConfig, error) {
	return f.tokens[t], nil
}
func (f *fakeReader) PriceFloor(_ context.Context, _, amountIn *big.Int) (bool, *big.Int, error) {
	f.floorIn = append(f.floorIn, amountIn)
	return f.checked, f.floor, f.floorEr
}
func (f *fakeReader) IsRouteAllowed(_ context.Context, _ *big.Int, h common.Hash) (bool, error) {
	return f.allowed[h], nil
}
func (f *fakeReader) IsAdapterEnabled(context.Context, common.Address) (bool, error) {
	return f.adapter, nil
}
func (f *fakeReader) ExecutionsRemaining(_ context.Context, id *big.Int) (vault.RateLimit, error) {
	if rl, ok := f.limits[id.Int64()]; ok {
		return rl, nil
	}
	return vault.RateLimit{Remaining: 4}, nil // default 4 per window, no window open
}

type fakeRoutes struct{ cands []route.Candidate }

func (f fakeRoutes) Candidates(_ context.Context, in, out common.Address, _ *big.Int, _ common.Address) ([]route.Candidate, []string) {
	var c []route.Candidate
	for _, x := range f.cands {
		if route.V3PathConnects(x.Path, in, out) {
			c = append(c, x)
		}
	}
	return c, nil
}

func grant(in, out common.Address, perTrade, budget int64) vault.Grant {
	return vault.Grant{Operator: operator, Adapter: adapter, TokenIn: in, TokenOut: out,
		MaxAmountPerTrade: big.NewInt(perTrade), TotalBudget: big.NewInt(budget), Spent: new(big.Int),
		Expiry: uint64(now.Add(24 * time.Hour).Unix()), MaxExecutionsPerWindow: 4, WindowSeconds: 6 * 3600}
}

func token(feed common.Address, spread uint16) vault.TokenConfig {
	return vault.TokenConfig{Allowed: true, Feed: feed, MaxSpreadBps: spread, MaxStaleness: 25 * 3600}
}

func setup(t *testing.T) (*Policy, *fakeReader, market.Snapshot) {
	t.Helper()
	prm := params.StockTrader{
		ChainID: 8453, Vault: vaultAddr, GrantIDs: params.GrantIDs{Buy: big.NewInt(1), Sell: big.NewInt(2)},
		StockToken: nvdac, QuoteToken: usdc, TradeSize: "25", CooldownSeconds: 3600, MaxTradesPerDay: 4,
		MinConfidence: 0.7, MarketHoursOnly: true, Provider: params.Provider{Name: "jev", Model: "jev-1.14.0"},
	}
	r := &fakeReader{
		grants: map[int64]vault.Grant{
			1: grant(usdc, nvdac, 100e6, 300e6),
			2: grant(nvdac, usdc, 1e8, 1e8),
		},
		tokens:  map[common.Address]vault.TokenConfig{usdc: token(usdcFeed, 100), nvdac: token(nvdaFeed, 100)},
		allowed: map[common.Hash]bool{vault.RouteHash(buyPath): true, vault.RouteHash(sellPath): true},
		floor:   big.NewInt(13_000_000),
		checked: true,
		adapter: true,
	}
	routes := fakeRoutes{cands: []route.Candidate{{Source: route.SourceStatic, Path: buyPath}, {Source: route.SourceStatic, Path: sellPath}}}
	p, err := New(Config{
		ChainID: 8453, Params: prm, Operator: operator,
		ExpectedFeeds: map[common.Address]common.Address{usdc: usdcFeed, nvdac: nvdaFeed},
		MarketOpen:    func(time.Time) bool { return true },
		DecisionTTL:   time.Minute, Deadline: 3 * time.Minute,
	}, r, routes)
	if err != nil {
		t.Fatal(err)
	}
	snap := market.Snapshot{
		ChainID: 8453, Vault: vaultAddr, BlockTime: now.Unix(),
		Stock: market.Token{Symbol: "NVDAc", Address: nvdac, Decimals: 8, VaultBalance: big.NewInt(50_000_000),
			Price: &market.Price{Answer: big.NewInt(180_00000000), Decimals: 8, Usable: true}},
		Quote: market.Token{Symbol: "USDC", Address: usdc, Decimals: 6, VaultBalance: big.NewInt(1_000e6),
			Price: &market.Price{Answer: big.NewInt(1_00000000), Decimals: 8, Usable: true}},
		Sequencer: &market.Sequencer{Up: true, Ready: true},
	}
	return p, r, snap
}

func answer(c decision.Choice, conf float64) provider.Answer {
	return provider.Answer{Provider: "jev", Model: "jev-1.14.0", Choice: c, Confidence: conf}
}

func decide(t *testing.T, p *Policy, snap market.Snapshot, a provider.Answer, trades ...time.Time) Result {
	t.Helper()
	res, err := p.Decide(context.Background(), now, snap, a, trades)
	if err != nil {
		t.Fatal(err)
	}
	// Every result must survive the strict decision round trip.
	if _, _, err := decision.RoundTrip(res.Decision, now); err != nil {
		t.Fatalf("decision fails round trip: %v", err)
	}
	return res
}

func wantHold(t *testing.T, res Result, reason string) {
	t.Helper()
	if res.Kind != decision.KindHold || res.Decision.Kind != decision.KindHold {
		t.Fatalf("want hold (%s), got %s", reason, res.Kind)
	}
	if !strings.Contains(res.Reason, reason) {
		t.Fatalf("hold reason %q does not mention %q", res.Reason, reason)
	}
}

func TestBuyUsesParamsSizeAndOracleFloor(t *testing.T) {
	p, r, snap := setup(t)
	res := decide(t, p, snap, answer(decision.ChoiceBuy, 0.9))
	if res.Kind != decision.KindSwap {
		t.Fatalf("want swap, got hold: %s", res.Reason)
	}
	d := res.Decision
	if d.AmountIn.Cmp(big.NewInt(25_000_000)) != 0 {
		t.Fatalf("amountIn %s, want 25 USDC from params", d.AmountIn)
	}
	if d.MinAmountOut.Cmp(r.floor) != 0 {
		t.Fatalf("minAmountOut %s, want the vault floor %s", d.MinAmountOut, r.floor)
	}
	if d.GrantID.Int64() != 1 || !bytes.Equal(d.Route, buyPath) {
		t.Fatalf("wrong grant or route")
	}
	if d.ExpiresAt != now.Add(time.Minute).Unix() || d.Deadline != now.Add(3*time.Minute).Unix() {
		t.Fatalf("expiry/deadline %d %d", d.ExpiresAt, d.Deadline)
	}
	if len(r.floorIn) != 1 || r.floorIn[0].Cmp(d.AmountIn) != 0 {
		t.Fatal("floor must be read for the exact amountIn")
	}
}

func TestModelCannotRaiseSize(t *testing.T) {
	// Maximum confidence does not change the size: it comes from params only.
	p, _, snap := setup(t)
	res := decide(t, p, snap, answer(decision.ChoiceBuy, 1))
	if res.Decision.AmountIn.Cmp(big.NewInt(25_000_000)) != 0 {
		t.Fatalf("size changed with confidence: %s", res.Decision.AmountIn)
	}
	// Size shrinks to the grant cap, the remaining budget, and the vault balance, never above the target.
	for name, mut := range map[string]func(r *fakeReader, s *market.Snapshot){
		"per-trade cap": func(r *fakeReader, _ *market.Snapshot) {
			g := r.grants[1]
			g.MaxAmountPerTrade = big.NewInt(10e6)
			r.grants[1] = g
		},
		"remaining": func(r *fakeReader, _ *market.Snapshot) {
			g := r.grants[1]
			g.Spent = big.NewInt(290e6)
			r.grants[1] = g
		},
		"balance": func(_ *fakeReader, s *market.Snapshot) { s.Quote.VaultBalance = big.NewInt(10e6) },
	} {
		p, r, snap := setup(t)
		mut(r, &snap)
		res := decide(t, p, snap, answer(decision.ChoiceBuy, 1))
		if res.Kind != decision.KindSwap || res.Decision.AmountIn.Cmp(big.NewInt(10e6)) != 0 {
			t.Errorf("%s: amountIn %v (%s)", name, res.Decision.AmountIn, res.Reason)
		}
	}
	// A budget that is fully spent holds.
	p, r, snap := setup(t)
	g := r.grants[1]
	g.Spent = g.TotalBudget
	r.grants[1] = g
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 1)), "size")
}

func TestModelCannotLowerMinOut(t *testing.T) {
	p, r, snap := setup(t)
	r.floor = big.NewInt(99_999_999)
	res := decide(t, p, snap, answer(decision.ChoiceBuy, 0.95))
	if res.Decision.MinAmountOut.Cmp(r.floor) != 0 {
		t.Fatalf("minAmountOut %s, want vault floor", res.Decision.MinAmountOut)
	}
	// Without an oracle-checked floor there is no safe minimum: hold.
	r.checked = false
	r.floor = new(big.Int)
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 0.95)), "oracle-floor")
	r.checked, r.floorEr = true, errors.New("StalePrice")
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 0.95)), "oracle-floor")
}

func TestRouteNotAllowedHolds(t *testing.T) {
	p, r, snap := setup(t)
	delete(r.allowed, vault.RouteHash(buyPath))
	res := decide(t, p, snap, answer(decision.ChoiceBuy, 0.9))
	wantHold(t, res, "route-allowed")
	if res.Route != nil {
		t.Fatal("disallowed route chosen")
	}
}

func TestRefusesUnsafeTokenSettings(t *testing.T) {
	cases := map[string]func(r *fakeReader){
		"token-oracle-checked": func(r *fakeReader) { c := r.tokens[nvdac]; c.OracleCheckDisabled = true; r.tokens[nvdac] = c },
		"token-spread": func(r *fakeReader) {
			c := r.tokens[usdc]
			c.MaxSpreadBps = RecommendedMaxSpreadBps + 1
			r.tokens[usdc] = c
		},
		"token-feed":    func(r *fakeReader) { c := r.tokens[nvdac]; c.Feed = usdcFeed; r.tokens[nvdac] = c },
		"token-allowed": func(r *fakeReader) { c := r.tokens[nvdac]; c.Allowed = false; r.tokens[nvdac] = c },
	}
	for want, mut := range cases {
		p, r, snap := setup(t)
		mut(r)
		res := decide(t, p, snap, answer(decision.ChoiceBuy, 0.9))
		wantHold(t, res, want)
		if len(r.floorIn) != 0 {
			t.Errorf("%s: floor read after refusal", want)
		}
	}
}

func TestGrantChecks(t *testing.T) {
	cases := map[string]func(g *vault.Grant){
		"grant-operator":          func(g *vault.Grant) { g.Operator = common.HexToAddress("0x9") },
		"grant-not-revoked":       func(g *vault.Grant) { g.Revoked = true },
		"grant-not-expired":       func(g *vault.Grant) { g.Expiry = uint64(now.Unix()) },
		"deadline-exceeds-permit": func(g *vault.Grant) { g.Expiry = uint64(now.Add(time.Minute).Unix()) },
		"grant-tokens":            func(g *vault.Grant) { g.TokenOut = usdcFeed },
		"grant-exists":            func(g *vault.Grant) { *g = vault.Grant{} },
	}
	for want, mut := range cases {
		p, r, snap := setup(t)
		g := r.grants[1]
		mut(&g)
		r.grants[1] = g
		wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 0.9)), want)
	}
	p, r, snap := setup(t)
	r.adapter = false
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 0.9)), "adapter-enabled")
}

func TestGatesAndConfidence(t *testing.T) {
	p, _, snap := setup(t)
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 0.69)), "min-confidence")
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceHold, 0.99)), "provider chose hold")
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 0.9), now.Add(-30*time.Minute)), "cooldown")
	day := []time.Time{now.Add(-2 * time.Hour), now.Add(-5 * time.Hour), now.Add(-8 * time.Hour), now.Add(-11 * time.Hour)}
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 0.9), day...), "max-trades-per-day")
	// Old trades outside 24h do not count.
	res := decide(t, p, snap, answer(decision.ChoiceBuy, 0.9), now.Add(-25*time.Hour), now.Add(-26*time.Hour),
		now.Add(-27*time.Hour), now.Add(-28*time.Hour))
	if res.Kind != decision.KindSwap {
		t.Fatalf("old trades blocked: %s", res.Reason)
	}

	snap.Sequencer.Ready = false
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 0.9)), "sequencer")

	bad := answer(decision.Choice("short"), 0.9)
	wantHold(t, decide(t, p, snap, bad), "invalid provider answer")

	p.cfg.MarketOpen = func(time.Time) bool { return false }
	_, _, snap2 := setup(t)
	if _, ok := p.Gate(now, snap2, nil); ok {
		t.Fatal("gate passed with market closed")
	}
	p.cfg.Params.MarketHoursOnly = false
	if _, ok := p.Gate(now, snap2, nil); !ok {
		t.Fatal("gate blocked with marketHoursOnly=false")
	}
}

func TestSellSizesFromOracle(t *testing.T) {
	p, _, snap := setup(t)
	res := decide(t, p, snap, answer(decision.ChoiceSell, 0.9))
	if res.Kind != decision.KindSwap {
		t.Fatalf("want swap: %s", res.Reason)
	}
	// 25 USDC at $1 / $180 per NVDAc = 0.13888888 NVDAc (8 decimals).
	if res.Decision.AmountIn.Cmp(big.NewInt(13_888_888)) != 0 || res.Decision.GrantID.Int64() != 2 ||
		!bytes.Equal(res.Decision.Route, sellPath) {
		t.Fatalf("sell decision amount %s grant %s", res.Decision.AmountIn, res.Decision.GrantID)
	}
	snap.Stock.Price.Usable = false
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceSell, 0.9)), "stale")

	p, _, snap = setup(t)
	p.cfg.Params.GrantIDs.Sell = nil
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceSell, 0.9)), "grant-configured")
}

func TestSnapshotBinding(t *testing.T) {
	p, _, snap := setup(t)
	snap.Vault = operator
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 0.9)), "snapshot-binding")
}

func TestRateLimitAllowsWithExecutionsLeft(t *testing.T) {
	p, r, snap := setup(t)
	resetsAt := now.Add(2 * time.Hour).Unix()
	r.limits = map[int64]vault.RateLimit{1: {Remaining: 1, WindowResetsAt: resetsAt}}
	snap.Grants = []market.Grant{{Side: "buy", ID: big.NewInt(1), RateLimit: &vault.RateLimit{Remaining: 1, WindowResetsAt: resetsAt}}}
	if _, ok := p.Gate(now, snap, nil); !ok {
		t.Fatal("gate held with one execution left")
	}
	res := decide(t, p, snap, answer(decision.ChoiceBuy, 0.9))
	if res.Kind != decision.KindSwap {
		t.Fatalf("want swap with one execution left, got hold: %s", res.Reason)
	}
	if res.RateLimit == nil || res.RateLimit.Remaining != 1 || res.RateLimit.WindowResetsAt != resetsAt {
		t.Fatalf("result does not record the rate limit: %+v", res.RateLimit)
	}
	if !hasCheck(res, "rate-limit", true) {
		t.Fatalf("no passing rate-limit check: %+v", res.Checks)
	}
}

func TestRateLimitHoldsWhenNoExecutionsLeft(t *testing.T) {
	resetsAt := now.Add(5*time.Hour + 30*time.Minute)
	limited := vault.RateLimit{Remaining: 0, WindowResetsAt: resetsAt.Unix()}
	wantReason := "window resets at " + resetsAt.UTC().Format(time.RFC3339) + " (in 5h30m0s)"

	// Decide: the chosen grant is out of executions even though the snapshot still showed one.
	p, r, snap := setup(t)
	r.limits = map[int64]vault.RateLimit{1: limited}
	res := decide(t, p, snap, answer(decision.ChoiceBuy, 0.9))
	wantHold(t, res, "rate-limit: buy grant: 0 executions left, "+wantReason)
	if res.RateLimit == nil || res.RateLimit.Remaining != 0 || len(r.floorIn) != 0 {
		t.Fatalf("rate limit not recorded or floor read after refusal: %+v", res.RateLimit)
	}
	// The other side's grant still has executions.
	if res := decide(t, p, snap, answer(decision.ChoiceSell, 0.9)); res.Kind != decision.KindSwap {
		t.Fatalf("sell grant blocked by the buy grant's limit: %s", res.Reason)
	}

	// Gate: every configured grant is out of executions, so the provider is not asked.
	snap.Grants = []market.Grant{
		{Side: "buy", ID: big.NewInt(1), RateLimit: &limited},
		{Side: "sell", ID: big.NewInt(2), RateLimit: &limited},
	}
	gres, ok := p.Gate(now, snap, nil)
	if ok {
		t.Fatal("gate passed with every grant rate limited")
	}
	wantHold(t, gres, "rate-limit: buy grant 1: 0 executions left, "+wantReason)
	if !strings.Contains(gres.Reason, "sell grant 2") {
		t.Fatalf("gate reason omits the sell grant: %s", gres.Reason)
	}
	if _, _, err := decision.RoundTrip(gres.Decision, now); err != nil {
		t.Fatalf("gate hold fails round trip: %v", err)
	}
	// One grant with executions left keeps the gate open.
	snap.Grants[1].RateLimit = &vault.RateLimit{Remaining: 2, WindowResetsAt: resetsAt.Unix()}
	if _, ok := p.Gate(now, snap, nil); !ok {
		t.Fatal("gate held while the sell grant has executions left")
	}
}

func hasCheck(res Result, name string, ok bool) bool {
	for _, c := range res.Checks {
		if c.Name == name && c.OK == ok {
			return true
		}
	}
	return false
}

// The audit log records every check. A passing check must not carry text that describes a failure, and a failing
// check must still explain itself.
func TestPassingChecksCarryNoFailureText(t *testing.T) {
	p, _, snap := setup(t)
	res := decide(t, p, snap, answer(decision.ChoiceBuy, 0.9), now.Add(-time.Hour))
	if res.Kind != decision.KindSwap {
		t.Fatalf("want swap, got hold: %s", res.Reason)
	}
	failureText := []string{"outside", "down", "not ", "no ", "disabled", "above", "differs", "expires", "<"}
	stateful := map[string]bool{"cooldown": false, "max-trades-per-day": false, "min-confidence": false,
		"rate-limit": false, "token-allowed": false, "size": false}
	for _, c := range res.Checks {
		if !c.OK {
			t.Fatalf("swap with failing check %+v", c)
		}
		if _, ok := stateful[c.Name]; ok {
			stateful[c.Name] = c.Detail != ""
			continue
		}
		for _, f := range failureText {
			if strings.Contains(c.Detail, f) {
				t.Fatalf("passing check %q carries failure text %q", c.Name, c.Detail)
			}
		}
		if c.Detail != "" {
			t.Fatalf("passing check %q carries detail %q", c.Name, c.Detail)
		}
	}
	for name, recorded := range stateful {
		if !recorded {
			t.Fatalf("passing check %q lost its observed state", name)
		}
	}
	if c := findCheck(res, "min-confidence"); c.Detail != "confidence 0.900, minimum 0.700" {
		t.Fatalf("min-confidence detail %q", c.Detail)
	}

	// A failing check keeps its explanation.
	p.cfg.MarketOpen = func(time.Time) bool { return false }
	res = decide(t, p, snap, answer(decision.ChoiceBuy, 0.9))
	wantHold(t, res, "market-hours: outside the configured session")
}

func findCheck(res Result, name string) Check {
	for _, c := range res.Checks {
		if c.Name == name {
			return c
		}
	}
	return Check{}
}
