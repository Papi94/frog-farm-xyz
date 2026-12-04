package settings

import (
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// OwnerEventTopics are topic 0 of the vault events that only owner calls emit and that mark a settings transaction:
// GrantCreated (a hire) and AdapterSet (a settings-only update re-enables the current adapter).
var OwnerEventTopics = []common.Hash{vault.ABI.Events["GrantCreated"].ID, vault.ABI.Events["AdapterSet"].ID}

// IsOwnerEvent reports whether a log is a GrantCreated or AdapterSet emitted by v.
func IsOwnerEvent(l *types.Log, v common.Address) bool {
	if l == nil || l.Address != v || len(l.Topics) == 0 {
		return false
	}
	for _, t := range OwnerEventTopics {
		if l.Topics[0] == t {
			return true
		}
	}
	return false
}

// Tx is a mined transaction with its receipt, as a settings verifier sees it.
type Tx struct {
	Hash      common.Hash
	From      common.Address
	To        *common.Address
	Input     []byte
	Status    uint64
	Block     uint64
	BlockHash common.Hash
	Logs      []*types.Log
	// FromEVM is the EVM address the Hedera mirror node gives for a long-zero From, set only by ResolveSender on a
	// Hedera chain. Bind accepts it in place of From.
	FromEVM *common.Address
}

// Bind checks that tx proves the owner of v sent its calldata: it succeeded, it was sent to v itself, v emitted
// GrantCreated or AdapterSet in it (both owner-only), and its sender is owner. Checked in that order. The sender is
// owner when From equals it, or, on Hedera, when From is a long-zero address and FromEVM, the mirror node's
// evm_address for that account (see ResolveSender), equals it byte for byte.
//
// The owner-only event is what makes the suffix authoritative: a successful transaction to the vault that ran an
// owner-only function was signed by the owner, with exactly this calldata. The sender check also rules out an owner
// that is a contract relaying someone else's call.
func Bind(tx Tx, v, owner common.Address) error {
	if tx.Status != types.ReceiptStatusSuccessful {
		return fail(CodeTxFailed, "")
	}
	if tx.To == nil || *tx.To != v {
		return fail(CodeWrongTarget, "")
	}
	found := false
	for _, l := range tx.Logs {
		if IsOwnerEvent(l, v) {
			found = true
			break
		}
	}
	if !found {
		return fail(CodeNoOwnerEvent, "")
	}
	if tx.From == owner {
		return nil
	}
	if _, longZero := LongZeroAccount(tx.From); longZero && tx.FromEVM != nil && *tx.FromEVM == owner {
		return nil
	}
	return fail(CodeNotOwner, "")
}
