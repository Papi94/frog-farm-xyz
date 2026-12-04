// Package book computes a trading Farmhand's own result from the chain only: the Executed events on its grants, each
// valued at the Chainlink round that was current at its block, with the quote token counted as $1. Owner deposits and
// withdrawals never enter, because they are not Executed events. Everything here is a pure function of the fills and
// the prices it is given; reader.go fetches them.
package book

import (
	"errors"
	"fmt"
	"math/big"
	"sort"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// Side is a fill's direction relative to the asset.
type Side string

const (
	SideBuy  Side = "buy"
	SideSell Side = "sell"
)

// Fill is one Executed event on the Farmhand's own grants. Amounts are token base units. PriceE8 is the Chainlink
// asset/USD answer (8 decimals) of the round current at the fill's block.
type Fill struct {
	Block    uint64      `json:"block"`
	LogIndex uint        `json:"logIndex"`
	Time     time.Time   `json:"time"`
	TxHash   common.Hash `json:"tx"`
	GrantID  *big.Int    `json:"grantId"`
	Side     Side        `json:"side"`
	// AmountIn and AmountOut are what the vault paid and received.
	AmountIn  *big.Int `json:"amountIn"`
	AmountOut *big.Int `json:"amountOut"`
	PriceE8   int64    `json:"priceE8"`
	RoundID   *big.Int `json:"roundId"`
}

// Tokens are the pair's decimals.
type Tokens struct {
	QuoteDecimals uint8
	BaseDecimals  uint8
}

// Book is the ordered fills of one Farmhand on one field (vault and pair), across permit renewals, from its hire.
type Book struct {
	Tokens Tokens
	// Hire is the hire time and HirePriceE8 the asset price current then. Units the Farmhand sells beyond what it
	// bought (inventory it found at hire) use the hire price as their cost basis.
	Hire        time.Time
	HirePriceE8 int64
	Fills       []Fill
}

// Validate checks the book's shape: known sides, positive amounts and prices, and fills in chain order at or after
// the hire.
func (b Book) Validate() error {
	if b.Tokens.QuoteDecimals > 36 || b.Tokens.BaseDecimals > 36 {
		return errors.New("token decimals out of range")
	}
	if b.Hire.IsZero() || b.HirePriceE8 <= 0 {
		return errors.New("book needs a hire time and price")
	}
	for i, f := range b.Fills {
		if f.Side != SideBuy && f.Side != SideSell {
			return fmt.Errorf("fill %d: unknown side %q", i, f.Side)
		}
		if f.AmountIn == nil || f.AmountOut == nil || f.AmountIn.Sign() <= 0 || f.AmountOut.Sign() <= 0 || f.PriceE8 <= 0 {
			return fmt.Errorf("fill %d: amounts and price must be positive", i)
		}
		if f.Time.Before(b.Hire) {
			return fmt.Errorf("fill %d is before the hire", i)
		}
		if i > 0 {
			p := b.Fills[i-1]
			if f.Block < p.Block || (f.Block == p.Block && f.LogIndex <= p.LogIndex) || f.Time.Before(p.Time) {
				return fmt.Errorf("fill %d is out of chain order", i)
			}
		}
	}
	return nil
}

// Sort orders fills by block and log index.
func Sort(fills []Fill) {
	sort.SliceStable(fills, func(i, j int) bool {
		if fills[i].Block != fills[j].Block {
			return fills[i].Block < fills[j].Block
		}
		return fills[i].LogIndex < fills[j].LogIndex
	})
}

var (
	e6 = big.NewInt(1_000_000)
	e8 = big.NewInt(100_000_000)
)

func pow10(n uint8) *big.Int { return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil) }

// quoteUSD is a quote amount in USD (the quote token counts as $1).
func (b Book) quoteUSD(amount *big.Int) *big.Rat {
	return new(big.Rat).SetFrac(amount, pow10(b.Tokens.QuoteDecimals))
}

// baseUSD values a base amount (may be negative) at an 8-decimal price.
func (b Book) baseUSD(units *big.Int, priceE8 int64) *big.Rat {
	num := new(big.Int).Mul(units, big.NewInt(priceE8))
	return new(big.Rat).SetFrac(num, new(big.Int).Mul(pow10(b.Tokens.BaseDecimals), e8))
}

// ToE6 rounds a USD amount to micro-dollars, half away from zero.
func ToE6(r *big.Rat) int64 {
	x := new(big.Rat).Mul(r, new(big.Rat).SetInt(e6))
	num, den := new(big.Int).Set(x.Num()), x.Denom()
	neg := num.Sign() < 0
	num.Abs(num)
	q, rem := new(big.Int).QuoRem(num, den, new(big.Int))
	if new(big.Int).Mul(rem, big.NewInt(2)).Cmp(den) >= 0 {
		q.Add(q, big.NewInt(1))
	}
	if neg {
		q.Neg(q)
	}
	if !q.IsInt64() {
		if neg {
			return -1 << 62
		}
		return 1 << 62
	}
	return q.Int64()
}

