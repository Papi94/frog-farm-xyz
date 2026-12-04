package rangeorder

// This file is the only place that knows the vault v2 position ABI. It follows the range-order specification
// (functions in §1.6, events in §1.7); the view return layouts are this package's assumption where the specification
// does not spell them out (see positionVaultABI). When the contract branches publish FrogVault v2, replace this file
// with generated bindings that satisfy PositionVault.

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"strings"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

const poolRefComponents = `[
 {"name":"venue","type":"uint8"},{"name":"token0","type":"address"},{"name":"token1","type":"address"},
 {"name":"fee","type":"uint24"},{"name":"tickSpacing","type":"int24"},{"name":"hooks","type":"address"}]`

// positionVaultABI is the vault v2 position module, written from the specification.
const positionVaultABI = `[
{"type":"function","name":"openPosition","stateMutability":"nonpayable",
 "inputs":[{"name":"grantId","type":"uint256"},{"name":"tickLower","type":"int24"},{"name":"tickUpper","type":"int24"},
  {"name":"amountIn","type":"uint256"},{"name":"deadline","type":"uint256"}],
 "outputs":[{"name":"positionId","type":"uint256"}]},
{"type":"function","name":"closePosition","stateMutability":"nonpayable",
 "inputs":[{"name":"positionId","type":"uint256"},{"name":"deadline","type":"uint256"}],"outputs":[]},
{"type":"function","name":"collectFees","stateMutability":"nonpayable","inputs":[{"name":"positionId","type":"uint256"}],"outputs":[]},
{"type":"function","name":"closeCrossed","stateMutability":"nonpayable","inputs":[{"name":"positionId","type":"uint256"}],"outputs":[]},
{"type":"function","name":"unwind","stateMutability":"nonpayable","inputs":[{"name":"positionId","type":"uint256"}],"outputs":[]},
{"type":"function","name":"reconcile","stateMutability":"nonpayable","inputs":[{"name":"positionId","type":"uint256"}],"outputs":[]},
{"type":"function","name":"grantKind","stateMutability":"view","inputs":[{"name":"grantId","type":"uint256"}],
 "outputs":[{"name":"kind","type":"uint8"}]},
{"type":"function","name":"oracleTick","stateMutability":"view","inputs":[{"name":"grantId","type":"uint256"}],
 "outputs":[{"name":"tick","type":"int24"}]},
{"type":"function","name":"positionGrantPoolId","stateMutability":"view","inputs":[{"name":"grantId","type":"uint256"}],
 "outputs":[{"name":"poolId","type":"bytes32"}]},
{"type":"function","name":"getPositionGrant","stateMutability":"view","inputs":[{"name":"grantId","type":"uint256"}],
 "outputs":[{"name":"grant","type":"tuple","components":[
  {"name":"operator","type":"address"},{"name":"pool","type":"tuple","components":` + poolRefComponents + `},
  {"name":"asset","type":"address"},{"name":"side","type":"uint8"},
  {"name":"maxOpenUsdE6","type":"uint128"},{"name":"totalBudgetUsdE6","type":"uint128"},{"name":"expiry","type":"uint64"},
  {"name":"maxOpensPerWindow","type":"uint32"},{"name":"windowSeconds","type":"uint32"},{"name":"maxOpenPositions","type":"uint8"},
  {"name":"minOffsetBps","type":"uint16"},{"name":"maxOffsetBps","type":"uint16"},{"name":"maxWidthBps","type":"uint16"},
  {"name":"maxPoolDeviationBps","type":"uint16"},{"name":"maxPositionAge","type":"uint32"},
  {"name":"spentUsdE6","type":"uint128"},{"name":"openUsdE6","type":"uint128"},{"name":"openCount","type":"uint8"},
  {"name":"revoked","type":"bool"},{"name":"windowStart","type":"uint64"},{"name":"opensInWindow","type":"uint32"}]}]},
{"type":"function","name":"getPosition","stateMutability":"view","inputs":[{"name":"positionId","type":"uint256"}],
 "outputs":[{"name":"position","type":"tuple","components":[
  {"name":"grantId","type":"uint256"},{"name":"venue","type":"uint8"},{"name":"tokenId","type":"uint256"},
  {"name":"tickLower","type":"int24"},{"name":"tickUpper","type":"int24"},{"name":"liquidity","type":"uint128"},
  {"name":"side","type":"uint8"},{"name":"amountIn","type":"uint256"},{"name":"valueUsdE6","type":"uint256"},
  {"name":"openedAt","type":"uint64"},{"name":"state","type":"uint8"}]}]},
{"type":"function","name":"positionStatus","stateMutability":"view","inputs":[{"name":"positionId","type":"uint256"}],
 "outputs":[{"name":"state","type":"uint8"},{"name":"principal0","type":"uint256"},{"name":"principal1","type":"uint256"},
  {"name":"fees0","type":"uint256"},{"name":"fees1","type":"uint256"}]},
{"type":"event","name":"PositionOpened","anonymous":false,"inputs":[
  {"name":"grantId","type":"uint256","indexed":true},{"name":"positionId","type":"uint256","indexed":true},
  {"name":"operator","type":"address","indexed":true},{"name":"tokenId","type":"uint256","indexed":false},
  {"name":"side","type":"uint8","indexed":false},{"name":"tickLower","type":"int24","indexed":false},
  {"name":"tickUpper","type":"int24","indexed":false},{"name":"liquidity","type":"uint128","indexed":false},
  {"name":"tokenIn","type":"address","indexed":false},{"name":"amountIn","type":"uint256","indexed":false},
  {"name":"valueUsdE6","type":"uint256","indexed":false},{"name":"oracleTick","type":"int24","indexed":false},
  {"name":"poolTick","type":"int24","indexed":false}]},
{"type":"event","name":"FeesCollected","anonymous":false,"inputs":[
  {"name":"grantId","type":"uint256","indexed":true},{"name":"positionId","type":"uint256","indexed":true},
  {"name":"caller","type":"address","indexed":true},{"name":"assetFees","type":"uint256","indexed":false},
  {"name":"quoteFees","type":"uint256","indexed":false}]},
{"type":"event","name":"PositionClosed","anonymous":false,"inputs":[
  {"name":"grantId","type":"uint256","indexed":true},{"name":"positionId","type":"uint256","indexed":true},
  {"name":"caller","type":"address","indexed":true},{"name":"reason","type":"uint8","indexed":false},
  {"name":"assetOut","type":"uint256","indexed":false},{"name":"quoteOut","type":"uint256","indexed":false},
  {"name":"fillBps","type":"uint16","indexed":false},{"name":"poolTick","type":"int24","indexed":false}]}
]`

