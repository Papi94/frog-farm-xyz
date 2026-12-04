package auth

import (
	"context"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// OwnerCache answers "who owns vault V right now" from FrogVault.owner() at the latest block, cached for a short TTL.
//
// FrogVault is Ownable2Step, so an ownership change emits OwnershipTransferred, which the follower indexes. Each
// cached answer remembers the follower's indexed owner when it was read; once the follower indexes a transfer the
// two differ and the next lookup reads the chain again instead of waiting for the TTL. The follower lags the head
// by its confirmations, so the TTL bounds the window in which a just-transferred vault still answers with the old
// owner. Failed reads are not cached.
type OwnerCache struct {
	caller  vault.Caller
	indexed func(common.Address) (common.Address, bool)
	ttl     time.Duration
	timeout time.Duration
	now     func() time.Time

	mu       sync.Mutex
	entries  map[common.Address]ownerEntry
	inflight map[common.Address]*ownerCall
	max      int
}

type ownerEntry struct {
	owner    common.Address
	indexed  common.Address
	readAt   time.Time
	hasIndex bool
}

type ownerCall struct {
	done  chan struct{}
	owner common.Address
	err   error
}

// DefaultOwnerTTL is how long an owner() answer is reused.
const DefaultOwnerTTL = 30 * time.Second

// NewOwnerCache returns a cache over caller. indexed returns the follower's current owner of a vault and whether the
// vault is indexed; it must not block. now may be nil.
func NewOwnerCache(caller vault.Caller, indexed func(common.Address) (common.Address, bool), ttl, timeout time.Duration,
	now func() time.Time) *OwnerCache {
	if ttl <= 0 {
		ttl = DefaultOwnerTTL
	}
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	if now == nil {
		now = time.Now
	}
	return &OwnerCache{caller: caller, indexed: indexed, ttl: ttl, timeout: timeout, now: now,
		entries: map[common.Address]ownerEntry{}, inflight: map[common.Address]*ownerCall{}, max: 50000}
}

// Owner returns v's owner. Concurrent lookups of one vault share a single eth_call.
func (c *OwnerCache) Owner(ctx context.Context, v common.Address) (common.Address, error) {
	idx, hasIdx := c.indexed(v)
	now := c.now()
	c.mu.Lock()
	if e, ok := c.entries[v]; ok && now.Sub(e.readAt) < c.ttl && e.indexed == idx && e.hasIndex == hasIdx {
		c.mu.Unlock()
		return e.owner, nil
	}
	if call := c.inflight[v]; call != nil {
		c.mu.Unlock()
		select {
		case <-call.done:
			return call.owner, call.err
		case <-ctx.Done():
			return common.Address{}, ctx.Err()
		}
	}
	call := &ownerCall{done: make(chan struct{})}
	c.inflight[v] = call
	c.mu.Unlock()

	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), c.timeout)
	call.owner, call.err = vault.NewClient(c.caller, v).Owner(rctx)
	cancel()

	c.mu.Lock()
	delete(c.inflight, v)
	if call.err == nil {
		if len(c.entries) >= c.max {
			clear(c.entries)
		}
		c.entries[v] = ownerEntry{owner: call.owner, indexed: idx, hasIndex: hasIdx, readAt: now}
	}
	c.mu.Unlock()
	close(call.done)
	return call.owner, call.err
}
