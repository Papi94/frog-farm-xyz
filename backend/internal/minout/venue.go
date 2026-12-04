package minout

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"strings"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
)

// Caller runs eth_call. *ethclient.Client and the vault client's backend satisfy it.
type Caller interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, block *big.Int) ([]byte, error)
}

// Request is one swap to quote.
type Request struct {
	Adapter  common.Address
	TokenIn  common.Address
	TokenOut common.Address
	Encoding route.Encoding
	Path     []byte
	AmountIn *big.Int
}

// Quoter reads venue quotes. *Venue implements it.
type Quoter interface {
	Quote(ctx context.Context, r Request) (Quote, error)
}

// Venue reads quotes from the chain's own contracts, never from an API:
//
//   - token-pair routes (the demo OracleSwapAdapter on Hedera): the adapter's own quote(tokenIn, tokenOut, amountIn);
//   - v3-path routes: Uniswap QuoterV2.quoteExactInput(path, amountIn), and for a guarded adapter also its per-vault
//     twapMinOut and maxSlippageBps;
//   - v4-poolkey routes: Uniswap V4Quoter.quoteExactInputSingle.
type Venue struct {
	Caller Caller
	// Vault is the vault the swap runs from; the guarded adapter keys its settings by vault.
	Vault common.Address
	// QuoterV2 and V4Quoter are the chain's Uniswap quoters, zero when the chain has none.
	QuoterV2 common.Address
	V4Quoter common.Address
	// Guarded lists GuardedUniswapV3Adapter deployments.
	Guarded []common.Address
}

const venueABI = `[
{"type":"function","name":"quote","stateMutability":"view","inputs":[{"name":"tokenIn","type":"address"},{"name":"tokenOut","type":"address"},{"name":"amountIn","type":"uint256"}],"outputs":[{"name":"amountOut","type":"uint256"}]},
{"type":"function","name":"quoteExactInput","stateMutability":"nonpayable","inputs":[{"name":"path","type":"bytes"},{"name":"amountIn","type":"uint256"}],"outputs":[{"name":"amountOut","type":"uint256"},{"name":"sqrtPriceX96AfterList","type":"uint160[]"},{"name":"initializedTicksCrossedList","type":"uint32[]"},{"name":"gasEstimate","type":"uint256"}]},
{"type":"function","name":"quoteExactInputSingle","stateMutability":"nonpayable","inputs":[{"name":"params","type":"tuple","components":[{"name":"poolKey","type":"tuple","components":[{"name":"currency0","type":"address"},{"name":"currency1","type":"address"},{"name":"fee","type":"uint24"},{"name":"tickSpacing","type":"int24"},{"name":"hooks","type":"address"}]},{"name":"zeroForOne","type":"bool"},{"name":"exactAmount","type":"uint128"},{"name":"hookData","type":"bytes"}]}],"outputs":[{"name":"amountOut","type":"uint256"},{"name":"gasEstimate","type":"uint256"}]},
{"type":"function","name":"maxSlippageBps","stateMutability":"view","inputs":[{"name":"vault","type":"address"}],"outputs":[{"name":"","type":"uint16"}]},
{"type":"function","name":"oracleRequired","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"bool"}]},
{"type":"function","name":"twapMinOut","stateMutability":"view","inputs":[{"name":"vault","type":"address"},{"name":"route","type":"bytes"},{"name":"amountIn","type":"uint256"}],"outputs":[{"name":"","type":"uint256"}]}
]`

// ABI is the venue functions Venue calls.
var ABI = func() abi.ABI {
	a, err := abi.JSON(strings.NewReader(venueABI))
	if err != nil {
		panic(err)
	}
	return a
}()

type v4PoolKey struct {
	Currency0   common.Address
	Currency1   common.Address
	Fee         *big.Int
	TickSpacing *big.Int
	Hooks       common.Address
}

type v4Params struct {
	PoolKey     v4PoolKey
	ZeroForOne  bool
	ExactAmount *big.Int
	HookData    []byte
}

func (v *Venue) call(ctx context.Context, to common.Address, method string, args ...any) ([]any, error) {
	data, err := ABI.Pack(method, args...)
	if err != nil {
		return nil, err
	}
	out, err := v.Caller.CallContract(ctx, ethereum.CallMsg{To: &to, Data: data}, nil)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", method, err)
	}
	vals, err := ABI.Unpack(method, out)
	if err != nil || len(vals) == 0 {
		return nil, fmt.Errorf("%s: undecodable answer", method)
	}
	return vals, nil
}

func (v *Venue) guarded(a common.Address) bool {
	for _, g := range v.Guarded {
		if g == a {
			return true
		}
	}
	return false
}