// VaultABI is the parsed position module ABI.
var VaultABI = mustParseABI(positionVaultABI)

func mustParseABI(s string) abi.ABI {
	a, err := abi.JSON(strings.NewReader(s))
	if err != nil {
		panic(fmt.Sprintf("rangeorder: parse ABI: %v", err))
	}
	return a
}

// ChainReader is the RPC surface the bindings read through. *ethclient.Client satisfies it.
type ChainReader interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
	FilterLogs(ctx context.Context, q ethereum.FilterQuery) ([]types.Log, error)
	HeaderByNumber(ctx context.Context, number *big.Int) (*types.Header, error)
}

// DefaultMaxLogRange bounds one eth_getLogs request; many providers refuse larger ranges.
const DefaultMaxLogRange = 5000

// VaultBinding implements PositionVault for one vault.
type VaultBinding struct {
	rpc         ChainReader
	address     common.Address
	MaxLogRange uint64
}

// NewVaultBinding binds a vault address.
func NewVaultBinding(rpc ChainReader, address common.Address) *VaultBinding {
	return &VaultBinding{rpc: rpc, address: address, MaxLogRange: DefaultMaxLogRange}
}

var _ PositionVault = (*VaultBinding)(nil)

// Address returns the vault address.
func (b *VaultBinding) Address() common.Address { return b.address }

func (b *VaultBinding) call(ctx context.Context, method string, args ...any) ([]any, error) {
	data, err := VaultABI.Pack(method, args...)
	if err != nil {
		return nil, fmt.Errorf("pack %s: %w", method, err)
	}
	out, err := b.rpc.CallContract(ctx, ethereum.CallMsg{To: &b.address, Data: data}, nil)
	if err != nil {
		return nil, fmt.Errorf("call %s: %w", method, vault.WrapRevert(err))
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("call %s: empty result; is %s a FrogVault v2?", method, b.address.Hex())
	}
	vals, err := VaultABI.Unpack(method, out)
	if err != nil {
		return nil, fmt.Errorf("unpack %s: %w", method, err)
	}
	return vals, nil
}

// GrantKind reads grantKind.
func (b *VaultBinding) GrantKind(ctx context.Context, grantID *big.Int) (GrantKind, error) {
	v, err := b.call(ctx, "grantKind", grantID)
	if err != nil {
		return 0, err
	}
	return GrantKind(v[0].(uint8)), nil
}

