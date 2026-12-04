// Package rangeorder is the off-chain side of Frog Farm range orders: it turns a Weathervane buy or trim intent into
// a one-token Uniswap position held by FrogVault v2, watches it, collects it when the price crosses it, cancels it
// when it ages out or its side becomes blocked, and rebuilds its view of every order from chain events after a
// restart.
//
// The vault enforces every bound on-chain (band offsets from Chainlink, width, open notional, total budget, rate
// window, maximum age). The runner adds tighter, configurable limits on top and never relaxes one. Placement is
// refused, with a typed hold reason, whenever a rule fails. In particular an order that is too small for its gas is
// held as order-too-small; the runner never falls back to a swap.
//
// Chain access goes through three small interfaces: PositionVault (the vault's position views, events, and call
// encoding), PoolReader (the pool's current tick), and TxSender (simulation and submission). bindings.go implements
// PositionVault over a hand-written ABI that follows the range-order specification; swapping in generated bindings
// changes only that file.
package rangeorder

import (
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
)

// Venue is the vault's position venue enum.
type Venue uint8

const (
	VenueUniswapV3 Venue = 0
	VenueUniswapV4 Venue = 1
)

// String returns the report spelling.
func (v Venue) String() string {
	switch v {
	case VenueUniswapV3:
		return "uniswap-v3"
	case VenueUniswapV4:
		return "uniswap-v4"
	}
	return fmt.Sprintf("venue-%d", uint8(v))
}

// Valid reports whether v is a known venue.
func (v Venue) Valid() bool { return v == VenueUniswapV3 || v == VenueUniswapV4 }

// Side is the vault's order side. A buy deposits the quote token in a band below the price; a sell (trim) deposits
// the asset in a band above it.
type Side uint8

const (
	SideBuy  Side = 0
	SideSell Side = 1
)

// String returns the report spelling.
func (s Side) String() string {
	switch s {
	case SideBuy:
		return "buy"
	case SideSell:
		return "sell"
	}
	return fmt.Sprintf("side-%d", uint8(s))
}

// Valid reports whether s is a known side.
func (s Side) Valid() bool { return s == SideBuy || s == SideSell }

// GrantKind is the vault's grantKind view.
type GrantKind uint8

const (
	GrantKindNone     GrantKind = 0
	GrantKindSwap     GrantKind = 1
	GrantKindPosition GrantKind = 2
)

// PoolRef mirrors the vault's PoolRef: v3 pools are named by token0, token1, and fee; v4 pools by the full PoolKey.
type PoolRef struct {
	Venue       Venue
	Token0      common.Address
	Token1      common.Address
	Fee         uint32 // uint24 on-chain, in pips (500 = 0.05%)
	TickSpacing int32  // int24 on-chain
	Hooks       common.Address
}

// PositionGrant mirrors getPositionGrant: the owner-set bounds plus the vault's running state for the grant.
type PositionGrant struct {
	Operator            common.Address
	Pool                PoolRef
	Asset               common.Address
	Side                Side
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

	SpentUsdE6    *big.Int
	OpenUsdE6     *big.Int
	OpenCount     uint8
	Revoked       bool
	WindowStart   uint64
	OpensInWindow uint32
}

// Exists reports whether the grant was created.
func (g PositionGrant) Exists() bool { return g.Operator != (common.Address{}) }

// Quote returns the pool token that is not the asset.
func (g PositionGrant) Quote() common.Address {
	if g.Asset == g.Pool.Token0 {
		return g.Pool.Token1
	}
	return g.Pool.Token0
}

// AssetIsToken0 reports whether the asset is the pool's token0, so the asset price rises with the pool tick.
func (g PositionGrant) AssetIsToken0() bool { return g.Asset == g.Pool.Token0 }

// RemainingBudgetUsdE6 is the unspent total budget, never negative.
func (g PositionGrant) RemainingBudgetUsdE6() *big.Int {
	return subFloor0(g.TotalBudgetUsdE6, g.SpentUsdE6)
}

// OpenHeadroomUsdE6 is how much more notional may be posted at once, never negative.
func (g PositionGrant) OpenHeadroomUsdE6() *big.Int { return subFloor0(g.MaxOpenUsdE6, g.OpenUsdE6) }

