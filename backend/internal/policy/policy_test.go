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
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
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
	p.cfg.GuardedAdapters = []common.Address{adapter}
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
	// Without an oracle-checked floor and without a venue quote there is no safe minimum: hold.
	r.checked = false
	r.floor = new(big.Int)
	wantHold(t, decide(t, p, snap, answer(decision.ChoiceBuy, 0.95)), "quote-unavailable")
	r.checked, r.floor = true, new(big.Int)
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
		"rate-limit": false, "token-allowed": false, "size": false, "min-out": false}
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

type fakeQuotes struct {
	q    minout.Quote
	err  error
	reqs []minout.Request
}

func (f *fakeQuotes) Quote(_ context.Context, r minout.Request) (minout.Quote, error) {
	f.reqs = append(f.reqs, r)
	return f.q, f.err
}

// The vault's price check is the owner's option, and the policy trades with it on or off.
//
//   - On: the minimum is the larger of the vault floor and the venue quote less the slippage limit; without a quote,
//     the floor alone, as before.
//   - Off: the vault has no floor, so the minimum is the venue quote less the slippage limit (or the guarded
//     adapter's TWAP floor, if higher). It is never zero, and without a quote the swap holds with quote-unavailable.
func TestPriceCheckOptional(t *testing.T) {
	// These cases run on Base, a mainnet, and setup lists the fixture adapter as guarded: through a plain adapter a
	// price-check-off swap holds with unbounded-price there (TestUnboundedPrice).
	off := func(r *fakeReader, feed common.Address) {
		c := r.tokens[nvdac]
		c.OracleCheckDisabled, c.Feed, c.MaxSpreadBps = true, feed, 2500
		r.tokens[nvdac] = c
		r.checked, r.floor = false, new(big.Int) // FrogVault.priceFloor with the check off
	}
	buy := answer(decision.ChoiceBuy, 0.9)

	// On, with a quote whose bound is above the floor: the quote bound wins.
	p, r, snap := setup(t)
	fq := &fakeQuotes{q: minout.Quote{AmountOut: big.NewInt(14_000_000), Source: "uniswap-v3-quoter"}}
	p.cfg.Quotes = fq
	res := decide(t, p, snap, buy)
	if res.Kind != decision.KindSwap || res.Decision.MinAmountOut.Int64() != 13_930_000 || res.MinOut.Basis != minout.BasisQuote {
		t.Fatalf("on with quote: %s %v %+v", res.Reason, res.Decision.MinAmountOut, res.MinOut)
	}
	if len(fq.reqs) != 1 || fq.reqs[0].Adapter != adapter || fq.reqs[0].AmountIn.Int64() != 25e6 || !bytes.Equal(fq.reqs[0].Path, buyPath) {
		t.Fatalf("quote request %+v", fq.reqs)
	}
	// On, with a quote below the floor: the floor wins.
	fq.q.AmountOut = big.NewInt(12_000_000)
	if res := decide(t, p, snap, buy); res.Decision.MinAmountOut.Cmp(r.floor) != 0 {
		t.Fatalf("on, quote below floor: %v", res.Decision.MinAmountOut)
	}
	// On, quote unavailable: the floor alone, unchanged from before.
	fq.err = errors.New("QuoterV2 reverted")
	if res := decide(t, p, snap, buy); res.Kind != decision.KindSwap || res.Decision.MinAmountOut.Cmp(r.floor) != 0 {
		t.Fatalf("on, no quote: %s %v", res.Reason, res.Decision.MinAmountOut)
	}

	// Off, with a feed and a spread no checked token may have: trades, bounded by the quote at 50 bps.
	p, r, snap = setup(t)
	off(r, nvdaFeed)
	p.cfg.Quotes = &fakeQuotes{q: minout.Quote{AmountOut: big.NewInt(13_000_001)}}
	res = decide(t, p, snap, buy)
	// ceil(13_000_001 × 9950 / 10000) = 12_935_001
	if res.Kind != decision.KindSwap || res.Decision.MinAmountOut.Int64() != 12_935_001 {
		t.Fatalf("off with feed: %s %v", res.Reason, res.Decision.MinAmountOut)
	}
	if !hasCheck(res, "token-price-check-off", true) || !hasCheck(res, "token-oracle-checked", true) {
		t.Fatalf("checks %+v", res.Checks)
	}
	// The owner's slippage setting is used, never a looser one.
	p.cfg.MaxSlippageBps = 120
	if res := decide(t, p, snap, buy); res.Decision.MinAmountOut.Int64() != 12_844_001 || res.MinOut.SlippageBps != 120 {
		t.Fatalf("off, 120 bps: %v %+v", res.Decision.MinAmountOut, res.MinOut)
	}
	p.cfg.MaxSlippageBps = 5000 // out of range: the hard maximum applies
	if res := decide(t, p, snap, buy); res.MinOut.SlippageBps != 500 || res.Decision.MinAmountOut.Int64() != 12_350_001 {
		t.Fatalf("off, clamp: %v %+v", res.Decision.MinAmountOut, res.MinOut)
	}

	// Off, without a feed: the feed comparison is skipped and the swap still trades.
	p, r, snap = setup(t)
	off(r, common.Address{})
	snap.Stock.Price = nil
	p.cfg.Quotes = &fakeQuotes{q: minout.Quote{AmountOut: big.NewInt(20_000_000)}}
	if res := decide(t, p, snap, buy); res.Kind != decision.KindSwap || res.Decision.MinAmountOut.Int64() != 19_900_000 {
		t.Fatalf("off without feed: %s %v", res.Reason, res.Decision.MinAmountOut)
	}
	// Off with a feed that differs from the chain config: still refused, because it would price the token.
	p, r, snap = setup(t)
	off(r, usdcFeed)
	p.cfg.Quotes = &fakeQuotes{q: minout.Quote{AmountOut: big.NewInt(20_000_000)}}
	wantHold(t, decide(t, p, snap, buy), "token-feed")

	// Off, quote unavailable, or no quoter at all: hold, never trade blind.
	p, r, snap = setup(t)
	off(r, nvdaFeed)
	p.cfg.Quotes = &fakeQuotes{err: errors.New("QuoterV2 reverted")}
	res = decide(t, p, snap, buy)
	wantHold(t, res, "quote-unavailable")
	if res.Decision.MinAmountOut != nil {
		t.Fatal("hold carries a minimum")
	}
	p.cfg.Quotes = &fakeQuotes{q: minout.Quote{AmountOut: new(big.Int)}}
	wantHold(t, decide(t, p, snap, buy), "quote-unavailable")
	p.cfg.Quotes = nil
	wantHold(t, decide(t, p, snap, buy), "quote-unavailable")

	// Off, through the guarded adapter: its per-vault slippage replaces the settings', and its TWAP floor is a minimum
	// on its own, even when the spot quote failed.
	p.cfg.MaxSlippageBps = 50
	p.cfg.Quotes = &fakeQuotes{q: minout.Quote{AmountOut: big.NewInt(20_000_000), GuardFloor: big.NewInt(19_950_000), GuardSlippageBps: 30}}
	res = decide(t, p, snap, buy)
	// The quote less the guard's 30 bps is 19_940_000, below the TWAP floor, which sets the minimum.
	if res.Decision.MinAmountOut.Int64() != 19_950_000 || res.MinOut.Basis != minout.BasisGuardTWAP ||
		res.MinOut.SlippageSource != minout.SlippageGuard || res.MinOut.QuoteMin.Int64() != 19_940_000 {
		t.Fatalf("guarded: %v %+v", res.Decision.MinAmountOut, res.MinOut)
	}
	p.cfg.Quotes = &fakeQuotes{q: minout.Quote{GuardFloor: big.NewInt(19_000_000), GuardSlippageBps: 50}}
	if res := decide(t, p, snap, buy); res.Decision.MinAmountOut.Int64() != 19_000_000 || res.MinOut.Basis != minout.BasisGuardTWAP {
		t.Fatalf("guarded, TWAP only: %v %+v", res.Decision.MinAmountOut, res.MinOut)
	}
}

