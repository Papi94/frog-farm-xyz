package strategy

import (
	"context"
	"math/big"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
)

var t0 = time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

func ptime(t time.Time) *time.Time { return &t }

// goodFacts is a tick where every check passes and a buy is due: BTC at $90,000 on both the feed and the reference.
func goodFacts() DCAFacts {
	return DCAFacts{
		GrantLive: true, GrantExpiresAt: t0.Add(10 * 24 * time.Hour),
		BudgetLeft: big.NewInt(200_000_000), VaultQuote: big.NewInt(250_000_000),
		BookReadable: true, LastBuyAt: ptime(t0.Add(-6 * time.Hour)), ExecutionsInWindow: 0,
		FeedPriceE8: 90_000_00000000, FeedUpdatedAt: t0.Add(-time.Hour),
		PegPriceE8: 99_980_000, RefPriceE8: 90_100_00000000, RefAt: t0.Add(-time.Minute),
		CostBps: 50, OperatorGasTrades: 100, AdapterBaseInventory: big.NewInt(1_000_000),
		RecentFillGapsBps: []int64{50, 50, 50, 50, 50},
	}
}

func hopper(t *testing.T) *DCA {
	t.Helper()
	d, err := NewDCA(DefaultDCAParams())
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func decideDCA(t *testing.T, d *DCA, f DCAFacts, now time.Time) Verdict {
	t.Helper()
	v, err := d.Decide(context.Background(), Input{Now: now, DCA: &f})
	if err != nil {
		t.Fatalf("decide: %v", err)
	}
	if err := v.Validate(); err != nil {
		t.Fatalf("invalid verdict %+v: %v", v, err)
	}
	return v
}

func TestDCABuysWhenDue(t *testing.T) {
	d := hopper(t)
	v := decideDCA(t, d, goodFacts(), t0)
	if v.Choice != decision.ChoiceBuy || v.Confidence != 1 || v.DecidedBy != "R26" {
		t.Fatalf("verdict = %+v", v)
	}
	if got := d.Size(goodFacts()); got.Int64() != 10_000_000 {
		t.Errorf("size = %s, want 10 tUSDC", got)
	}
	// The first buy is due at hire.
	f := goodFacts()
	f.LastBuyAt = nil
	if v := decideDCA(t, d, f, t0); v.Choice != decision.ChoiceBuy {
		t.Errorf("first buy: %+v", v)
	}
}

// TestDCAHolds covers every skip, each with its typed reason, in precedence order.
func TestDCAHolds(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(f *DCAFacts)
		reason HoldReason
		by     string
	}{
		{"revoked grant", func(f *DCAFacts) { f.GrantLive = false }, HoldPermitExpired, "S2.permit"},
		{"expired grant", func(f *DCAFacts) { f.GrantExpiresAt = t0 }, HoldPermitExpired, "S2.permit"},
		{"budget below 5", func(f *DCAFacts) { f.BudgetLeft = big.NewInt(4_999_999) }, HoldBudgetSpent, "S2.budget"},
		{"book unreadable", func(f *DCAFacts) { f.BookReadable = false }, HoldWaitingForIndexer, "S2.book"},
		{"window exceeded", func(f *DCAFacts) { f.ExecutionsInWindow = 2 }, HoldWindow, "S2.window"},
		{"feed older than 25h", func(f *DCAFacts) { f.FeedUpdatedAt = t0.Add(-90001 * time.Second) }, HoldPriceStale, "S2.feed"},
		{"feed missing", func(f *DCAFacts) { f.FeedPriceE8 = 0 }, HoldPriceStale, "S2.feed"},
		{"feed in the future", func(f *DCAFacts) { f.FeedUpdatedAt = t0.Add(time.Minute) }, HoldPriceStale, "S2.feed"},
		{"usdc off peg", func(f *DCAFacts) { f.PegPriceE8 = 98_900_000 }, HoldRuleBlock, "S2.peg"},
		{"usdc peg unknown", func(f *DCAFacts) { f.PegPriceE8 = 0 }, HoldRuleBlock, "S2.peg"},
		{"operator gas low", func(f *DCAFacts) { f.OperatorGasTrades = 4 }, HoldOperatorGasLow, "S2.gas"},
		{"adapter inventory short", func(f *DCAFacts) { f.AdapterBaseInventory = big.NewInt(11_111) }, HoldAdapterInventory, "S2.inventory"},
		{"parked", func(f *DCAFacts) { f.Guard = GuardStatus{State: GuardParked} }, HoldGuardParked, "guard"},
		{"paused", func(f *DCAFacts) { f.Guard = GuardStatus{State: GuardPaused, Until: t0.Add(time.Hour)} }, HoldGuardPaused, "guard"},
		{"buys paused", func(f *DCAFacts) { f.Guard = GuardStatus{State: GuardBuysPaused, Until: t0.Add(time.Hour)} }, HoldBuysPaused, "guard"},
		{"not due", func(f *DCAFacts) { f.LastBuyAt = ptime(t0.Add(-6*time.Hour + time.Second)) }, HoldNotDue, "R26"},
		{"reference unknown", func(f *DCAFacts) { f.RefPriceE8 = 0 }, HoldPriceStale, "R1h"},
		{"reference stale", func(f *DCAFacts) { f.RefAt = t0.Add(-901 * time.Second) }, HoldPriceStale, "R1h"},
		{"feed out of line", func(f *DCAFacts) { f.RefPriceE8 = 91_400_00000000 }, HoldRuleBlock, "R7"},
		{"cost too high", func(f *DCAFacts) { f.CostBps = 101 }, HoldRuleBlock, "R28"},
		{"vault balance too small", func(f *DCAFacts) { f.VaultQuote = big.NewInt(4_000_000) }, HoldTooSmall, "sizing"},
	}
	d := hopper(t)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := goodFacts()
			tc.mutate(&f)
			v := decideDCA(t, d, f, t0)
			if v.Choice != decision.ChoiceHold || v.Hold != tc.reason || v.DecidedBy != tc.by {
				t.Fatalf("verdict = %+v, want hold %s by %s", v, tc.reason, tc.by)
			}
		})
	}
}

