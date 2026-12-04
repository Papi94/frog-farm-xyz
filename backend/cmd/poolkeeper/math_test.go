package main

import (
	"math"
	"math/big"
	"path/filepath"
	"testing"
	"time"
)

func bi(s string) *big.Int {
	v, ok := new(big.Int).SetString(s, 10)
	if !ok {
		panic(s)
	}
	return v
}

// The Base Sepolia pool (deploy/records/84532/uniswap-pool-1796412046.json): token0 tUSDC (6), token1 tWBTC (8),
// initialized from Chainlink USDC / USD 0.99965747 and BTC / USD 49,483.91781158 at sqrtPriceX96
// 3561009670760922057897163404, with liquidity 89892521996.
var (
	initSqrt  = bi("3561009670760922057897163404")
	liquidity = bi("89892521996")
)

func TestTargetMatchesThePoolInitialization(t *testing.T) {
	got, err := targetSqrtPriceX96(big.NewInt(99_965_747), 8, 6, big.NewInt(4_948_391_781_158), 8, 8)
	if err != nil {
		t.Fatal(err)
	}
	if d := deviationBps(got, initSqrt); d != 0 {
		t.Fatalf("target %s is %d bps from the init price", got, d)
	}
	if p := humanPrice(got, 6, 8); math.Abs(p-49_500.8733) > 0.01 {
		t.Fatalf("price %f", p)
	}
	if _, err := targetSqrtPriceX96(big.NewInt(0), 8, 6, big.NewInt(1), 8, 8); err == nil {
		t.Fatal("zero answer accepted")
	}
}

func TestDeviation(t *testing.T) {
	// The drift seen on 2026-12-04: pool 49,501.37 against Chainlink 48,391.97 tUSDC per tWBTC. Measured on the pool's
	// own price (tWBTC per tUSDC) that is 224 bps; in tUSDC per tWBTC it is 229.
	pool := initSqrt
	target, _ := targetSqrtPriceX96(big.NewInt(1e8), 8, 6, big.NewInt(4_839_197_000_000), 8, 8)
	target2, _ := targetSqrtPriceX96(big.NewInt(1e8), 8, 6, big.NewInt(4_950_137_000_000), 8, 8)
	if d := deviationBps(pool, target2); d > 1 {
		t.Fatalf("same price: %d bps", d)
	}
	if d := deviationBps(pool, target); d != 224 {
		t.Fatalf("drift: %d bps", d)
	}
}

// Applying a move with the pool's own formulas lands on the target.
func TestMoveLandsOnTarget(t *testing.T) {
	for _, priceE8 := range []int64{4_839_197_000_000, 5_100_000_000_000} {
		target, _ := targetSqrtPriceX96(big.NewInt(1e8), 8, 6, big.NewInt(priceE8), 8, 8)
		mv := moveTo(liquidity, initSqrt, target)
		var after *big.Int
		if !mv.ZeroForOne {
			// token1 in: S' = S + Δ1·Q96/L.
			after = new(big.Int).Add(initSqrt, new(big.Int).Div(new(big.Int).Mul(mv.In, q96), liquidity))
		} else {
			// token0 in: S' = L·Q96·S / (L·Q96 + Δ0·S).
			lq := new(big.Int).Mul(liquidity, q96)
			after = new(big.Int).Div(new(big.Int).Mul(lq, initSqrt), new(big.Int).Add(lq, new(big.Int).Mul(mv.In, initSqrt)))
		}
		if d := deviationBps(after, target); d != 0 {
			t.Fatalf("price %d: lands %d bps away", priceE8, d)
		}
		// BTC fell from 49,501 to 48,392: sell tWBTC (token1 in). BTC rose to 51,000: sell tUSDC (token0 in).
		if (priceE8 < 4_950_000_000_000) == mv.ZeroForOne {
			t.Fatalf("price %d: wrong direction", priceE8)
		}
	}
	// The 2026-12-04 re-centre needed 46,050,017 raw tWBTC before the fee (0.4605 tWBTC).
	target, _ := targetSqrtPriceX96(big.NewInt(99_965_747), 8, 6, big.NewInt(4_837_540_000_000), 8, 8)
	mv := moveTo(liquidity, initSqrt, target)
	if mv.In.Cmp(big.NewInt(40_000_000)) < 0 || mv.In.Cmp(big.NewInt(50_000_000)) > 0 {
		t.Fatalf("re-centre input %s", mv.In)
	}
}

