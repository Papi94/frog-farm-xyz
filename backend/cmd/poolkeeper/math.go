package main

import (
	"errors"
	"math"
	"math/big"
)

// Pure Uniswap v3 price math for one full-range-style pool, on big integers. Prices are raw token1 per raw token0,
// as the pool stores them; sqrt prices are Q64.96.

var (
	q96  = new(big.Int).Lsh(big.NewInt(1), 96)
	q192 = new(big.Int).Lsh(big.NewInt(1), 192)
	bps  = big.NewInt(10_000)
	pips = big.NewInt(1_000_000) // Uniswap fee unit
)

func pow10(n int) *big.Int { return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil) }

// targetSqrtPriceX96 is the sqrt price at which one raw unit of token0 is worth its Chainlink value in token1:
// price = (answer0 / 10^feedDec0 / 10^dec0) / (answer1 / 10^feedDec1 / 10^dec1).
func targetSqrtPriceX96(answer0 *big.Int, feedDec0, dec0 int, answer1 *big.Int, feedDec1, dec1 int) (*big.Int, error) {
	if answer0.Sign() <= 0 || answer1.Sign() <= 0 {
		return nil, errors.New("non-positive feed answer")
	}
	num := new(big.Int).Mul(answer0, pow10(feedDec1+dec1))
	den := new(big.Int).Mul(answer1, pow10(feedDec0+dec0))
	priceX192 := new(big.Int).Div(new(big.Int).Mul(num, q192), den)
	s := new(big.Int).Sqrt(priceX192)
	if s.Sign() == 0 {
		return nil, errors.New("target price rounds to zero")
	}
	return s, nil
}

// deviationBps is |price/target - 1| in basis points, rounded down, where price = (sqrtP/sqrtTarget)^2.
func deviationBps(sqrtP, sqrtTarget *big.Int) int64 {
	p := new(big.Int).Mul(sqrtP, sqrtP)
	t := new(big.Int).Mul(sqrtTarget, sqrtTarget)
	d := new(big.Int).Sub(p, t)
	d.Abs(d)
	d.Mul(d, bps)
	d.Div(d, t)
	if !d.IsInt64() {
		return math.MaxInt64
	}
	return d.Int64()
}

// move is the swap that takes the pool from sqrtP to sqrtTarget within its current liquidity L (no tick crossing; a
// full-range position never crosses one). ZeroForOne is true when token0 goes in, which lowers the price.
type move struct {
	ZeroForOne bool
	// In is the input before the pool fee, rounded up; Out is the output, rounded down.
	In, Out *big.Int
}

func moveTo(liquidity, sqrtP, sqrtTarget *big.Int) move {
	diff := new(big.Int).Sub(sqrtTarget, sqrtP)
	if diff.Sign() >= 0 {
		// token1 in: Δ1 = L·ΔS / Q96; token0 out: Δ0 = L·Q96·ΔS / (S·St).
		return move{ZeroForOne: false, In: mulDivUp(liquidity, diff, q96), Out: amount0(liquidity, diff, sqrtP, sqrtTarget, false)}
	}
	diff.Neg(diff)
	return move{ZeroForOne: true, In: amount0(liquidity, diff, sqrtP, sqrtTarget, true), Out: new(big.Int).Div(new(big.Int).Mul(liquidity, diff), q96)}
}

func amount0(liquidity, diff, a, b *big.Int, up bool) *big.Int {
	num := new(big.Int).Mul(new(big.Int).Mul(liquidity, q96), diff)
	den := new(big.Int).Mul(a, b)
	if up {
		return ceilDiv(num, den)
	}
	return num.Div(num, den)
}

func mulDivUp(a, b, d *big.Int) *big.Int { return ceilDiv(new(big.Int).Mul(a, b), d) }

func ceilDiv(n, d *big.Int) *big.Int {
	q, r := new(big.Int).QuoRem(n, d, new(big.Int))
	if r.Sign() != 0 {
		q.Add(q, big.NewInt(1))
	}
	return q
}

// withFee is the gross input whose net after a fee of feePips (500 = 0.05%) is at least net.
func withFee(net *big.Int, feePips int64) *big.Int {
	return ceilDiv(new(big.Int).Mul(net, pips), new(big.Int).Sub(pips, big.NewInt(feePips)))
}

// reserves are the pool's virtual reserves at sqrtP: L·Q96/S of token0 and L·S/Q96 of token1. For a full-range
// position they equal the real ones.
func reserves(liquidity, sqrtP *big.Int) (r0, r1 *big.Int) {
	r0 = new(big.Int).Div(new(big.Int).Mul(liquidity, q96), sqrtP)
	r1 = new(big.Int).Div(new(big.Int).Mul(liquidity, sqrtP), q96)
	return r0, r1
}

// fraction is x · numBps / 10_000, rounded down.
func fraction(x *big.Int, numBps int64) *big.Int {
	return new(big.Int).Div(new(big.Int).Mul(x, big.NewInt(numBps)), bps)
}

// tickAt is the pool tick for a sqrt price: floor(log_1.0001(price)). float64 precision is enough to tell whether a
// re-centre changes the tick; the swap itself uses the exact sqrt price limit.
func tickAt(sqrtP *big.Int) int64 {
	f, _ := new(big.Float).Quo(new(big.Float).SetInt(sqrtP), new(big.Float).SetInt(q96)).Float64()
	return int64(math.Floor(2 * math.Log(f) / math.Log(1.0001)))
}

// humanPrice is token0 per whole token1 in whole units (tUSDC per tWBTC here), for logs only.
func humanPrice(sqrtP *big.Int, dec0, dec1 int) float64 {
	f, _ := new(big.Float).Quo(new(big.Float).SetInt(sqrtP), new(big.Float).SetInt(q96)).Float64()
	p := f * f // raw token1 per raw token0
	return math.Pow10(dec1-dec0) / p
}

// stepTarget limits a re-centre to one step: when target is more than stepBps from sqrtP, it returns the sqrt price
// stepBps from sqrtP toward target, so the spot never jumps further than that in one run and a time-weighted average
// can follow. Otherwise it returns target.
func stepTarget(sqrtP, target *big.Int, stepBps int64) *big.Int {
	if deviationBps(sqrtP, target) <= stepBps {
		return new(big.Int).Set(target)
	}
	factor := 10_000 + stepBps
	if target.Cmp(sqrtP) < 0 {
		factor = 10_000 - stepBps
	}
	p := new(big.Int).Mul(sqrtP, sqrtP)
	p.Mul(p, big.NewInt(factor))
	p.Div(p, bps)
	return p.Sqrt(p)
}
