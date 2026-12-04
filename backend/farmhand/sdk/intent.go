package sdk

import (
	"errors"
	"fmt"
	"math/big"
)

// Action is what a strategy wants to do on this tick.
type Action string

const (
	ActionHold Action = "hold"
	ActionBuy  Action = "buy"
	ActionSell Action = "sell"
)

// Intent is a strategy's whole answer for one tick: hold, or buy or sell the focus asset with a size request. The
// size is a request, not an order: the engine clamps it to the permit and the balance, guards and the sizer can only
// lower it, and the runner sets the minimum output from the vault's oracle floor.
type Intent struct {
	Action Action `json:"action"`
	// Asset is the focus asset's symbol (Snapshot.Asset.Token.Symbol). It is empty on a hold.
	Asset string `json:"asset,omitempty"`
	// AmountIn is the requested input in raw units of the token spent: the stable token for a buy, the asset for a
	// sell. It is nil on a hold.
	AmountIn *big.Int `json:"amountIn,omitempty"`
}

// Hold is the intent to do nothing. Return it with the reason for holding.
func Hold() Intent { return Intent{Action: ActionHold} }

// Buy requests spending amountIn of the stable token on asset.
func Buy(asset string, amountIn *big.Int) Intent {
	return Intent{Action: ActionBuy, Asset: asset, AmountIn: cloneInt(amountIn)}
}

// Sell requests selling amountIn of asset for the stable token.
func Sell(asset string, amountIn *big.Int) Intent {
	return Intent{Action: ActionSell, Asset: asset, AmountIn: cloneInt(amountIn)}
}

// Validate checks the intent's shape against the snapshot's focus asset.
func (i Intent) Validate(focus string) error {
	switch i.Action {
	case ActionHold:
		if i.Asset != "" || i.AmountIn != nil {
			return errors.New("a hold carries no asset or amount")
		}
		return nil
	case ActionBuy, ActionSell:
	default:
		return fmt.Errorf("unknown action %q", i.Action)
	}
	if i.Asset != focus {
		return fmt.Errorf("intent names asset %q, but this tick decides %q", i.Asset, focus)
	}
	if i.AmountIn == nil || i.AmountIn.Sign() <= 0 || i.AmountIn.BitLen() > 256 {
		return errors.New("a trade needs a positive uint256 amount")
	}
	return nil
}