// OracleTick reads oracleTick.
func (b *VaultBinding) OracleTick(ctx context.Context, grantID *big.Int) (int32, error) {
	v, err := b.call(ctx, "oracleTick", grantID)
	if err != nil {
		return 0, err
	}
	return int24(v[0])
}

// PositionGrantPoolID reads positionGrantPoolId.
func (b *VaultBinding) PositionGrantPoolID(ctx context.Context, grantID *big.Int) (common.Hash, error) {
	v, err := b.call(ctx, "positionGrantPoolId", grantID)
	if err != nil {
		return common.Hash{}, err
	}
	return common.Hash(v[0].([32]byte)), nil
}

type rawPoolRef struct {
	Venue       uint8
	Token0      common.Address
	Token1      common.Address
	Fee         *big.Int
	TickSpacing *big.Int
	Hooks       common.Address
}

type rawPositionGrant struct {
	Operator            common.Address
	Pool                rawPoolRef
	Asset               common.Address
	Side                uint8
	MaxOpenUsdE6        *big.Int
	TotalBudgetUsdE6    *big.Int
	Expiry              uint64
	MaxOpensPerWindow   uint32
	WindowSeconds       uint32
	MaxOpenPositions    uint8
	MinOffsetBps        uint16
	MaxOffsetBps        uint16
	MaxWidthBps         uint16
	MaxPoolDeviationBps uint16
	MaxPositionAge      uint32
	SpentUsdE6          *big.Int
	OpenUsdE6           *big.Int
	OpenCount           uint8
	Revoked             bool
	WindowStart         uint64
	OpensInWindow       uint32
}

type rawPosition struct {
	GrantId    *big.Int
	Venue      uint8
	TokenId    *big.Int
	TickLower  *big.Int
	TickUpper  *big.Int
	Liquidity  *big.Int
	Side       uint8
	AmountIn   *big.Int
	ValueUsdE6 *big.Int
	OpenedAt   uint64
	State      uint8
}

// PositionGrant reads getPositionGrant.
func (b *VaultBinding) PositionGrant(ctx context.Context, grantID *big.Int) (PositionGrant, error) {
	v, err := b.call(ctx, "getPositionGrant", grantID)
	if err != nil {
		return PositionGrant{}, err
	}
	r := *abi.ConvertType(v[0], new(rawPositionGrant)).(*rawPositionGrant)
	ts, err := int24(r.Pool.TickSpacing)
	if err != nil {
		return PositionGrant{}, err
	}
	if !r.Pool.Fee.IsUint64() || r.Pool.Fee.Uint64() > 1<<24-1 {
		return PositionGrant{}, errors.New("getPositionGrant: fee out of range")
	}
	return PositionGrant{
		Operator: r.Operator,
		Pool: PoolRef{Venue: Venue(r.Pool.Venue), Token0: r.Pool.Token0, Token1: r.Pool.Token1,
			Fee: uint32(r.Pool.Fee.Uint64()), TickSpacing: ts, Hooks: r.Pool.Hooks},
		Asset: r.Asset, Side: Side(r.Side),
		MaxOpenUsdE6: r.MaxOpenUsdE6, TotalBudgetUsdE6: r.TotalBudgetUsdE6, Expiry: r.Expiry,
		MaxOpensPerWindow: r.MaxOpensPerWindow, WindowSeconds: r.WindowSeconds, MaxOpenPositions: r.MaxOpenPositions,
		MinOffsetBps: r.MinOffsetBps, MaxOffsetBps: r.MaxOffsetBps, MaxWidthBps: r.MaxWidthBps,
		MaxPoolDeviationBps: r.MaxPoolDeviationBps, MaxPositionAge: r.MaxPositionAge,
		SpentUsdE6: r.SpentUsdE6, OpenUsdE6: r.OpenUsdE6, OpenCount: r.OpenCount, Revoked: r.Revoked,
		WindowStart: r.WindowStart, OpensInWindow: r.OpensInWindow,
	}, nil
}

