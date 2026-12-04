package strategy

import (
	"context"
	"errors"
	"fmt"
	"math/big"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
)

// FloorReader reads FrogVault.priceFloor for a grant and input amount. vault.Client satisfies it.
type FloorReader interface {
	PriceFloor(ctx context.Context, grantID, amountIn *big.Int) (oracleChecked bool, floor *big.Int, err error)
}

// Order is a sized trade ready for simulation. Only BuildOrder makes one, so MinAmountOut is always set by
// minout.Compute from the vault floor and the venue quote.
type Order struct {
	side         decision.Choice
	grantID      *big.Int
	amountIn     *big.Int
	minAmountOut *big.Int
}

func (o Order) Side() decision.Choice  { return o.side }
func (o Order) GrantID() *big.Int      { return new(big.Int).Set(o.grantID) }
func (o Order) AmountIn() *big.Int     { return new(big.Int).Set(o.amountIn) }
func (o Order) MinAmountOut() *big.Int { return new(big.Int).Set(o.minAmountOut) }
func (o Order) String() string {
	return fmt.Sprintf("%s %s (min out %s)", o.side, o.amountIn, o.minAmountOut)
}

// ErrNoFloor marks a minimum output that cannot back a trade: no usable vault floor with the price check on, or no
// venue quote with it off.
var ErrNoFloor = errors.New("no safe minimum output")

// VenueQuote is the venue quote read for the order's route and amount, with the owner's slippage limit.
type VenueQuote struct {
	Quote minout.Quote
	// Err is why no quote was read; the zero VenueQuote means none was.
	Err         error
	SlippageBps int64
}

// BuildOrder turns a trade verdict and a code-computed amount into an order. The strategy never supplies the minimum
// output: minout.Compute sets it from FrogVault.priceFloor for this grant and amount and the venue quote q. With the
// vault's price check on it is at least the non-zero floor; with it off it is the quote less the slippage limit, and
// without a quote there is no order.
func BuildOrder(ctx context.Context, v Verdict, grantID, amountIn *big.Int, floors FloorReader, q VenueQuote) (Order, error) {
	if err := v.Validate(); err != nil {
		return Order{}, err
	}
	if v.Choice != decision.ChoiceBuy && v.Choice != decision.ChoiceSell {
		return Order{}, errors.New("only a buy or sell verdict becomes an order")
	}
	if grantID == nil || grantID.Sign() <= 0 || amountIn == nil || amountIn.Sign() <= 0 {
		return Order{}, errors.New("order needs a positive grant id and amount")
	}
	checked, floor, err := floors.PriceFloor(ctx, grantID, amountIn)
	if err != nil {
		return Order{}, fmt.Errorf("%w: %v", ErrNoFloor, err)
	}
	qerr := q.Err
	if qerr == nil && q.Quote.AmountOut == nil && q.Quote.GuardFloor == nil {
		qerr = minout.ErrNoQuoter
	}
	r := minout.Compute(minout.Input{OracleChecked: checked, Floor: floor, Quote: q.Quote, QuoteErr: qerr, SlippageBps: q.SlippageBps})
	if r.Hold != "" {
		return Order{}, fmt.Errorf("%w: %s: %s", ErrNoFloor, r.Hold, r.Detail)
	}
	return Order{
		side: v.Choice, grantID: new(big.Int).Set(grantID), amountIn: new(big.Int).Set(amountIn),
		minAmountOut: new(big.Int).Set(r.MinOut),
	}, nil
}
