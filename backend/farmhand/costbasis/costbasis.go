// Package costbasis is the deterministic cost basis of a Farmhand's own position in one asset: the weighted average
// cost of its own fills, the position they leave, and how far that position is up against its cost. Trench Digger's
// take-profit exit reads it, and the indexer and the web app can reuse it for display. design.md, "Trench Digger
// exit", states the exact rule; schemas/farmhands/costbasis-vectors.json holds the shared golden vectors.
//
// Inputs are on-chain facts only: each Fill is one Executed event under the Farmhand's own grants, with its exact raw
// amountIn and amountOut. All arithmetic is on big integers in raw token units; nothing is rounded until a value is
// turned into USD for display, and the take-profit test itself is an exact integer comparison.
//
// The method is weighted average cost:
//
//   - a buy adds its stable paid (amountIn) to the cost and its asset received (amountOut) to the position;
//   - a sell of q asset units removes cost × q / units from the cost, rounded down, so the remaining cost never
//     understates; the realized result is the stable received minus that removed cost;
//   - a sell larger than the position is an error: the Farmhand never sells more than it bought, so such a book is
//     not its own.
//
// Gas is paid by the operator, not the vault, so it is not part of the cost. The fees are what the on-chain amounts
// already carry: slippage and the adapter's spread.
package costbasis

import (
	"errors"
	"fmt"
	"math/big"
	"time"
)

// Side is a fill's direction against the stable token.
type Side string

const (
	// Buy spends the stable token (amountIn) for the asset (amountOut).
	Buy Side = "buy"
	// Sell spends the asset (amountIn) for the stable token (amountOut).
	Sell Side = "sell"
)

// Fill is one Executed event under the Farmhand's own grants for one vault and asset.
type Fill struct {
	Side Side `json:"side"`
	// Paid is the event's amountIn and Got its amountOut, in raw units of the token spent and received.
	Paid *big.Int `json:"paid"`
	Got  *big.Int `json:"got"`
	// TxHash and Block locate the event. They do not change the arithmetic.
	TxHash string `json:"txHash,omitempty"`
	Block  uint64 `json:"block,omitempty"`
	// At is when the fill's order was decided, when known.
	At time.Time `json:"at,omitzero"`
}

// Position is the result of a run of fills, oldest first. Every amount is in raw units: asset amounts in the asset's,
// stable amounts in the stable's.
type Position struct {
	// Units is the asset the Farmhand still holds from its own fills: bought minus sold.
	Units *big.Int `json:"units"`
	// Cost is the stable cost of Units at the weighted average: what its buys paid, less the cost its sells removed.
	Cost *big.Int `json:"cost"`
	// Bought and Sold are the asset received by buys and spent by sells.
	Bought *big.Int `json:"bought"`
	Sold   *big.Int `json:"sold"`
	// Paid is the stable paid by buys and Proceeds the stable received by sells.
	Paid     *big.Int `json:"paid"`
	Proceeds *big.Int `json:"proceeds"`
	// Realized is the sum over sells of proceeds minus the cost each removed. It can be negative.
	Realized *big.Int `json:"realized"`
	Buys     int      `json:"buys"`
	Sells    int      `json:"sells"`
	// BuysSinceSell counts the buys after the newest sell, or every buy when there was no sell.
	BuysSinceSell int `json:"buysSinceSell"`
}

// ErrOversell marks a sell larger than the position the fills before it built.
var ErrOversell = errors.New("costbasis: a sell is larger than the position")

// Compute folds fills, oldest first, into a position. It fails on a fill with an unknown side, a missing or negative
// amount, or a sell larger than the position.
func Compute(fills []Fill) (Position, error) {
	p := Position{Units: new(big.Int), Cost: new(big.Int), Bought: new(big.Int), Sold: new(big.Int), Paid: new(big.Int),
		Proceeds: new(big.Int), Realized: new(big.Int)}
	for i, f := range fills {
		if f.Paid == nil || f.Got == nil || f.Paid.Sign() < 0 || f.Got.Sign() < 0 {
			return Position{}, fmt.Errorf("costbasis: fill %d has a missing or negative amount", i)
		}
		switch f.Side {
		case Buy:
			p.Units.Add(p.Units, f.Got)
			p.Cost.Add(p.Cost, f.Paid)
			p.Bought.Add(p.Bought, f.Got)
			p.Paid.Add(p.Paid, f.Paid)
			p.Buys++
			p.BuysSinceSell++
		case Sell:
			if f.Paid.Cmp(p.Units) > 0 {
				return Position{}, fmt.Errorf("%w: fill %d sells %s of %s", ErrOversell, i, f.Paid, p.Units)
			}
			removed := new(big.Int)
			if p.Units.Sign() > 0 {
				// cost × q / units, rounded down; a sell of the whole position removes the whole cost.
				removed.Mul(p.Cost, f.Paid).Quo(removed, p.Units)
			}
			if f.Paid.Cmp(p.Units) == 0 {
				removed.Set(p.Cost)
			}
			p.Units.Sub(p.Units, f.Paid)
			p.Cost.Sub(p.Cost, removed)
			p.Sold.Add(p.Sold, f.Paid)
			p.Proceeds.Add(p.Proceeds, f.Got)
			p.Realized.Add(p.Realized, new(big.Int).Sub(f.Got, removed))
			p.Sells++
			p.BuysSinceSell = 0
		default:
			return Position{}, fmt.Errorf("costbasis: fill %d has unknown side %q", i, f.Side)
		}
	}
	return p, nil
}