func positive(vals []any) (*big.Int, error) {
	q, ok := vals[0].(*big.Int)
	if !ok || q == nil || q.Sign() <= 0 {
		return nil, errors.New("quote is zero")
	}
	return q, nil
}

// HoldOracleCheckRequired: the guarded adapter runs its production profile, which refuses every swap while the vault
// has the price check off for either token (OracleCheckRequired), so such a swap holds before simulating.
const HoldOracleCheckRequired = "oracle-check-required"

// OracleRequirer reports whether a guarded adapter refuses swaps with the vault's price check off. *Venue
// implements it.
type OracleRequirer interface {
	OracleRequired(ctx context.Context, adapter common.Address) (bool, error)
}

// OracleRequired reads a guarded adapter's immutable oracleRequired() profile. A read that fails counts as required,
// so an unknown adapter holds rather than simulating a swap it may refuse.
func (v *Venue) OracleRequired(ctx context.Context, adapter common.Address) (bool, error) {
	vals, err := v.call(ctx, adapter, "oracleRequired")
	if err != nil {
		return true, err
	}
	req, ok := vals[0].(bool)
	return req || !ok, nil
}

// Quote reads the quote for r. A guarded adapter's TWAP floor counts as a quote: with it, a failed spot quote is no
// error.
func (v *Venue) Quote(ctx context.Context, r Request) (Quote, error) {
	if v == nil || v.Caller == nil || r.AmountIn == nil || r.AmountIn.Sign() <= 0 {
		return Quote{}, ErrNoQuoter
	}
	if err := r.Encoding.Validate(r.Path, r.TokenIn, r.TokenOut); err != nil {
		return Quote{}, err
	}
	switch r.Encoding {
	case route.EncodingTokenPair:
		vals, err := v.call(ctx, r.Adapter, "quote", r.TokenIn, r.TokenOut, r.AmountIn)
		if err != nil {
			return Quote{}, err
		}
		q, err := positive(vals)
		if err != nil {
			return Quote{}, err
		}
		return Quote{AmountOut: q, Source: "oracle-swap-adapter"}, nil
	case route.EncodingV3Path:
		var out Quote
		var spotErr error
		if v.QuoterV2 != (common.Address{}) {
			vals, err := v.call(ctx, v.QuoterV2, "quoteExactInput", r.Path, r.AmountIn)
			if err == nil {
				out.AmountOut, err = positive(vals)
			}
			if err == nil {
				out.Source = "uniswap-v3-quoter"
			} else {
				out.AmountOut, spotErr = nil, err
			}
		} else {
			spotErr = ErrNoQuoter
		}
		if v.guarded(r.Adapter) {
			vals, err := v.call(ctx, r.Adapter, "maxSlippageBps", v.Vault)
			if err != nil {
				return Quote{}, err
			}
			bps, ok := vals[0].(uint16)
			if !ok {
				return Quote{}, errors.New("maxSlippageBps: undecodable answer")
			}
			vals, err = v.call(ctx, r.Adapter, "twapMinOut", v.Vault, r.Path, r.AmountIn)
			if err != nil {
				return Quote{}, err
			}
			floor, err := positive(vals)
			if err != nil {
				return Quote{}, fmt.Errorf("twapMinOut: %w", err)
			}
			out.GuardFloor, out.GuardSlippageBps = floor, int64(bps)
			return out, nil
		}
		if spotErr != nil {
			return Quote{}, spotErr
		}
		return out, nil
	case route.EncodingV4PoolKey:
		if v.V4Quoter == (common.Address{}) {
			return Quote{}, ErrNoQuoter
		}
		k, err := route.DecodeV4PoolKey(r.Path)
		if err != nil {
			return Quote{}, err
		}
		if r.AmountIn.BitLen() > 128 {
			return Quote{}, errors.New("amount does not fit uint128")
		}
		p := v4Params{
			PoolKey: v4PoolKey{Currency0: k.Currency0, Currency1: k.Currency1, Fee: big.NewInt(int64(k.Fee)),
				TickSpacing: big.NewInt(int64(k.TickSpacing)), Hooks: k.Hooks},
			ZeroForOne: r.TokenIn == k.Currency0, ExactAmount: r.AmountIn, HookData: []byte{},
		}
		vals, err := v.call(ctx, v.V4Quoter, "quoteExactInputSingle", p)
		if err != nil {
			return Quote{}, err
		}
		q, err := positive(vals)
		if err != nil {
			return Quote{}, err
		}
		return Quote{AmountOut: q, Source: "uniswap-v4-quoter"}, nil
	}
	return Quote{}, ErrNoQuoter
}
