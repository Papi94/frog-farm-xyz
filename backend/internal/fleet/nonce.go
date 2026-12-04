package fleet

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/rpc"
)

// NonceManager is the fleet's single nonce source for its operator. Every unit's executor and preflight read the
// chain through it. It answers PendingNonceAt for the operator with the higher of the node's pending nonce and one
// past the last nonce it saw accepted, so a transaction still unmined when the next vault signs (a receipt timeout,
// or a relay such as Hedera's that reports only mined nonces) is never reused or replaced. Its own count expires
// after ttl without a send, so a transaction the network dropped cannot stall the operator forever: the node's
// count wins again.
type NonceManager struct {
	Backend
	operator common.Address
	ttl      time.Duration
	now      func() time.Time

	mu   sync.Mutex
	next uint64
	at   time.Time
	set  bool
}

// NewNonceManager wraps b for operator.
func NewNonceManager(b Backend, operator common.Address, ttl time.Duration, now func() time.Time) *NonceManager {
	return &NonceManager{Backend: b, operator: operator, ttl: ttl, now: now}
}

// PendingNonceAt returns the next nonce to sign with.
func (n *NonceManager) PendingNonceAt(ctx context.Context, account common.Address) (uint64, error) {
	got, err := n.Backend.PendingNonceAt(ctx, account)
	if err != nil || account != n.operator {
		return got, err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.set && n.now().Sub(n.at) < n.ttl && n.next > got {
		return n.next, nil
	}
	return got, nil
}

// SendTransaction sends tx and, when the node may hold it, counts its nonce. Only a JSON-RPC error answer, which is
// the node rejecting the transaction, leaves the count alone, unless it says the node already knows the transaction.
// Any other error (a timeout, a dropped connection, an HTTP error) is ambiguous: the node may have accepted it, and a
// relay whose pending nonce reports only mined transactions, such as Hedera's, would hand the same nonce out again.
// So it is counted, and the ttl bounds the stall if the transaction was in fact lost.
func (n *NonceManager) SendTransaction(ctx context.Context, tx *types.Transaction) error {
	err := n.Backend.SendTransaction(ctx, tx)
	if err != nil && sendRejected(err) {
		return err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if !n.set || tx.Nonce()+1 > n.next {
		n.next = tx.Nonce() + 1
	}
	n.set, n.at = true, n.now()
	return err
}

// sendRejected reports whether a send error is the node's definite refusal of the transaction: a JSON-RPC error
// answer other than "already known".
func sendRejected(err error) bool {
	var re rpc.Error
	if !errors.As(err, &re) {
		return false
	}
	msg := strings.ToLower(re.Error())
	return !strings.Contains(msg, "already known") && !strings.Contains(msg, "known transaction")
}