// Prices are the fresh Chainlink USD prices with 8 decimals and the two tokens' decimals.
type Prices struct {
	AssetE8        int64 `json:"assetE8"`
	StableE8       int64 `json:"stableE8"`
	AssetDecimals  uint8 `json:"assetDecimals"`
	StableDecimals uint8 `json:"stableDecimals"`
}

// ErrPrice marks a missing, zero, or negative price, or decimals beyond 36. The caller holds.
var ErrPrice = errors.New("costbasis: no usable price")

// Progress is a position valued at Prices against a take-profit line.
type Progress struct {
	// BasisE8 is Cost in USD and ValueE8 is Units in USD, both with 8 decimals and rounded down, for display.
	BasisE8 int64 `json:"basisE8"`
	ValueE8 int64 `json:"valueE8"`
	// AvgCostE8 is the average cost of one whole asset token in USD with 8 decimals, rounded down; zero with no units.
	AvgCostE8 int64 `json:"avgCostE8"`
	// UpBps is how far the value is above the basis in basis points, rounded down (toward minus infinity). Zero with no
	// position.
	UpBps int64 `json:"upBps"`
	// TargetBps is the take-profit line, upPct × 100.
	TargetBps int64 `json:"targetBps"`
	// HasPosition is true when Units and Cost are both positive.
	HasPosition bool `json:"hasPosition"`
	// Reached is the exact test value × 100 ≥ basis × (100 + upPct), on unrounded integers. It equals
	// UpBps ≥ TargetBps.
	Reached bool `json:"reached"`
}

// Evaluate values p at pr against the take-profit line upPct. With no position it returns HasPosition false and
// Reached false.
//
// Both sides are compared in one exact unit, USD × 10^(8 + assetDecimals + stableDecimals):
//
//	value = units × assetE8 × 10^stableDecimals
//	basis = cost  × stableE8 × 10^assetDecimals
//
// Both use the stable's current price, so the result is the same as comparing in the stable token itself: the
// position's worth in stable against the stable it cost.
func Evaluate(p Position, pr Prices, upPct int64) (Progress, error) {
	if pr.AssetE8 <= 0 || pr.StableE8 <= 0 || pr.AssetDecimals > 36 || pr.StableDecimals > 36 {
		return Progress{}, ErrPrice
	}
	if p.Units == nil || p.Cost == nil || p.Units.Sign() < 0 || p.Cost.Sign() < 0 {
		return Progress{}, errors.New("costbasis: invalid position")
	}
	out := Progress{TargetBps: upPct * 100}
	out.BasisE8 = clampInt64(scale(p.Cost, pr.StableE8, pr.StableDecimals))
	out.ValueE8 = clampInt64(scale(p.Units, pr.AssetE8, pr.AssetDecimals))
	if p.Units.Sign() == 0 || p.Cost.Sign() == 0 {
		return out, nil
	}
	out.HasPosition = true
	value := new(big.Int).Mul(p.Units, big.NewInt(pr.AssetE8))
	value.Mul(value, pow10(pr.StableDecimals))
	basis := new(big.Int).Mul(p.Cost, big.NewInt(pr.StableE8))
	basis.Mul(basis, pow10(pr.AssetDecimals))
	// avg = cost × stableE8 × 10^assetDecimals / (units × 10^stableDecimals)
	avg := new(big.Int).Quo(basis, new(big.Int).Mul(p.Units, pow10(pr.StableDecimals)))
	out.AvgCostE8 = clampInt64(avg)
	// up = floor((value − basis) × 10000 / basis); big.Int.Div rounds toward minus infinity for a positive divisor.
	up := new(big.Int).Sub(value, basis)
	up.Mul(up, big.NewInt(10_000))
	up.Div(up, basis)
	out.UpBps = clampInt64(up)
	lhs := new(big.Int).Mul(value, big.NewInt(100))
	rhs := new(big.Int).Mul(basis, big.NewInt(100+upPct))
	out.Reached = lhs.Cmp(rhs) >= 0
	return out, nil
}

// SellAmount is the take-profit sale: sharePct percent of units, rounded down, and all of units at 100.
func SellAmount(units *big.Int, sharePct int64) *big.Int {
	if units == nil || units.Sign() <= 0 || sharePct <= 0 {
		return new(big.Int)
	}
	if sharePct >= 100 {
		return new(big.Int).Set(units)
	}
	out := new(big.Int).Mul(units, big.NewInt(sharePct))
	return out.Quo(out, big.NewInt(100))
}

