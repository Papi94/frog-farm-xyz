package vault

import (
	"context"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
)

// GuardConfig mirrors GuardedUniswapV3Adapter.GuardConfig: one vault's owner-set pool checks.
type GuardConfig struct {
	TwapCheckDisabled         bool
	OracleCheckDisabled       bool
	MaxSpotTwapDeviationBps   uint16
	MaxSpotOracleDeviationBps uint16
	MaxSlippageBps            uint16
	TwapWindow                uint32
}

// GuardSettings is a vault's effective guard settings and whether they are the adapter's defaults.
type GuardSettings struct {
	Config    GuardConfig
	IsDefault bool
}

// TwapQuote is the guarded adapter's TWAP quote for a route: the output at each pool's TWAP after pool fees, and the
// minimum output the adapter enforces on-chain (that output less the vault's maximum slippage). The router's minimum
// is the larger of MinAmountOut and the minimum the vault passes in.
type TwapQuote struct {
	TwapAmountOut *big.Int
	MinAmountOut  *big.Int
}

// GuardedAdapter reads a GuardedUniswapV3Adapter's per-vault views. Reverts are decoded like vault reverts, so a
// pool without enough history reads as ObservationTooShort and SimulationCode names it pool-history-short.
type GuardedAdapter struct {
	caller  Caller
	address common.Address
}

// NewGuardedAdapter binds a GuardedUniswapV3Adapter at address.
func NewGuardedAdapter(caller Caller, address common.Address) *GuardedAdapter {
	return &GuardedAdapter{caller: caller, address: address}
}

// Address is the adapter's address.
func (g *GuardedAdapter) Address() common.Address { return g.address }

func (g *GuardedAdapter) call(ctx context.Context, method string, args ...any) ([]any, error) {
	data, err := GuardedAdapterABI.Pack(method, args...)
	if err != nil {
		return nil, fmt.Errorf("pack %s: %w", method, err)
	}
	out, err := g.caller.CallContract(ctx, ethereum.CallMsg{To: &g.address, Data: data}, nil)
	if err != nil {
		return nil, fmt.Errorf("call %s: %w", method, WrapRevert(err))
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("call %s: empty result; is %s a GuardedUniswapV3Adapter on this chain?", method, g.address.Hex())
	}
	vals, err := GuardedAdapterABI.Unpack(method, out)
	if err != nil {
		return nil, fmt.Errorf("unpack %s: %w", method, err)
	}
	return vals, nil
}

// GuardSettings reads the settings that apply to vault's swaps.
func (g *GuardedAdapter) GuardSettings(ctx context.Context, vault common.Address) (GuardSettings, error) {
	vals, err := g.call(ctx, "guardSettings", vault)
	if err != nil {
		return GuardSettings{}, err
	}
	c := *abi.ConvertType(vals[0], new(GuardConfig)).(*GuardConfig)
	return GuardSettings{Config: c, IsDefault: vals[1].(bool)}, nil
}

// TwapQuote reads the TWAP output and the enforced TWAP floor for amountIn along a packed v3 path under vault's
// settings. It runs no deviation checks; simulate FrogVault.execute for those.
func (g *GuardedAdapter) TwapQuote(ctx context.Context, vault common.Address, route []byte, amountIn *big.Int) (TwapQuote, error) {
	vals, err := g.call(ctx, "twapQuote", vault, route, amountIn)
	if err != nil {
		return TwapQuote{}, err
	}
	return TwapQuote{TwapAmountOut: vals[0].(*big.Int), MinAmountOut: vals[1].(*big.Int)}, nil
}

// OracleRequired reports the adapter's profile: true for the production profile, where the Chainlink cross-check
// cannot be turned off and swaps revert OracleCheckRequired while the vault has a swap token's oracle check off.
func (g *GuardedAdapter) OracleRequired(ctx context.Context) (bool, error) {
	vals, err := g.call(ctx, "oracleRequired")
	if err != nil {
		return false, err
	}
	return vals[0].(bool), nil
}