func TestDCABoundaries(t *testing.T) {
	d := hopper(t)
	f := goodFacts()
	f.FeedUpdatedAt = t0.Add(-90000 * time.Second) // exactly 25 h: still fresh
	f.RefAt = t0.Add(-900 * time.Second)
	f.RefPriceE8 = f.FeedPriceE8 + f.FeedPriceE8*150/10_000 // exactly 150 bps apart
	f.PegPriceE8 = 99_000_000                               // exactly 100 bps off
	f.CostBps = 100
	f.ExecutionsInWindow = 1
	f.OperatorGasTrades = 5
	f.AdapterBaseInventory = baseFor(big.NewInt(10_000_000), f.FeedPriceE8, 6, 8)
	if v := decideDCA(t, d, f, t0); v.Choice != decision.ChoiceBuy {
		t.Fatalf("boundary values should still buy: %+v", v)
	}
	// Budget and balance shrink the buy, but never below 5.
	f.BudgetLeft = big.NewInt(7_000_000)
	if v := decideDCA(t, d, f, t0); v.Choice != decision.ChoiceBuy || d.Size(f).Int64() != 7_000_000 {
		t.Fatalf("shrunk buy: %+v size %s", v, d.Size(f))
	}
}

func TestDCANotDueReportsNextLook(t *testing.T) {
	d := hopper(t)
	f := goodFacts()
	last := t0.Add(-2 * time.Hour)
	f.LastBuyAt = &last
	v := decideDCA(t, d, f, t0)
	if v.Hold != HoldNotDue || !v.NextLookAt.Equal(last.Add(6*time.Hour)) {
		t.Fatalf("verdict = %+v", v)
	}
}

// TestDCAMissedBuysAreNotDoubled: after a long outage it buys once, at the fixed size.
func TestDCAMissedBuysAreNotDoubled(t *testing.T) {
	d := hopper(t)
	f := goodFacts()
	f.LastBuyAt = ptime(t0.Add(-72 * time.Hour))
	if v := decideDCA(t, d, f, t0); v.Choice != decision.ChoiceBuy || d.Size(f).Int64() != 10_000_000 {
		t.Fatalf("catch-up: %+v size %s", v, d.Size(f))
	}
}