// FeeE6 is a fill's cost against the oracle at its block: what the vault paid minus the oracle value of what it got.
// On Hedera's demo adapter this is exactly its spread.
func (b Book) FeeE6(f Fill) int64 {
	if f.Side == SideBuy {
		return ToE6(new(big.Rat).Sub(b.quoteUSD(f.AmountIn), b.baseUSD(f.AmountOut, f.PriceE8)))
	}
	return ToE6(new(big.Rat).Sub(b.baseUSD(f.AmountIn, f.PriceE8), b.quoteUSD(f.AmountOut)))
}

// FeeGapBps is a fill's cost as a share of the oracle value of what was paid, in bps (G8 fill quality).
func (b Book) FeeGapBps(f Fill) int64 {
	paid := b.quoteUSD(f.AmountIn)
	if f.Side == SideSell {
		paid = b.baseUSD(f.AmountIn, f.PriceE8)
	}
	if paid.Sign() <= 0 {
		return 1 << 62
	}
	fee := new(big.Rat).SetFrac64(b.FeeE6(f), 1_000_000)
	r := new(big.Rat).Quo(fee, paid)
	r.Mul(r, big.NewRat(10_000, 1))
	f64, _ := r.Float64()
	if f64 >= 0 {
		return int64(f64 + 0.5)
	}
	return int64(f64 - 0.5)
}

// position is the cash and units after the fills up to time t (inclusive, or strictly before t).
type position struct {
	cash  *big.Rat // USD
	units *big.Int // base units, may be negative when it sold inventory found at hire
}

func (b Book) positionAt(t time.Time) position { return b.position(t, true) }

func (b Book) positionBefore(t time.Time) position { return b.position(t, false) }

func (b Book) position(t time.Time, inclusive bool) position {
	p := position{cash: new(big.Rat), units: new(big.Int)}
	for _, f := range b.Fills {
		if f.Time.After(t) || (!inclusive && f.Time.Equal(t)) {
			break
		}
		if f.Side == SideBuy {
			p.cash.Sub(p.cash, b.quoteUSD(f.AmountIn))
			p.units.Add(p.units, f.AmountOut)
		} else {
			p.cash.Add(p.cash, b.quoteUSD(f.AmountOut))
			p.units.Sub(p.units, f.AmountIn)
		}
	}
	return p
}

// avgUnits is the time-weighted average units held over [from, to]. With from == to it is the units held then.
func (b Book) avgUnits(from, to time.Time) *big.Rat {
	if !to.After(from) {
		return new(big.Rat).SetInt(b.positionAt(to).units)
	}
	units := new(big.Int).Set(b.positionBefore(from).units)
	area := new(big.Int)
	cur := from
	for _, f := range b.Fills {
		if f.Time.Before(from) {
			continue
		}
		if f.Time.After(to) {
			break
		}
		area.Add(area, new(big.Int).Mul(units, big.NewInt(int64(f.Time.Sub(cur)/time.Second))))
		cur = f.Time
		if f.Side == SideBuy {
			units.Add(units, f.AmountOut)
		} else {
			units.Sub(units, f.AmountIn)
		}
	}
	area.Add(area, new(big.Int).Mul(units, big.NewInt(int64(to.Sub(cur)/time.Second))))
	secs := int64(to.Sub(from) / time.Second)
	if secs <= 0 {
		return new(big.Rat).SetInt(units)
	}
	return new(big.Rat).SetFrac(area, big.NewInt(secs))
}

// Window is the book over [From, To], valued at the prices current at each end. Fills at From are inside the window.
type Window struct {
	From, To   time.Time
	PFrom, PTo int64
	// ResultE6 is the change in book value: net cash from the window's fills plus units held at To valued at PTo,
	// minus units held at From valued at PFrom.
	ResultE6 int64 `json:"resultE6"`
	// BenchE6 is the same-average-holding benchmark: the time-weighted average units held over the window, held
	// throughout, ū × (PTo - PFrom).
	BenchE6 int64 `json:"benchE6"`
	// TimingE6 = ResultE6 - BenchE6: what the Farmhand's timing and costs made or lost, with the asset's move left out.
	TimingE6 int64 `json:"timingE6"`
	// FeesE6 is the oracle cost of the window's fills.
	FeesE6 int64 `json:"feesE6"`
	Fills  int   `json:"fills"`
}

