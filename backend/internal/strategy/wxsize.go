package strategy

import (
	"errors"
	"math/big"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
)

// Size tiers as shares of the per-trade cap. Phase A trades only the small tier; Phase C may reach medium with model
// agreement (R9-R11) and full with strong agreement, three agreeing checks, and calm weather (R12).
const (
	TierMediumBps = 7000
	TierFullBps   = 10000
)

// WxSizeInputs are the chain facts sizing reads. Quote amounts are quote base units (tUSDC, counted as $1); base
// amounts are base token units; PriceE8 is X1.
type WxSizeInputs struct {
	TierBps int64
	// CapQuote is the buy grant's per-trade cap, which sets the tier sizes on both sides.
	CapQuote *big.Int
	// BuyBudgetLeft is the buy grant's remaining budget (quote); SellBudgetLeft the sell grant's (base), and
	// SellCapBase its per-trade cap (base).
	BuyBudgetLeft  *big.Int
	SellBudgetLeft *big.Int
	SellCapBase    *big.Int
	VaultQuote     *big.Int
	VaultBase      *big.Int
	PriceE8        int64
	QuoteDecimals  uint8
	BaseDecimals   uint8
	// MinQuote is the smallest trade worth making, in quote units ($5).
	MinQuote *big.Int
	// BuyCeilingBps and SellFloorBps bound the share after the trade (buys up to 60%, sells down to 35%).
	BuyCeilingBps int64
	SellFloorBps  int64
}

// WxSize is one sized trade. AmountIn is in the side's input token; QuoteValue is its value in quote units at X1.
type WxSize struct {
	Side       decision.Choice `json:"side"`
	TierBps    int64           `json:"tierBps"`
	Target     *big.Int        `json:"target"`
	AmountIn   *big.Int        `json:"amountIn"`
	QuoteValue *big.Int        `json:"quoteValue"`
	// LimitedBy names what set the amount: tier, budget, balance, band, or grant-cap.
	LimitedBy string `json:"limitedBy"`
	TooSmall  bool   `json:"tooSmall"`
}

func (in WxSizeInputs) validate() error {
	for _, v := range []*big.Int{in.CapQuote, in.BuyBudgetLeft, in.SellBudgetLeft, in.SellCapBase, in.VaultQuote, in.VaultBase, in.MinQuote} {
		if v == nil || v.Sign() < 0 {
			return errors.New("sizing inputs must be set and non-negative")
		}
	}
	if in.PriceE8 <= 0 || in.TierBps <= 0 || in.TierBps > TierFullBps || in.QuoteDecimals > 36 || in.BaseDecimals > 36 {
		return errors.New("sizing needs a positive price and a tier within the cap")
	}
	if in.BuyCeilingBps <= 0 || in.BuyCeilingBps > 10_000 || in.SellFloorBps < 0 || in.SellFloorBps >= 10_000 {
		return errors.New("sizing band out of range")
	}
	return nil
}

// baseToQuote values base units in quote units at X1, rounding down.
func (in WxSizeInputs) baseToQuote(base *big.Int) *big.Int {
	num := new(big.Int).Mul(base, big.NewInt(in.PriceE8))
	num.Mul(num, pow10i(in.QuoteDecimals))
	return num.Quo(num, new(big.Int).Mul(pow10i(in.BaseDecimals), big.NewInt(100_000_000)))
}

// quoteToBase converts quote units to base units at X1, rounding down.
func (in WxSizeInputs) quoteToBase(quote *big.Int) *big.Int {
	num := new(big.Int).Mul(quote, pow10i(in.BaseDecimals))
	num.Mul(num, big.NewInt(100_000_000))
	return num.Quo(num, new(big.Int).Mul(big.NewInt(in.PriceE8), pow10i(in.QuoteDecimals)))
}

func pow10i(n uint8) *big.Int { return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil) }

func bps(v *big.Int, b int64) *big.Int {
	return new(big.Int).Quo(new(big.Int).Mul(v, big.NewInt(b)), big.NewInt(10_000))
}

type limit struct {
	name string
	v    *big.Int
}

// smallest returns the smallest limit, keeping the first on ties.
func smallest(ls ...limit) limit {
	best := ls[0]
	for _, l := range ls[1:] {
		if l.v.Cmp(best.v) < 0 {
			best = l
		}
	}
	if best.v.Sign() < 0 {
		best.v = new(big.Int)
	}
	return best
}

// SizeTrade sizes a buy or sell from the tier, always within the per-trade cap, the remaining budget, the balances,
// and the share band:
//   - buy amountIn = min(tier x cap, buy budget left, vault quote, 60% of the pair value - base value);
//   - sell value = min(tier x cap, sell budget left at X1, base value, base value - 35% of the pair value), converted
//     to base at X1 and capped by the sell grant's per-trade cap.
//
// Under the minimum it is too small. Code sets the size; the minimum output is always the vault floor (BuildOrder).
func SizeTrade(side decision.Choice, in WxSizeInputs) (WxSize, error) {
	if err := in.validate(); err != nil {
		return WxSize{}, err
	}
	target := bps(in.CapQuote, in.TierBps)
	baseVal := in.baseToQuote(in.VaultBase)
	pair := new(big.Int).Add(in.VaultQuote, baseVal)
	out := WxSize{Side: side, TierBps: in.TierBps, Target: target}
	switch side {
	case decision.ChoiceBuy:
		room := new(big.Int).Sub(bps(pair, in.BuyCeilingBps), baseVal)
		l := smallest(limit{"tier", target}, limit{"budget", in.BuyBudgetLeft}, limit{"balance", in.VaultQuote}, limit{"band", room})
		out.AmountIn, out.QuoteValue, out.LimitedBy = l.v, new(big.Int).Set(l.v), l.name
	case decision.ChoiceSell:
		room := new(big.Int).Sub(baseVal, bps(pair, in.SellFloorBps))
		l := smallest(limit{"tier", target}, limit{"budget", in.baseToQuote(in.SellBudgetLeft)}, limit{"balance", baseVal},
			limit{"band", room})
		tokens := in.quoteToBase(l.v)
		if tokens.Cmp(in.SellCapBase) > 0 {
			tokens, l.name = new(big.Int).Set(in.SellCapBase), "grant-cap"
		}
		if tokens.Cmp(in.VaultBase) > 0 {
			tokens, l.name = new(big.Int).Set(in.VaultBase), "balance"
		}
		out.AmountIn, out.QuoteValue, out.LimitedBy = tokens, in.baseToQuote(tokens), l.name
	default:
		return WxSize{}, errors.New("only a buy or sell is sized")
	}
	out.TooSmall = out.QuoteValue.Cmp(in.MinQuote) < 0 || out.AmountIn.Sign() <= 0
	return out, nil
}
