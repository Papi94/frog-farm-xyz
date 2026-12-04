package rangeorder

import (
	"context"
	"errors"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
)

// PositionVault is the FrogVault v2 position module as the runner and keeper use it. Reads return chain state;
// the *Call methods only encode calldata, so submission stays in TxSender and the binding layer has no key.
//
// bindings.go implements it from the specification's ABI. When the contract branches publish their ABI, generated
// bindings replace that one file.
type PositionVault interface {
	Address() common.Address

	GrantKind(ctx context.Context, grantID *big.Int) (GrantKind, error)
	PositionGrant(ctx context.Context, grantID *big.Int) (PositionGrant, error)
	Position(ctx context.Context, positionID *big.Int) (Position, error)
	PositionStatus(ctx context.Context, positionID *big.Int) (PositionStatus, error)
	// OracleTick is the vault's own Chainlink-derived pool tick for the grant's pool, the anchor its band rules use.
	OracleTick(ctx context.Context, grantID *big.Int) (int32, error)
	// PositionGrantPoolID is the grant's pool: the v3 pool address as a left-padded bytes32, or the v4 PoolId.
	PositionGrantPoolID(ctx context.Context, grantID *big.Int) (common.Hash, error)

	// LatestBlock is the chain head the event scan may read up to.
	LatestBlock(ctx context.Context) (uint64, error)
	// Events returns PositionOpened, FeesCollected, and PositionClosed for the given grants (nil means every
	// grant) in [from, to].
	Events(ctx context.Context, from, to uint64, grantIDs []*big.Int) (Events, error)
	// ParseReceipt decodes the vault's position events from one transaction's logs.
	ParseReceipt(logs []Log) (Events, error)

	OpenPositionCall(grantID *big.Int, tickLower, tickUpper int32, amountIn, deadline *big.Int) ([]byte, error)
	ClosePositionCall(positionID, deadline *big.Int) ([]byte, error)
	CollectFeesCall(positionID *big.Int) ([]byte, error)
	CloseCrossedCall(positionID *big.Int) ([]byte, error)
	UnwindCall(positionID *big.Int) ([]byte, error)
}

// Log is the subset of a receipt log the vault parser needs.
type Log struct {
	Address     common.Address
	Topics      []common.Hash
	Data        []byte
	BlockNumber uint64
	TxHash      common.Hash
	Index       uint
}

// Pool names one pool for tick reads. A v3 pool is read at Address with slot0; a v4 pool through the StateView at
// Address with getSlot0(PoolID).
type Pool struct {
	Venue   Venue
	Address common.Address
	PoolID  common.Hash
}

// Slot0 is the pool's current price.
type Slot0 struct {
	SqrtPriceX96 *big.Int
	Tick         int32
}

// PoolReader reads a pool's current tick.
type PoolReader interface {
	Slot0(ctx context.Context, p Pool) (Slot0, error)
}

// Receipt is a mined transaction's outcome with its gas cost in wei, including the L1 data fee on OP-stack chains.
type Receipt struct {
	TxHash   common.Hash
	Success  bool
	Block    uint64
	GasUsed  uint64
	CostWei  *big.Int
	Logs     []Log
	Attempts int
	// Nonce is the signed transaction's nonce, set by Send. A submitted order keeps it so a later check can tell a
	// pending open from one that was dropped or replaced.
	Nonce *uint64
}

// FeeQuote is the current price of gas: the L2 fee per gas the sender would pay and the L1 data fee per
// transaction (zero off OP-stack chains).
type FeeQuote struct {
	FeePerGasWei *big.Int
	L1FeeWei     *big.Int
}

// TxSender simulates and submits vault calls from one account: the operator for the runner, a gas-only key for the
// keeper. Implementations keep key material private.
type TxSender interface {
	From() common.Address
	// Simulate runs eth_call from From and returns the revert, if any.
	Simulate(ctx context.Context, to common.Address, data []byte) error
	// Send signs, submits, and waits for the receipt. attempt starts at 0 and raises the priority fee on retries, up
	// to the sender's fee ceiling.
	Send(ctx context.Context, to common.Address, data []byte, attempt int) (Receipt, error)
	// Receipt returns a mined receipt for a hash the sender submitted earlier, or found=false.
	Receipt(ctx context.Context, h common.Hash) (r Receipt, found bool, err error)
	FeeQuote(ctx context.Context) (FeeQuote, error)
	// ConfirmedNonce is the account's nonce at the latest block: every lower nonce is mined.
	ConfirmedNonce(ctx context.Context) (uint64, error)
}

// RevertError marks a call the contract rejected, as opposed to a transport or node failure. Simulate and Send
// return it for reverts, so callers can treat "not eligible" differently from "could not ask".
type RevertError struct {
	Reason string
	Err    error
}

func (e *RevertError) Error() string { return "reverted: " + e.Reason }
func (e *RevertError) Unwrap() error { return e.Err }

// IsRevert reports whether err is a contract revert rather than a transport or node failure.
func IsRevert(err error) bool {
	var re *RevertError
	return errors.As(err, &re)
}