// Window computes the book between two times. pFrom and pTo are the asset prices current at those times.
func (b Book) Window(from, to time.Time, pFrom, pTo int64) Window {
	w := Window{From: from, To: to, PFrom: pFrom, PTo: pTo}
	a, z := b.positionBefore(from), b.positionAt(to)
	res := new(big.Rat).Sub(z.cash, a.cash)
	res.Add(res, b.baseUSD(z.units, pTo))
	res.Sub(res, b.baseUSD(a.units, pFrom))
	w.ResultE6 = ToE6(res)
	ubar := b.avgUnits(from, to)
	bench := new(big.Rat).Mul(ubar, new(big.Rat).SetFrac(big.NewInt(pTo-pFrom), new(big.Int).Mul(pow10(b.Tokens.BaseDecimals), e8)))
	w.BenchE6 = ToE6(bench)
	w.TimingE6 = w.ResultE6 - w.BenchE6
	for _, f := range b.Fills {
		if !f.Time.Before(from) && !f.Time.After(to) {
			w.FeesE6 += b.FeeE6(f)
			w.Fills++
		}
	}
	return w
}

// FeesSince sums the oracle cost of fills after t and up to now.
func (b Book) FeesSince(t, now time.Time) int64 {
	var s int64
	for _, f := range b.Fills {
		if f.Time.After(t) && !f.Time.After(now) {
			s += b.FeeE6(f)
		}
	}
	return s
}

// SellResult is the realized result of one sell, after costs, on average cost.
type SellResult struct {
	Fill       int   `json:"fill"`
	RealizedE6 int64 `json:"realizedE6"`
}

// Realized returns each sell's realized result up to now: proceeds minus the average cost of the units sold, where
// the cost of bought units includes what was paid (so fees are in), and units sold beyond what was bought use the hire
// price.
func (b Book) Realized(now time.Time) []SellResult {
	var out []SellResult
	held := new(big.Int)
	cost := new(big.Rat) // USD cost of held units
	for i, f := range b.Fills {
		if f.Time.After(now) {
			break
		}
		if f.Side == SideBuy {
			held.Add(held, f.AmountOut)
			cost.Add(cost, b.quoteUSD(f.AmountIn))
			continue
		}
		sold := f.AmountIn
		fromHeld := new(big.Int).Set(sold)
		if fromHeld.Cmp(held) > 0 {
			fromHeld.Set(held)
		}
		basis := new(big.Rat)
		if held.Sign() > 0 && fromHeld.Sign() > 0 {
			share := new(big.Rat).SetFrac(fromHeld, held)
			basis.Mul(cost, share)
			cost.Sub(cost, basis)
			held.Sub(held, fromHeld)
		}
		if extra := new(big.Int).Sub(sold, fromHeld); extra.Sign() > 0 {
			basis.Add(basis, b.baseUSD(extra, b.HirePriceE8))
		}
		out = append(out, SellResult{Fill: i, RealizedE6: ToE6(new(big.Rat).Sub(b.quoteUSD(f.AmountOut), basis))})
	}
	return out
}

// LosingSellStreak is the number of most recent consecutive sells with a realized loss, and the time of the latest.
func (b Book) LosingSellStreak(now time.Time) (int, time.Time) {
	r := b.Realized(now)
	n := 0
	var last time.Time
	for i := len(r) - 1; i >= 0 && r[i].RealizedE6 < 0; i-- {
		if n == 0 {
			last = b.Fills[r[i].Fill].Time
		}
		n++
	}
	return n, last
}

// DirectionChanges counts side changes between consecutive fills in (now - window, now], and returns the time of the
// latest change.
func (b Book) DirectionChanges(now time.Time, window time.Duration) (int, time.Time) {
	n := 0
	var last time.Time
	var prev Side
	for _, f := range b.Fills {
		if f.Time.After(now) {
			break
		}
		if !f.Time.After(now.Add(-window)) {
			continue
		}
		if prev != "" && f.Side != prev {
			n++
			last = f.Time
		}
		prev = f.Side
	}
	return n, last
}

// LastFill returns the time of the latest fill on a side at or before now.
func (b Book) LastFill(side Side, now time.Time) *time.Time {
	for i := len(b.Fills) - 1; i >= 0; i-- {
		f := b.Fills[i]
		if f.Side == side && !f.Time.After(now) {
			t := f.Time
			return &t
		}
	}
	return nil
}

// RecentFeeGapsBps returns the fee gaps of the last n fills at or before now, oldest first.
func (b Book) RecentFeeGapsBps(now time.Time, n int) []int64 {
	var out []int64
	for _, f := range b.Fills {
		if !f.Time.After(now) {
			out = append(out, b.FeeGapBps(f))
		}
	}
	if len(out) > n {
		out = out[len(out)-n:]
	}
	return out
}

// Through is the last block the book covers, for guard report bases.
func (b Book) Through() (block uint64, tx common.Hash) {
	if len(b.Fills) == 0 {
		return 0, common.Hash{}
	}
	f := b.Fills[len(b.Fills)-1]
	return f.Block, f.TxHash
}