// On a mainnet, a swap with a price-check-off token through a plain adapter holds with unbounded-price before any
// floor or quote read: nothing on-chain would bound its price. Through a guarded adapter it trades. On a testnet the
// plain adapter is allowed.
func TestUnboundedPrice(t *testing.T) {
	buy := answer(decision.ChoiceBuy, 0.9)
	off := func(r *fakeReader) {
		c := r.tokens[nvdac]
		c.OracleCheckDisabled = true
		r.tokens[nvdac] = c
		r.checked, r.floor = false, new(big.Int)
	}
	p, r, snap := setup(t)
	off(r)
	p.cfg.GuardedAdapters = nil
	p.cfg.Quotes = &fakeQuotes{q: minout.Quote{AmountOut: big.NewInt(20_000_000)}}
	res := decide(t, p, snap, buy)
	wantHold(t, res, minout.UnboundedPrice)
	if len(r.floorIn) != 0 {
		t.Fatal("floor read after an unbounded-price refusal")
	}
	p.cfg.GuardedAdapters = []common.Address{adapter}
	if res := decide(t, p, snap, buy); res.Kind != decision.KindSwap {
		t.Fatalf("guarded: %s", res.Reason)
	}
	// With the check on, a plain adapter is bounded by the vault floor.
	p, _, snap = setup(t)
	p.cfg.GuardedAdapters = nil
	if res := decide(t, p, snap, buy); res.Kind != decision.KindSwap {
		t.Fatalf("check on, plain adapter: %s", res.Reason)
	}
	// On a testnet a plain adapter with the check off trades, bounded by the quote.
	p, r, snap = setup(t)
	off(r)
	p.cfg.GuardedAdapters, p.cfg.ChainID, p.cfg.Params.ChainID, snap.ChainID = nil, 84532, 84532, 84532
	p.cfg.Quotes = &fakeQuotes{q: minout.Quote{AmountOut: big.NewInt(20_000_000)}}
	if res := decide(t, p, snap, buy); res.Kind != decision.KindSwap || res.Decision.MinAmountOut.Int64() != 19_900_000 {
		t.Fatalf("testnet, plain adapter: %s %v", res.Reason, res.Decision.MinAmountOut)
	}
}

