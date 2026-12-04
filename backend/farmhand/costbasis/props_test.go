package costbasis

import (
	"math/big"
	"math/rand/v2"
	"testing"
)

// randomBuys returns n buys with random positive amounts.
func randomBuys(r *rand.Rand, n int) []Fill {
	out := make([]Fill, n)
	for i := range out {
		out[i] = Fill{Side: Buy, Paid: big.NewInt(1 + r.Int64N(1e12)), Got: big.NewInt(1 + r.Int64N(1e18))}
	}
	return out
}

// TestPropertyBuyOrderDoesNotChangeBasis: buys commute; any order gives the same units and cost.
func TestPropertyBuyOrderDoesNotChangeBasis(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	for range 500 {
		buys := randomBuys(r, 1+r.IntN(8))
		a, err := Compute(buys)
		if err != nil {
			t.Fatal(err)
		}
		shuffled := append([]Fill(nil), buys...)
		r.Shuffle(len(shuffled), func(i, j int) { shuffled[i], shuffled[j] = shuffled[j], shuffled[i] })
		b, err := Compute(shuffled)
		if err != nil {
			t.Fatal(err)
		}
		if a.Units.Cmp(b.Units) != 0 || a.Cost.Cmp(b.Cost) != 0 {
			t.Fatalf("order changed the basis: %v/%v vs %v/%v", a.Units, a.Cost, b.Units, b.Cost)
		}
	}
}

// TestPropertySellAtBasisRealizesZero: proceeds equal to the cost a sale removes realize exactly zero, for any share.
func TestPropertySellAtBasisRealizesZero(t *testing.T) {
	r := rand.New(rand.NewPCG(3, 4))
	for range 500 {
		buys := randomBuys(r, 1+r.IntN(5))
		p, _ := Compute(buys)
		q := randBelow(r, p.Units)
		q.Add(q, big.NewInt(1)) // 1..units
		removed := new(big.Int).Mul(p.Cost, q)
		removed.Quo(removed, p.Units)
		if q.Cmp(p.Units) == 0 {
			removed.Set(p.Cost)
		}
		after, err := Compute(append(buys, Fill{Side: Sell, Paid: q, Got: removed}))
		if err != nil {
			t.Fatal(err)
		}
		if after.Realized.Sign() != 0 {
			t.Fatalf("selling at the basis realized %v", after.Realized)
		}
	}
}

// TestPropertyInvariants: random buys and sells never leave a negative basis, and the position never exceeds bought
// minus sold.
func TestPropertyInvariants(t *testing.T) {
	r := rand.New(rand.NewPCG(5, 6))
	for range 300 {
		var fills []Fill
		for range 1 + r.IntN(20) {
			p, _ := Compute(fills)
			if r.IntN(3) == 0 && p.Units.Sign() > 0 {
				q := randBelow(r, p.Units)
				q.Add(q, big.NewInt(1))
				fills = append(fills, Fill{Side: Sell, Paid: q, Got: big.NewInt(r.Int64N(1e12))})
			} else {
				fills = append(fills, randomBuys(r, 1)...)
			}
			p, err := Compute(fills)
			if err != nil {
				t.Fatal(err)
			}
			if p.Cost.Sign() < 0 || p.Units.Sign() < 0 {
				t.Fatalf("negative basis or position: %v %v", p.Cost, p.Units)
			}
			if lim := new(big.Int).Sub(p.Bought, p.Sold); p.Units.Cmp(lim) > 0 {
				t.Fatalf("position %v above bought minus sold %v", p.Units, lim)
			}
			if p.Units.Sign() == 0 && p.Cost.Sign() != 0 {
				t.Fatalf("a closed position kept cost %v", p.Cost)
			}
		}
	}
}

// TestPropertyThresholdMonotonic: as the price rises one E8 step at a time, upBps never falls and reached flips from
// false to true exactly once, at the first price where upBps reaches the target.
func TestPropertyThresholdMonotonic(t *testing.T) {
	p, _ := Compute([]Fill{{Side: Buy, Paid: big.NewInt(20_000000), Got: big.NewInt(40000)}, {Side: Buy, Paid: big.NewInt(20_000000), Got: big.NewInt(50000)}})
	pr := Prices{StableE8: 1e8, AssetDecimals: 8, StableDecimals: 6}
	prevUp, flips, prevReached := int64(-1<<62), 0, false
	for price := int64(4888888888000); price <= 4888888890000; price++ {
		pr.AssetE8 = price
		g, err := Evaluate(p, pr, 10)
		if err != nil {
			t.Fatal(err)
		}
		if g.UpBps < prevUp {
			t.Fatalf("upBps fell at %d", price)
		}
		if g.Reached != (g.UpBps >= g.TargetBps) {
			t.Fatalf("reached and upBps disagree at %d", price)
		}
		if g.Reached != prevReached {
			flips++
			if !g.Reached {
				t.Fatalf("reached turned off at %d", price)
			}
			if price != 4888888888889 {
				t.Fatalf("reached first at %d, want 4888888888889", price)
			}
		}
		prevUp, prevReached = g.UpBps, g.Reached
	}
	if flips != 1 {
		t.Fatalf("flips = %d", flips)
	}
}

func TestEvaluateRejectsStalePrices(t *testing.T) {
	p, _ := Compute([]Fill{{Side: Buy, Paid: big.NewInt(1), Got: big.NewInt(1)}})
	for _, pr := range []Prices{{AssetE8: 0, StableE8: 1}, {AssetE8: 1, StableE8: 0}, {AssetE8: -1, StableE8: 1}, {AssetE8: 1, StableE8: 1, AssetDecimals: 37}} {
		if _, err := Evaluate(p, pr, 10); err == nil {
			t.Fatalf("Evaluate(%+v) passed", pr)
		}
	}
}

func TestComputeRejectsBadFills(t *testing.T) {
	for _, f := range []Fill{{Side: Buy, Paid: nil, Got: big.NewInt(1)}, {Side: Buy, Paid: big.NewInt(-1), Got: big.NewInt(1)},
		{Side: "swap", Paid: big.NewInt(1), Got: big.NewInt(1)}} {
		if _, err := Compute([]Fill{f}); err == nil {
			t.Fatalf("Compute(%+v) passed", f)
		}
	}
}

// FuzzCompute checks the invariants on arbitrary fill sequences.
func FuzzCompute(f *testing.F) {
	f.Add([]byte{1, 200, 7, 0, 3, 9, 1, 50, 2})
	f.Fuzz(func(t *testing.T, b []byte) {
		var fills []Fill
		for i := 0; i+2 < len(b) && len(fills) < 32; i += 3 {
			side := Buy
			if b[i]%3 == 0 {
				side = Sell
			}
			fills = append(fills, Fill{Side: side, Paid: big.NewInt(int64(b[i+1])), Got: big.NewInt(int64(b[i+2]))})
		}
		p, err := Compute(fills)
		if err != nil {
			return
		}
		if p.Cost.Sign() < 0 || p.Units.Sign() < 0 || p.Units.Cmp(new(big.Int).Sub(p.Bought, p.Sold)) > 0 {
			t.Fatalf("invariant broken: %+v", p)
		}
	})
}

// randBelow returns a random integer in [0, n) for n up to 2^126.
func randBelow(r *rand.Rand, n *big.Int) *big.Int {
	v := new(big.Int).Lsh(new(big.Int).SetUint64(r.Uint64()), 64)
	v.Or(v, new(big.Int).SetUint64(r.Uint64()))
	return v.Mod(v, n)
}