// Sell grant sizing. The hire values the whole buy budget in the asset at the hire-time Chainlink prices,
//
//	atHire = buyBudget × stableE8 × 10^assetDecimals / (assetE8 × 10^stableDecimals)
//
// and sets the sell grant's per-trade cap to atHire × 110% and its total budget to atHire × 200%, each rounded up.
//
// A dip buyer buys below the hire price, so its position routinely outgrows atHire. The total budget covers every
// unit the buy budget can buy at an average price down to half the hire price, across every sale of the hire, and
// the per-trade cap is separate and smaller, so a large exit completes in several sales within the grant's rate
// window instead of one sale spending the whole budget. Below half the hire price the strategy sells what the grant
// allows and then holds with sell-permission-too-small until the owner raises the sell limit.
const (
	SellGrantPerTradePct = 110
	SellGrantTotalPct    = 200
)

// SellGrantLimits returns the sell grant a take-profit hire creates for one asset, in raw asset units:
//
//	maxAmountPerTrade = ceil(buyBudget × stableE8 × 10^assetDecimals × 110 / (assetE8 × 10^stableDecimals × 100))
//	totalBudget       = ceil(buyBudget × stableE8 × 10^assetDecimals × 200 / (assetE8 × 10^stableDecimals × 100))
func SellGrantLimits(buyBudget *big.Int, pr Prices) (maxPerTrade, total *big.Int, err error) {
	if pr.AssetE8 <= 0 || pr.StableE8 <= 0 || pr.AssetDecimals > 36 || pr.StableDecimals > 36 {
		return nil, nil, ErrPrice
	}
	if buyBudget == nil || buyBudget.Sign() < 0 {
		return nil, nil, errors.New("costbasis: invalid buy budget")
	}
	at := func(pct int64) *big.Int {
		num := new(big.Int).Mul(buyBudget, big.NewInt(pr.StableE8))
		num.Mul(num, pow10(pr.AssetDecimals))
		num.Mul(num, big.NewInt(pct))
		den := new(big.Int).Mul(big.NewInt(pr.AssetE8), pow10(pr.StableDecimals))
		den.Mul(den, big.NewInt(100))
		q, m := new(big.Int).QuoRem(num, den, new(big.Int))
		if m.Sign() > 0 {
			q.Add(q, big.NewInt(1))
		}
		return q
	}
	return at(SellGrantPerTradePct), at(SellGrantTotalPct), nil
}

// Exit is the state of a take-profit exit on a position: the sale in progress under the current settings, if any.
// The sale in progress is the run of sells at the end of the fills, with no buy after them, from its first sell at
// or after the time the current settings took effect. Its target is sharePct percent of the units held just before
// that sell (all of them at 100), and it is done once the run has sold the target. Sells under earlier settings are
// never part of it: they count in the position, and new owner settings start a fresh exit on what is left.
type Exit struct {
	// Open is true when such a run exists.
	Open bool `json:"open"`
	// Target, Sold, and Remaining are the run's target, what it sold, and what is left, in raw asset units.
	// Remaining is never above the units still held.
	Target    *big.Int `json:"target"`
	Sold      *big.Int `json:"sold"`
	Remaining *big.Int `json:"remaining"`
	// Start is the index in the fills of the run's first sell.
	Start int `json:"start"`
}

// ExitOf finds the sale in progress at the end of fills for a take-profit of sharePct under settings that took
// effect at since; a zero since counts every sell. Fills must Compute.
func ExitOf(fills []Fill, sharePct int64, since time.Time) (Exit, error) {
	e := Exit{Target: new(big.Int), Sold: new(big.Int), Remaining: new(big.Int), Start: -1}
	i := len(fills)
	for i > 0 && fills[i-1].Side == Sell {
		i--
	}
	for i < len(fills) && fills[i].At.Before(since) {
		i++
	}
	if i == len(fills) {
		return e, nil
	}
	before, err := Compute(fills[:i])
	if err != nil {
		return Exit{}, err
	}
	after, err := Compute(fills)
	if err != nil {
		return Exit{}, err
	}
	e.Open, e.Start = true, i
	e.Target = SellAmount(before.Units, sharePct)
	e.Sold = new(big.Int).Sub(after.Sold, before.Sold)
	if e.Sold.Cmp(e.Target) < 0 {
		e.Remaining.Sub(e.Target, e.Sold)
	}
	if e.Remaining.Cmp(after.Units) > 0 {
		e.Remaining.Set(after.Units)
	}
	return e, nil
}

// scale is v raw units at priceE8 in USD with 8 decimals, rounded down.
func scale(v *big.Int, priceE8 int64, decimals uint8) *big.Int {
	out := new(big.Int).Mul(v, big.NewInt(priceE8))
	return out.Quo(out, pow10(decimals))
}

func clampInt64(v *big.Int) int64 {
	switch {
	case v.IsInt64():
		return v.Int64()
	case v.Sign() > 0:
		return 1<<63 - 1
	default:
		return -1 << 63
	}
}

func pow10(n uint8) *big.Int { return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil) }
