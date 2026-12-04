package rangeorder

import (
	"context"
	"errors"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
)

// Uniswap's published views: v3 pool slot0 and the v4 StateView's getSlot0.
const poolABI = `[
{"type":"function","name":"slot0","stateMutability":"view","inputs":[],"outputs":[
 {"name":"sqrtPriceX96","type":"uint160"},{"name":"tick","type":"int24"},{"name":"observationIndex","type":"uint16"},
 {"name":"observationCardinality","type":"uint16"},{"name":"observationCardinalityNext","type":"uint16"},
 {"name":"feeProtocol","type":"uint8"},{"name":"unlocked","type":"bool"}]},
{"type":"function","name":"getSlot0","stateMutability":"view","inputs":[{"name":"poolId","type":"bytes32"}],"outputs":[
 {"name":"sqrtPriceX96","type":"uint160"},{"name":"tick","type":"int24"},{"name":"protocolFee","type":"uint24"},
 {"name":"lpFee","type":"uint24"}]}
]`

// PoolABI holds the v3 slot0 and v4 StateView getSlot0 views.
var PoolABI = mustParseABI(poolABI)

// PoolBinding reads pool ticks over RPC.
type PoolBinding struct {
	rpc interface {
		CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
	}
}

// NewPoolBinding returns a PoolReader over rpc.
func NewPoolBinding(rpc ChainReader) *PoolBinding { return &PoolBinding{rpc: rpc} }

var _ PoolReader = (*PoolBinding)(nil)

// Slot0 reads the v3 pool's slot0, or the v4 pool's slot0 through the StateView at p.Address.
func (b *PoolBinding) Slot0(ctx context.Context, p Pool) (Slot0, error) {
	var (
		method string
		args   []any
	)
	switch p.Venue {
	case VenueUniswapV3:
		method = "slot0"
	case VenueUniswapV4:
		method, args = "getSlot0", []any{[32]byte(p.PoolID)}
	default:
		return Slot0{}, errors.New("unknown venue")
	}
	data, err := PoolABI.Pack(method, args...)
	if err != nil {
		return Slot0{}, err
	}
	to := p.Address
	out, err := b.rpc.CallContract(ctx, ethereum.CallMsg{To: &to, Data: data}, nil)
	if err != nil {
		return Slot0{}, fmt.Errorf("%s: %w", method, err)
	}
	v, err := PoolABI.Unpack(method, out)
	if err != nil {
		return Slot0{}, fmt.Errorf("%s: %w", method, err)
	}
	sp := v[0].(*big.Int)
	if sp.Sign() == 0 {
		return Slot0{}, fmt.Errorf("%s: pool is not initialised", method)
	}
	t, err := int24(v[1])
	if err != nil {
		return Slot0{}, err
	}
	return Slot0{SqrtPriceX96: sp, Tick: t}, nil
}

// V3PoolID is the vault's poolId for a v3 pool: the address as a left-padded bytes32.
func V3PoolID(pool common.Address) common.Hash { return common.BytesToHash(pool.Bytes()) }