// TestDCANoDrawdownStop: a deep fall is not a reason to stop buying.
func TestDCANoDrawdownStop(t *testing.T) {
	d := hopper(t)
	f := goodFacts()
	f.FeedPriceE8, f.RefPriceE8 = 36_000_00000000, 36_000_00000000 // BTC down 60%
	if v := decideDCA(t, d, f, t0); v.Choice != decision.ChoiceBuy {
		t.Fatalf("Hopper stopped after a fall: %+v", v)
	}
}

// TestDCANeverSells sweeps many fact combinations: the only outcomes are buy and hold.
func TestDCANeverSells(t *testing.T) {
	d := hopper(t)
	prices := []int64{0, 1, 36_000_00000000, 90_000_00000000, 200_000_00000000}
	for _, feed := range prices {
		for _, ref := range prices {
			for _, last := range []*time.Time{nil, ptime(t0.Add(-time.Hour)), ptime(t0.Add(-30 * time.Hour))} {
				for _, g := range []GuardState{"", GuardParked, GuardBuysPaused} {
					f := goodFacts()
					f.FeedPriceE8, f.RefPriceE8, f.LastBuyAt = feed, ref, last
					f.Guard = GuardStatus{State: g, Until: t0.Add(time.Hour)}
					if v := decideDCA(t, d, f, t0); v.Choice == decision.ChoiceSell {
						t.Fatalf("Hopper sold: %+v", v)
					}
				}
			}
		}
	}
}

func TestDCAFillQualityG8(t *testing.T) {
	d := hopper(t)
	f := goodFacts()
	// Hedera: the constant 50 bps spread never reaches 100 + 25.
	if v := decideDCA(t, d, f, t0); v.Choice != decision.ChoiceBuy {
		t.Fatalf("G8 fired on Hedera's constant spread: %+v", v)
	}
	f.RecentFillGapsBps = []int64{10, 130, 130, 130, 130, 130}
	v := decideDCA(t, d, f, t0)
	if v.Hold != HoldGuardParked || v.Trip == nil || v.Trip.ID != "G8" || v.Trip.State != GuardParked {
		t.Fatalf("verdict = %+v", v)
	}
	if FillQualityTrips([]int64{500, 500, 500, 500}, 125) {
		t.Error("G8 tripped with fewer than 5 fills")
	}
	if FillQualityTrips([]int64{125, 125, 125, 125, 125}, 125) {
		t.Error("G8 tripped at exactly the limit")
	}
}

func TestDCAExpiredPauseClears(t *testing.T) {
	d := hopper(t)
	f := goodFacts()
	f.Guard = GuardStatus{State: GuardPaused, Until: t0}
	if v := decideDCA(t, d, f, t0); v.Choice != decision.ChoiceBuy {
		t.Fatalf("expired pause still holds: %+v", v)
	}
}

func TestDCAInputErrors(t *testing.T) {
	d := hopper(t)
	for name, in := range map[string]Input{
		"no facts":   {Now: t0},
		"no time":    {DCA: func() *DCAFacts { f := goodFacts(); return &f }()},
		"nil budget": {Now: t0, DCA: func() *DCAFacts { f := goodFacts(); f.BudgetLeft = nil; return &f }()},
		"bad guard":  {Now: t0, DCA: func() *DCAFacts { f := goodFacts(); f.Guard.State = "asleep"; return &f }()},
	} {
		v, err := d.Decide(context.Background(), in)
		if err == nil || v.Choice != decision.ChoiceHold || v.Hold != HoldConfigError || v.Validate() != nil {
			t.Errorf("%s: %+v %v", name, v, err)
		}
	}
}

