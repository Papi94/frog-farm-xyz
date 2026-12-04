package rangeorder

import (
	"fmt"
	"math/big"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// State is an order's place in the lifecycle:
//
//	planned → submitted → resting ⇄ in-band → crossed → closing → filled
//	resting or in-band → expired → closing → cancelled or partial
//	resting or in-band → closing (R34 or R37) → cancelled or partial
//
// plus the outcomes other actors cause: reversed (crossed, then the price came back before collection), unwound
// (closed by the keeper or anyone through closeCrossed or unwind), owner-closed, and failed (the open transaction
// reverted or was never mined). "Placed" in the journal is resting, "partially filled" is in-band, "filled" is
// crossed, and "collected" is filled.
type State string

const (
	StatePlanned     State = "planned"
	StateSubmitted   State = "submitted"
	StateResting     State = "resting"
	StateInBand      State = "in-band"
	StateCrossed     State = "crossed"
	StateExpired     State = "expired"
	StateClosing     State = "closing"
	StateFilled      State = "filled"
	StatePartial     State = "partial"
	StateCancelled   State = "cancelled"
	StateReversed    State = "reversed"
	StateUnwound     State = "unwound"
	StateOwnerClosed State = "owner-closed"
	StateFailed      State = "failed"
)

// Terminal reports whether the order is finished.
func (s State) Terminal() bool {
	switch s {
	case StateFilled, StatePartial, StateCancelled, StateReversed, StateUnwound, StateOwnerClosed, StateFailed:
		return true
	}
	return false
}

// Open reports whether a position exists on chain for the order.
func (s State) Open() bool {
	switch s {
	case StateResting, StateInBand, StateCrossed, StateExpired, StateClosing:
		return true
	}
	return false
}

var transitions = map[State][]State{
	StatePlanned:   {StateSubmitted, StateFailed},
	StateSubmitted: {StateResting, StateInBand, StateCrossed, StateFailed},
	StateResting:   {StateInBand, StateCrossed, StateExpired, StateClosing},
	StateInBand:    {StateResting, StateCrossed, StateExpired, StateClosing},
	StateCrossed:   {StateResting, StateInBand, StateClosing},
	StateExpired:   {StateClosing},
	StateClosing:   {StateResting, StateInBand, StateCrossed, StateExpired},
}

// CanTransition reports whether from → to is a lifecycle step. Any open state may also end in a terminal state
// when the chain shows the position closed, whoever closed it.
func CanTransition(from, to State) bool {
	if from.Terminal() {
		return false
	}
	if to.Terminal() && (from.Open() || from == StateSubmitted) {
		return true
	}
	for _, s := range transitions[from] {
		if s == to {
			return true
		}
	}
	return false
}

// Order is one range order as the runner tracks it. Chain events and position reads are the source of truth; the
// local copy adds what the chain does not carry (the decision sequence, the TTL, and when a cross was first seen).
type Order struct {
	PositionID *big.Int    `json:"positionId,omitempty"`
	GrantID    *big.Int    `json:"grantId"`
	Side       Side        `json:"side"`
	State      State       `json:"state"`
	OpenTx     common.Hash `json:"openTx,omitzero"`
	// OpenNonce is the open transaction's nonce, kept while it is pending to detect a drop or replacement.
	OpenNonce *uint64 `json:"openNonce,omitempty"`
	// Plan is the placement plan, kept while the open is pending so the placed report can be signed once it mines.
	Plan *Plan `json:"plan,omitempty"`
	// FailReason says why a failed order failed: not-sent, reverted, replaced, or no-position.
	FailReason string      `json:"failReason,omitempty"`
	CloseTx    common.Hash `json:"closeTx,omitzero"`

	TickLower  int32    `json:"tickLower"`
	TickUpper  int32    `json:"tickUpper"`
	BandLowE8  *big.Int `json:"bandLowE8,omitempty"`
	BandHighE8 *big.Int `json:"bandHighE8,omitempty"`
	AmountIn   *big.Int `json:"amountIn"`
	NotionalE6 *big.Int `json:"notionalE6,omitempty"`
	// DepositIsToken0 says which pool token the order deposited.
	DepositIsToken0 bool `json:"depositIsToken0"`

	DecisionSequence uint64    `json:"decisionSequence,omitempty"`
	Episode          string    `json:"episode,omitempty"`
	OpenedAt         time.Time `json:"openedAt,omitzero"`
	OpenedBlock      uint64    `json:"openedBlock,omitempty"`
	CancelAt         time.Time `json:"cancelAt,omitzero"`
	// Adopted is set when the order was found on chain without a local record, for example after the state file
	// was lost. Its TTL then comes from the parameters.
	Adopted bool `json:"adopted,omitempty"`

	FillBps        uint16    `json:"fillBps"`
	SeenCrossed    bool      `json:"seenCrossed,omitempty"`
	CrossedAt      time.Time `json:"crossedAt,omitzero"`
	CrossedAtBlock uint64    `json:"crossedAtBlock,omitempty"`
	// LastUncrossedBlock is the last block at which the order was seen not crossed, so the cross happened after it.
	LastUncrossedBlock uint64 `json:"lastUncrossedBlock,omitempty"`
	// CloseReason is why the runner is closing the order: ttl, rule-block, guard, parked, or market-closed.
	CloseReason string `json:"closeReason,omitempty"`
	CloseBy     string `json:"closeBy,omitempty"`
	// CloseAttempts counts close sends, for the priority fee bump and alerting.
	CloseAttempts int       `json:"closeAttempts,omitempty"`
	SLABreached   bool      `json:"slaBreached,omitempty"`
	ClosedAt      time.Time `json:"closedAt,omitzero"`
	ClosedBlock   uint64    `json:"closedBlock,omitempty"`
	ClosedBy      string    `json:"closedBy,omitempty"` // operator, keeper, anyone, owner
	AssetOut      *big.Int  `json:"assetOut,omitempty"`
	QuoteOut      *big.Int  `json:"quoteOut,omitempty"`
	AssetFees     *big.Int  `json:"assetFees,omitempty"`
	QuoteFees     *big.Int  `json:"quoteFees,omitempty"`
	// LastFeesAt is when fees were last collected separately (collectFees), if ever.
	LastFeesAt time.Time `json:"lastFeesAt,omitzero"`
	// FeeTxs lists the transactions whose FeesCollected are already in AssetFees and QuoteFees.
	FeeTxs []common.Hash `json:"feeTxs,omitempty"`
}

// countFees adds one FeesCollected to the order's totals unless its transaction was already counted. It reports
// whether it added them.
func (o *Order) countFees(f FeesCollected) bool {
	for _, h := range o.FeeTxs {
		if h == f.TxHash {
			return false
		}
	}
	o.FeeTxs = append(o.FeeTxs, f.TxHash)
	o.AssetFees = addBig(o.AssetFees, f.AssetFees)
	o.QuoteFees = addBig(o.QuoteFees, f.QuoteFees)
	return true
}

// Key identifies the order: its position id once known, else its opening transaction.
func (o *Order) Key() string {
	if o.PositionID != nil {
		return "p" + o.PositionID.String()
	}
	return "t" + o.OpenTx.Hex()
}

// to moves the order to s, refusing steps outside the lifecycle.
func (o *Order) to(s State) error {
	if o.State == s {
		return nil
	}
	if !CanTransition(o.State, s) {
		return fmt.Errorf("order %s: %s → %s is not a lifecycle step", o.Key(), o.State, s)
	}
	o.State = s
	return nil
}

// Classify places a pool tick relative to the band from the deposit token's point of view, with Uniswap v3/v4
// semantics: a position holds only token0 while the tick is below tickLower, and only token1 at or above
// tickUpper.
func Classify(tick, tickLower, tickUpper int32, depositIsToken0 bool) State {
	switch {
	case tick < tickLower:
		if depositIsToken0 {
			return StateResting
		}
		return StateCrossed
	case tick >= tickUpper:
		if depositIsToken0 {
			return StateCrossed
		}
		return StateResting
	}
	return StateInBand
}

// DepositIsToken0 reports which pool token an order on side deposits: the quote for a buy, the asset for a sell.
func DepositIsToken0(side Side, assetIsToken0 bool) bool {
	if side == SideBuy {
		return !assetIsToken0
	}
	return assetIsToken0
}

// terminalFromClose maps a PositionClosed event to the order's final state.
func terminalFromClose(o *Order, ev PositionClosed, operator, keeper common.Address) (State, string) {
	closedBy := "anyone"
	switch {
	case ev.Reason == CloseOwner || ev.Reason == CloseRemovedByOwner:
		closedBy = "owner"
	case ev.Caller == operator:
		closedBy = "operator"
	case keeper != (common.Address{}) && ev.Caller == keeper:
		closedBy = "keeper"
	}
	switch {
	case closedBy == "owner":
		return StateOwnerClosed, closedBy
	case closedBy != "operator":
		return StateUnwound, closedBy
	case ev.FillBps >= 10_000:
		return StateFilled, closedBy
	case ev.FillBps == 0 && o.SeenCrossed:
		return StateReversed, closedBy
	case ev.FillBps > 0:
		return StatePartial, closedBy
	}
	return StateCancelled, closedBy
}