// OpensLeft returns the opens left in the current rate window at time now (unix seconds), mirroring the vault's
// fixed window: a window that has ended resets on the next open.
func (g PositionGrant) OpensLeft(now uint64) uint32 {
	if g.WindowSeconds == 0 || now >= g.WindowStart+uint64(g.WindowSeconds) {
		return g.MaxOpensPerWindow
	}
	if g.OpensInWindow >= g.MaxOpensPerWindow {
		return 0
	}
	return g.MaxOpensPerWindow - g.OpensInWindow
}

func subFloor0(a, b *big.Int) *big.Int {
	if a == nil {
		return new(big.Int)
	}
	if b == nil {
		return new(big.Int).Set(a)
	}
	if a.Cmp(b) <= 0 {
		return new(big.Int)
	}
	return new(big.Int).Sub(a, b)
}

// PositionState is getPosition's lifecycle field.
type PositionState uint8

const (
	PosStateNone           PositionState = 0
	PosStateOpen           PositionState = 1
	PosStateClosed         PositionState = 2
	PosStateRemovedByOwner PositionState = 3
)

// Position mirrors getPosition.
type Position struct {
	GrantID    *big.Int
	Venue      Venue
	TokenID    *big.Int
	TickLower  int32
	TickUpper  int32
	Liquidity  *big.Int
	Side       Side
	AmountIn   *big.Int
	ValueUsdE6 *big.Int
	OpenedAt   uint64
	State      PositionState
}

// StatusState is positionStatus's state field: where the pool price is relative to the band.
type StatusState uint8

const (
	StatusNone           StatusState = 0
	StatusResting        StatusState = 1
	StatusInBand         StatusState = 2
	StatusCrossed        StatusState = 3
	StatusClosed         StatusState = 4
	StatusRemovedByOwner StatusState = 5
)

// PositionStatus mirrors positionStatus: principal and uncollected fees at the current pool price, in raw units of
// token0 and token1.
type PositionStatus struct {
	State      StatusState
	Principal0 *big.Int
	Principal1 *big.Int
	Fees0      *big.Int
	Fees1      *big.Int
}

// CloseReason is PositionClosed's reason enum, in specification order.
type CloseReason uint8

const (
	CloseOperator CloseReason = iota
	CloseOwner
	CloseCrossed
	CloseExpired
	CloseRevoked
	CloseAged
	CloseVenueDisabled
	CloseTokenDisallowed
	CloseRemovedByOwner
)

// String names the reason.
func (r CloseReason) String() string {
	names := []string{"operator", "owner", "crossed", "expired", "revoked", "aged", "venue-disabled",
		"token-disallowed", "removed-by-owner"}
	if int(r) < len(names) {
		return names[r]
	}
	return fmt.Sprintf("reason-%d", uint8(r))
}

// EventLoc locates an event on chain. BlockTime is the block's unix timestamp.
type EventLoc struct {
	Block     uint64
	BlockTime uint64
	TxHash    common.Hash
	LogIndex  uint
}

// PositionOpened is the vault event.
type PositionOpened struct {
	EventLoc
	GrantID    *big.Int
	PositionID *big.Int
	Operator   common.Address
	TokenID    *big.Int
	Side       Side
	TickLower  int32
	TickUpper  int32
	Liquidity  *big.Int
	TokenIn    common.Address
	AmountIn   *big.Int
	ValueUsdE6 *big.Int
	OracleTick int32
	PoolTick   int32
}

// FeesCollected is the vault event. Fees are in raw units of the grant's asset and quote.
type FeesCollected struct {
	EventLoc
	GrantID    *big.Int
	PositionID *big.Int
	Caller     common.Address
	AssetFees  *big.Int
	QuoteFees  *big.Int
}

// PositionClosed is the vault event. AssetOut and QuoteOut are principal only.
type PositionClosed struct {
	EventLoc
	GrantID    *big.Int
	PositionID *big.Int
	Caller     common.Address
	Reason     CloseReason
	AssetOut   *big.Int
	QuoteOut   *big.Int
	FillBps    uint16
	PoolTick   int32
}

// Events is a block range's position events for the followed grants, in chain order within each slice.
type Events struct {
	Opened    []PositionOpened
	Fees      []FeesCollected
	Closed    []PositionClosed
	ToBlock   uint64
	FromBlock uint64
}
