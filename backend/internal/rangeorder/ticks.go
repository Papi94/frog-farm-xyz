package rangeorder

import (
	"errors"
	"math"
	"math/big"
)

// Uniswap's tick bounds.
const (
	MinTick = -887272
	MaxTick = 887272
)

// E8 is the fixed-point scale for prices (quote per asset) in plans and reports.
const E8 = 100_000_000

var logTickBase = math.Log(1.0001)

// Ticks live in two spaces here. A pool tick is Uniswap's tick, the log base 1.0001 of the raw token1 per raw token0
// price. An asset tick is the pool tick oriented so it rises with the asset's price: equal to the pool tick when the
// asset is token0, its negation when the asset is token1. Planning happens in asset ticks, so buy bands are always
// below and sell bands always above, whatever the pool's token order. One tick is about one basis point.

// AssetTick converts a pool tick to the asset tick.
func AssetTick(poolTick int32, assetIsToken0 bool) int32 {
	if assetIsToken0 {
		return poolTick
	}
	return -poolTick
}

// PoolTick converts an asset tick back to the pool tick. It is its own inverse.
func PoolTick(assetTick int32, assetIsToken0 bool) int32 { return AssetTick(assetTick, assetIsToken0) }

// AssetTickOfPrice returns the exact (fractional) asset tick of a price in quote per asset, scaled by 1e8, for the
// given token decimals.
func AssetTickOfPrice(priceE8 *big.Int, assetDecimals, quoteDecimals uint8) (float64, error) {
	if priceE8 == nil || priceE8.Sign() <= 0 {
		return 0, errors.New("price must be positive")
	}
	p, _ := new(big.Float).SetInt(priceE8).Float64()
	raw := math.Log(p/E8) + float64(int(quoteDecimals)-int(assetDecimals))*math.Ln10
	return raw / logTickBase, nil
}

// PriceE8OfAssetTick returns the price in quote per asset, scaled by 1e8, at an asset tick.
func PriceE8OfAssetTick(t int32, assetDecimals, quoteDecimals uint8) *big.Int {
	lg := float64(t)*logTickBase + float64(int(assetDecimals)-int(quoteDecimals))*math.Ln10 + 8*math.Ln10
	f := math.Exp(lg)
	if math.IsInf(f, 0) || math.IsNaN(f) {
		return new(big.Int)
	}
	out, _ := new(big.Float).SetFloat64(math.Round(f)).Int(nil)
	return out
}

// floorTo rounds t down to a multiple of s (s > 0).
func floorTo(t, s int32) int32 {
	q := t / s
	if t%s != 0 && t < 0 {
		q--
	}
	return q * s
}

// ceilTo rounds t up to a multiple of s (s > 0).
func ceilTo(t, s int32) int32 {
	q := t / s
	if t%s != 0 && t > 0 {
		q++
	}
	return q * s
}

// GapBps returns |a − b| / b in basis points, rounded up, so a gap at exactly a limit never reads as below it.
func GapBps(a, b *big.Int) int64 {
	if a == nil || b == nil || b.Sign() <= 0 {
		return math.MaxInt32
	}
	d := new(big.Int).Sub(a, b)
	d.Abs(d).Mul(d, big.NewInt(10_000))
	q, r := new(big.Int).QuoRem(d, b, new(big.Int))
	if r.Sign() != 0 {
		q.Add(q, big.NewInt(1))
	}
	if !q.IsInt64() || q.Int64() > math.MaxInt32 {
		return math.MaxInt32
	}
	return q.Int64()
}

// UsdE6 values a raw token amount at a USD price scaled by 1e8, rounded down.
func UsdE6(amount *big.Int, decimals uint8, usdE8 *big.Int) *big.Int {
	if amount == nil || usdE8 == nil {
		return new(big.Int)
	}
	v := new(big.Int).Mul(amount, usdE8)
	return v.Quo(v, new(big.Int).Mul(pow10(decimals), big.NewInt(100)))
}

// AmountForUsdE6 converts a USD value scaled by 1e6 to raw token units at a USD price scaled by 1e8, rounded down.
func AmountForUsdE6(usdE6 *big.Int, decimals uint8, usdE8 *big.Int) *big.Int {
	if usdE6 == nil || usdE8 == nil || usdE8.Sign() <= 0 {
		return new(big.Int)
	}
	v := new(big.Int).Mul(usdE6, pow10(decimals))
	v.Mul(v, big.NewInt(100))
	return v.Quo(v, usdE8)
}

// QuotePerAssetE8 is the oracle price of the asset in quote units, scaled by 1e8: assetUsd / quoteUsd.
func QuotePerAssetE8(assetUsdE8, quoteUsdE8 *big.Int) *big.Int {
	if assetUsdE8 == nil || quoteUsdE8 == nil || quoteUsdE8.Sign() <= 0 {
		return new(big.Int)
	}
	v := new(big.Int).Mul(assetUsdE8, big.NewInt(E8))
	return v.Quo(v, quoteUsdE8)
}

func pow10(n uint8) *big.Int { return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil) }
