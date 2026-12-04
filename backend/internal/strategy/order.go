package strategy

import (
	"context"
	"errors"
	"fmt"
	"math/big"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
)

// FloorReader reads FrogVault.priceFloor for a grant and input amount. vault.Client satisfies it.
type FloorReader interface {
	PriceFloor(ctx context.Context, grantID, amountIn *big.Int) (oracleChecked bool, floor *big.Int, err error)
}

// Order is a sized trade ready for simulation. Only BuildOrder makes one, so MinAmountOut is always the vault floor.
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

// ErrNoFloor marks a floor read that cannot back a trade.
var ErrNoFloor = errors.New("vault floor unavailable")

// BuildOrder turns a trade verdict and a code-computed amount into an order. The strategy never supplies the minimum
// output: it is FrogVault.priceFloor for this grant and amount, which must be oracle-checked and non-zero.
func BuildOrder(ctx context.Context, v Verdict, grantID, amountIn *big.Int, floors FloorReader) (Order, error) {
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
	if !checked || floor == nil || floor.Sign() <= 0 {
		return Order{}, fmt.Errorf("%w: the grant's tokens are not oracle-checked or the floor is zero", ErrNoFloor)
	}
	return Order{
		side: v.Choice, grantID: new(big.Int).Set(grantID), amountIn: new(big.Int).Set(amountIn),
		minAmountOut: new(big.Int).Set(floor),
	}, nil
}