// Position reads getPosition.
func (b *VaultBinding) Position(ctx context.Context, positionID *big.Int) (Position, error) {
	v, err := b.call(ctx, "getPosition", positionID)
	if err != nil {
		return Position{}, err
	}
	r := *abi.ConvertType(v[0], new(rawPosition)).(*rawPosition)
	lo, err := int24(r.TickLower)
	if err != nil {
		return Position{}, err
	}
	hi, err := int24(r.TickUpper)
	if err != nil {
		return Position{}, err
	}
	return Position{GrantID: r.GrantId, Venue: Venue(r.Venue), TokenID: r.TokenId, TickLower: lo, TickUpper: hi,
		Liquidity: r.Liquidity, Side: Side(r.Side), AmountIn: r.AmountIn, ValueUsdE6: r.ValueUsdE6,
		OpenedAt: r.OpenedAt, State: PositionState(r.State)}, nil
}

// PositionStatus reads positionStatus.
func (b *VaultBinding) PositionStatus(ctx context.Context, positionID *big.Int) (PositionStatus, error) {
	v, err := b.call(ctx, "positionStatus", positionID)
	if err != nil {
		return PositionStatus{}, err
	}
	return PositionStatus{State: StatusState(v[0].(uint8)), Principal0: v[1].(*big.Int), Principal1: v[2].(*big.Int),
		Fees0: v[3].(*big.Int), Fees1: v[4].(*big.Int)}, nil
}

// LatestBlock reads the head block number.
func (b *VaultBinding) LatestBlock(ctx context.Context) (uint64, error) {
	h, err := b.rpc.HeaderByNumber(ctx, nil)
	if err != nil {
		return 0, err
	}
	return h.Number.Uint64(), nil
}

var (
	topicOpened = VaultABI.Events["PositionOpened"].ID
	topicFees   = VaultABI.Events["FeesCollected"].ID
	topicClosed = VaultABI.Events["PositionClosed"].ID
)

// Events scans [from, to] in chunks of MaxLogRange and stamps each event with its block time.
func (b *VaultBinding) Events(ctx context.Context, from, to uint64, grantIDs []*big.Int) (Events, error) {
	out := Events{FromBlock: from, ToBlock: to}
	if to < from {
		return out, nil
	}
	var grantTopics []common.Hash
	for _, g := range grantIDs {
		grantTopics = append(grantTopics, common.BigToHash(g))
	}
	step := b.MaxLogRange
	if step == 0 {
		step = DefaultMaxLogRange
	}
	times := map[uint64]uint64{}
	for lo := from; lo <= to; lo += step {
		hi := min(lo+step-1, to)
		q := ethereum.FilterQuery{
			FromBlock: new(big.Int).SetUint64(lo), ToBlock: new(big.Int).SetUint64(hi),
			Addresses: []common.Address{b.address},
			Topics:    [][]common.Hash{{topicOpened, topicFees, topicClosed}, grantTopics},
		}
		logs, err := b.rpc.FilterLogs(ctx, q)
		if err != nil {
			return out, fmt.Errorf("logs %d-%d: %w", lo, hi, err)
		}
		conv := make([]Log, 0, len(logs))
		for _, l := range logs {
			if l.Removed {
				continue
			}
			conv = append(conv, Log{Address: l.Address, Topics: l.Topics, Data: l.Data, BlockNumber: l.BlockNumber,
				TxHash: l.TxHash, Index: l.Index})
		}
		ev, err := b.ParseReceipt(conv)
		if err != nil {
			return out, err
		}
		if err := b.stamp(ctx, &ev, times); err != nil {
			return out, err
		}
		out.Opened = append(out.Opened, ev.Opened...)
		out.Fees = append(out.Fees, ev.Fees...)
		out.Closed = append(out.Closed, ev.Closed...)
		if hi == to {
			break
		}
	}
	return out, nil
}

func (b *VaultBinding) stamp(ctx context.Context, ev *Events, times map[uint64]uint64) error {
	get := func(n uint64) (uint64, error) {
		if t, ok := times[n]; ok {
			return t, nil
		}
		h, err := b.rpc.HeaderByNumber(ctx, new(big.Int).SetUint64(n))
		if err != nil {
			return 0, fmt.Errorf("header %d: %w", n, err)
		}
		times[n] = h.Time
		return h.Time, nil
	}
	var err error
	for i := range ev.Opened {
		if ev.Opened[i].BlockTime, err = get(ev.Opened[i].Block); err != nil {
			return err
		}
	}
	for i := range ev.Fees {
		if ev.Fees[i].BlockTime, err = get(ev.Fees[i].Block); err != nil {
			return err
		}
	}
	for i := range ev.Closed {
		if ev.Closed[i].BlockTime, err = get(ev.Closed[i].Block); err != nil {
			return err
		}
	}
	return nil
}