type requirerQuotes struct {
	fakeQuotes
	required bool
	err      error
}

func (r *requirerQuotes) OracleRequired(context.Context, common.Address) (bool, error) {
	return r.required, r.err
}

// A guarded adapter in its production profile refuses swaps with the price check off: the policy holds with
// oracle-check-required before simulating. In the oracle-optional profile it trades; an unreadable profile holds.
func TestGuardedAdapterOracleRequired(t *testing.T) {
	buy := answer(decision.ChoiceBuy, 0.9)
	for _, c := range []struct {
		required bool
		err      error
		swap     bool
	}{{false, nil, true}, {true, nil, false}, {true, errors.New("no such function"), false}} {
		p, r, snap := setup(t)
		cfg := r.tokens[nvdac]
		cfg.OracleCheckDisabled = true
		r.tokens[nvdac] = cfg
		r.checked, r.floor = false, new(big.Int)
		p.cfg.Quotes = &requirerQuotes{fakeQuotes: fakeQuotes{q: minout.Quote{AmountOut: big.NewInt(20_000_000)}}, required: c.required, err: c.err}
		res := decide(t, p, snap, buy)
		if c.swap != (res.Kind == decision.KindSwap) {
			t.Fatalf("required %v err %v: %s", c.required, c.err, res.Reason)
		}
		if !c.swap {
			wantHold(t, res, minout.HoldOracleCheckRequired)
		}
	}
}