func TestDCAParams(t *testing.T) {
	p := DefaultDCAParams()
	p.Network = NetworkMainnet
	if _, err := NewDCA(p); err == nil || !strings.Contains(err.Error(), "news") {
		t.Errorf("mainnet accepted without the news rules: %v", err)
	}
	slow := DefaultDCAParams()
	slow.CadenceSeconds = 60480 // the owner's 16.8 h option
	if _, err := NewDCA(slow); err != nil {
		t.Errorf("16.8 h cadence rejected: %v", err)
	}
	for name, mutate := range map[string]func(p *DCAParams){
		"cadence under the window": func(p *DCAParams) { p.CadenceSeconds = 3600 },
		"zero minimum":             func(p *DCAParams) { p.MinAmount = big.NewInt(0) },
		"buy under minimum":        func(p *DCAParams) { p.BuyAmount = big.NewInt(1) },
		"no cost limit":            func(p *DCAParams) { p.CostLimitBps = 0 },
		"unknown network":          func(p *DCAParams) { p.Network = "devnet" },
	} {
		p := DefaultDCAParams()
		mutate(&p)
		if _, err := NewDCA(p); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// TestDCAReadsNoModelOrNews: Hopper's inputs have no model or news fields, and the registry says so.
func TestDCAReadsNoModelOrNews(t *testing.T) {
	ft := reflect.TypeOf(DCAFacts{})
	for i := 0; i < ft.NumField(); i++ {
		n := strings.ToLower(ft.Field(i).Name)
		if strings.Contains(n, "news") || strings.Contains(n, "model") || strings.Contains(n, "headline") {
			t.Errorf("DCAFacts has field %s", ft.Field(i).Name)
		}
	}
	spec, ok := Lookup(NameDCA)
	if !ok || spec.UsesModel || spec.UsesNews || spec.Sells || spec.Kind != KindRules {
		t.Errorf("spec = %+v", spec)
	}
	// Decide works with no provider at all.
	s, err := New(NameDCA, Deps{DCA: DefaultDCAParams()})
	if err != nil {
		t.Fatal(err)
	}
	f := goodFacts()
	if v, err := s.Decide(context.Background(), Input{Now: t0, DCA: &f}); err != nil || v.Choice != decision.ChoiceBuy {
		t.Fatalf("%+v %v", v, err)
	}
	if s.Model() != "dca-1.1.0" || s.Kind() != KindRules {
		t.Errorf("model %s kind %s", s.Model(), s.Kind())
	}
}

// TestDCA24hAcceptance replays a day of 5-minute ticks: exactly 4 buys, at least 6 h apart.
func TestDCA24hAcceptance(t *testing.T) {
	d := hopper(t)
	f := goodFacts()
	f.LastBuyAt = nil
	var buys []time.Time
	for now := t0; now.Before(t0.Add(24 * time.Hour)); now = now.Add(5 * time.Minute) {
		f.FeedUpdatedAt, f.RefAt = now.Add(-time.Minute), now.Add(-time.Minute)
		f.ExecutionsInWindow = 0
		for _, b := range buys {
			if now.Sub(b) < 6*time.Hour {
				f.ExecutionsInWindow++
			}
		}
		v := decideDCA(t, d, f, now)
		if v.Choice == decision.ChoiceBuy {
			buys = append(buys, now)
			f.LastBuyAt = ptime(now)
			f.BudgetLeft = new(big.Int).Sub(f.BudgetLeft, d.Size(f))
		} else if v.Hold != HoldNotDue {
			t.Fatalf("%s: unexpected hold %+v", now, v)
		}
	}
	if len(buys) != 4 {
		t.Fatalf("buys = %d, want 4", len(buys))
	}
	for i := 1; i < len(buys); i++ {
		if buys[i].Sub(buys[i-1]) < 6*time.Hour {
			t.Errorf("buys %d and %d are %s apart", i-1, i, buys[i].Sub(buys[i-1]))
		}
	}
}

// TestDCABudgetRunsOut: 200 tUSDC buys 20 times, then it rests with budget-spent.
func TestDCABudgetRunsOut(t *testing.T) {
	d := hopper(t)
	f := goodFacts()
	f.LastBuyAt = nil
	n := 0
	now := t0
	for i := 0; i < 30; i++ {
		f.FeedUpdatedAt, f.RefAt = now.Add(-time.Minute), now.Add(-time.Minute)
		v := decideDCA(t, d, f, now)
		if v.Choice == decision.ChoiceBuy {
			n++
			f.LastBuyAt = ptime(now)
			f.BudgetLeft = new(big.Int).Sub(f.BudgetLeft, d.Size(f))
		} else if v.Hold != HoldBudgetSpent {
			t.Fatalf("unexpected hold %+v", v)
		}
		now = now.Add(6 * time.Hour)
	}
	if n != 20 {
		t.Fatalf("buys = %d, want 20", n)
	}
}