func TestFeeReservesAndCaps(t *testing.T) {
	if got := withFee(big.NewInt(999_500), 500); got.Cmp(big.NewInt(1_000_000)) != 0 {
		t.Fatalf("withFee %s", got)
	}
	r0, r1 := reserves(liquidity, initSqrt)
	// About 2,000,000 tUSDC and 40.40 tWBTC.
	if r0.Cmp(bi("1999000000000")) < 0 || r0.Cmp(bi("2001000000000")) > 0 || r1.Cmp(big.NewInt(4_030_000_000)) < 0 || r1.Cmp(big.NewInt(4_050_000_000)) > 0 {
		t.Fatalf("reserves %s %s", r0, r1)
	}
	if got := fraction(r1, 200); got.Cmp(new(big.Int).Div(r1, big.NewInt(50))) != 0 {
		t.Fatalf("2%% of r1 = %s", got)
	}
	m, capped := minBig(big.NewInt(10), big.NewInt(7), big.NewInt(9))
	if m.Int64() != 7 || !capped {
		t.Fatal("minBig")
	}
	if m, capped := minBig(big.NewInt(5), big.NewInt(7)); m.Int64() != 5 || capped {
		t.Fatal("minBig uncapped")
	}
}

func TestTickAt(t *testing.T) {
	// slot0 reported tick -62049 at the init price and -61823 after the 2026-12-04 re-centre.
	if got := tickAt(initSqrt); got != -62049 {
		t.Fatalf("tick %d", got)
	}
	if got := tickAt(bi("3601578723715648196207998247")); got != -61823 {
		t.Fatalf("tick %d", got)
	}
}

func TestStateRolloverAndCaps(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	s, err := loadState(path)
	if err != nil {
		t.Fatal(err)
	}
	day1 := time.Date(2026, 12, 4, 23, 59, 0, 0, time.UTC)
	s.rollover(day1)
	s.addSpent(1, big.NewInt(100))
	s.addSpent(1, big.NewInt(50))
	s.record(day1, "swapped", "outside-threshold", nil, false)
	if err := s.save(path); err != nil {
		t.Fatal(err)
	}
	s, _ = loadState(path)
	s.rollover(day1)
	if s.spent(1).Int64() != 150 || s.spent(0).Sign() != 0 || s.Swaps != 2 || len(s.Runs) != 1 {
		t.Fatalf("%+v", s)
	}
	s.rollover(day1.Add(2 * time.Minute))
	if s.spent(1).Sign() != 0 || s.Swaps != 0 || s.Day != "2026-12-05" {
		t.Fatalf("no rollover: %+v", s)
	}
	for i := 0; i < maxRuns+10; i++ {
		s.record(day1, "in-band", "", nil, false)
	}
	if len(s.Runs) != maxRuns {
		t.Fatalf("%d runs kept", len(s.Runs))
	}
}

// A large gap closes in steps: each moves the spot stepBps toward the target, the last lands on it.
func TestStepTarget(t *testing.T) {
	// Chainlink 47,767.54 against the pool at 48,391.97 (about 129 bps).
	target, _ := targetSqrtPriceX96(big.NewInt(1e8), 8, 6, big.NewInt(4_776_754_000_000), 8, 8)
	pool := bi("3601578723715648196207998247")
	steps := 0
	for cur := pool; deviationBps(cur, target) > 0; steps++ {
		next := stepTarget(cur, target, 40)
		if moved := deviationBps(next, cur); moved > 40 {
			t.Fatalf("step %d moved %d bps", steps, moved)
		}
		if (target.Cmp(cur) > 0) != (next.Cmp(cur) > 0) {
			t.Fatalf("step %d moved away from the target", steps)
		}
		// moveTo on the step lands exactly on it.
		mv := moveTo(liquidity, cur, next)
		if mv.ZeroForOne {
			lq := new(big.Int).Mul(liquidity, q96)
			cur = new(big.Int).Div(new(big.Int).Mul(lq, cur), new(big.Int).Add(lq, new(big.Int).Mul(mv.In, cur)))
		} else {
			cur = new(big.Int).Add(cur, new(big.Int).Div(new(big.Int).Mul(mv.In, q96), liquidity))
		}
		if deviationBps(cur, next) != 0 || steps > 10 {
			t.Fatalf("step %d: lands %d bps from its limit", steps, deviationBps(cur, next))
		}
	}
	if steps != 4 { // 39 + 39 + 39 + the rest, out of about 127 bps on the pool's own price
		t.Fatalf("%d steps", steps)
	}
	// Within one step the target itself is returned.
	if got := stepTarget(pool, pool, 40); got.Cmp(pool) != 0 {
		t.Fatal("in-step target changed")
	}
}

func TestStateGasBudget(t *testing.T) {
	s := &state{In0: "0", In1: "0"}
	day := time.Date(2026, 12, 5, 1, 0, 0, 0, time.UTC)
	s.rollover(day)
	s.addGas(big.NewInt(761_811_398_926))
	s.addGas(nil)
	s.addGas(big.NewInt(348_759_505_520))
	if s.gas().String() != "1110570904446" {
		t.Fatalf("gas %s", s.gas())
	}
	s.rollover(day.Add(24 * time.Hour))
	if s.gas().Sign() != 0 {
		t.Fatal("gas not reset at the new UTC day")
	}
}