// ParseReceipt decodes this vault's position events from logs, ignoring other contracts and events.
func (b *VaultBinding) ParseReceipt(logs []Log) (Events, error) {
	var out Events
	for _, l := range logs {
		if l.Address != b.address || len(l.Topics) != 4 {
			continue
		}
		loc := EventLoc{Block: l.BlockNumber, TxHash: l.TxHash, LogIndex: l.Index}
		grant, pos, who := l.Topics[1].Big(), l.Topics[2].Big(), common.BytesToAddress(l.Topics[3].Bytes())
		switch l.Topics[0] {
		case topicOpened:
			v, err := VaultABI.Events["PositionOpened"].Inputs.NonIndexed().Unpack(l.Data)
			if err != nil {
				return out, fmt.Errorf("PositionOpened: %w", err)
			}
			ticks, err := int24s(v[2], v[3], v[8], v[9])
			if err != nil {
				return out, fmt.Errorf("PositionOpened: %w", err)
			}
			out.Opened = append(out.Opened, PositionOpened{EventLoc: loc, GrantID: grant, PositionID: pos, Operator: who,
				TokenID: v[0].(*big.Int), Side: Side(v[1].(uint8)), TickLower: ticks[0], TickUpper: ticks[1],
				Liquidity: v[4].(*big.Int), TokenIn: v[5].(common.Address), AmountIn: v[6].(*big.Int),
				ValueUsdE6: v[7].(*big.Int), OracleTick: ticks[2], PoolTick: ticks[3]})
		case topicFees:
			v, err := VaultABI.Events["FeesCollected"].Inputs.NonIndexed().Unpack(l.Data)
			if err != nil {
				return out, fmt.Errorf("FeesCollected: %w", err)
			}
			out.Fees = append(out.Fees, FeesCollected{EventLoc: loc, GrantID: grant, PositionID: pos, Caller: who,
				AssetFees: v[0].(*big.Int), QuoteFees: v[1].(*big.Int)})
		case topicClosed:
			v, err := VaultABI.Events["PositionClosed"].Inputs.NonIndexed().Unpack(l.Data)
			if err != nil {
				return out, fmt.Errorf("PositionClosed: %w", err)
			}
			t, err := int24(v[4])
			if err != nil {
				return out, fmt.Errorf("PositionClosed: %w", err)
			}
			out.Closed = append(out.Closed, PositionClosed{EventLoc: loc, GrantID: grant, PositionID: pos, Caller: who,
				Reason: CloseReason(v[0].(uint8)), AssetOut: v[1].(*big.Int), QuoteOut: v[2].(*big.Int),
				FillBps: v[3].(uint16), PoolTick: t})
		}
	}
	return out, nil
}

// OpenPositionCall encodes openPosition.
func (b *VaultBinding) OpenPositionCall(grantID *big.Int, tickLower, tickUpper int32, amountIn, deadline *big.Int) ([]byte, error) {
	return VaultABI.Pack("openPosition", grantID, big.NewInt(int64(tickLower)), big.NewInt(int64(tickUpper)), amountIn, deadline)
}

// ClosePositionCall encodes closePosition.
func (b *VaultBinding) ClosePositionCall(positionID, deadline *big.Int) ([]byte, error) {
	return VaultABI.Pack("closePosition", positionID, deadline)
}

// CollectFeesCall encodes collectFees.
func (b *VaultBinding) CollectFeesCall(positionID *big.Int) ([]byte, error) {
	return VaultABI.Pack("collectFees", positionID)
}

// CloseCrossedCall encodes closeCrossed.
func (b *VaultBinding) CloseCrossedCall(positionID *big.Int) ([]byte, error) {
	return VaultABI.Pack("closeCrossed", positionID)
}

// UnwindCall encodes unwind.
func (b *VaultBinding) UnwindCall(positionID *big.Int) ([]byte, error) {
	return VaultABI.Pack("unwind", positionID)
}

// int24 converts an ABI int24 (decoded as *big.Int) to int32.
func int24(v any) (int32, error) {
	n, ok := v.(*big.Int)
	if !ok || !n.IsInt64() || n.Int64() < -(1<<23) || n.Int64() > 1<<23-1 {
		return 0, errors.New("int24 out of range")
	}
	return int32(n.Int64()), nil
}

func int24s(vs ...any) ([]int32, error) {
	out := make([]int32, len(vs))
	for i, v := range vs {
		t, err := int24(v)
		if err != nil {
			return nil, err
		}
		out[i] = t
	}
	return out, nil
}
