package main

import (
	"container/list"
	"context"
	"log/slog"
	"math/big"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
)

// contractCaller is the eth_call the plan balance reader needs; *ethclient.Client implements it.
type contractCaller interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, block *big.Int) ([]byte, error)
}

// selBalanceOf is the ERC-20 balanceOf(address) selector.
var selBalanceOf = []byte{0x70, 0xa0, 0x82, 0x31}

// Limits for the plan balance reader.
const (
	planBalanceTimeout = 5 * time.Second
	// planBalanceMaxKeys bounds the cache; the least recently asked (vault, token) is evicted first.
	planBalanceMaxKeys = 4096
	// A failed read is retried after planBalanceBackoff, doubling per consecutive failure up to planBalanceMaxBackoff.
	planBalanceBackoff    = 5 * time.Second
	planBalanceMaxBackoff = 5 * time.Minute
)

// planBalances is store.PlanConfig.Balances for the read API: a vault's stable balance as of the block the plan
// snapshot was taken at, with at most one eth_call per (vault, token) per block. A heartbeat never waits for the
// RPC. It gets the newest answer at or before that block and, if that answer is older, starts one background read
// at exactly that block. The answer can therefore trail the plan snapshot by the time one read takes (about a
// block); no-cash is advisory, so that skew is accepted. Before the first answer the balance is unknown and
// no-cash is not reported.
type planBalances struct {
	calls  contractCaller
	logger *slog.Logger
	now    func() time.Time

	mu      sync.Mutex
	entries map[[2]common.Address]*list.Element
	lru     *list.List // front: most recently asked
	wg      sync.WaitGroup
}

type planBalance struct {
	key      [2]common.Address
	block    uint64
	value    *big.Int // nil before the first answer
	inflight bool
	failures int
	retryAt  time.Time
}

func newPlanBalances(calls contractCaller, logger *slog.Logger) *planBalances {
	return &planBalances{calls: calls, logger: logger, now: time.Now,
		entries: map[[2]common.Address]*list.Element{}, lru: list.New()}
}

// entryLocked returns the key's entry, creating it and evicting the least recently asked entry when full.
func (b *planBalances) entryLocked(k [2]common.Address) *planBalance {
	if el := b.entries[k]; el != nil {
		b.lru.MoveToFront(el)
		return el.Value.(*planBalance)
	}
	if b.lru.Len() >= planBalanceMaxKeys {
		old := b.lru.Back()
		b.lru.Remove(old)
		delete(b.entries, old.Value.(*planBalance).key)
	}
	e := &planBalance{key: k}
	b.entries[k] = b.lru.PushFront(e)
	return e
}

// Balance implements store.BalanceFunc.
func (b *planBalances) Balance(vault, token common.Address, block uint64) (*big.Int, bool) {
	k := [2]common.Address{vault, token}
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.entryLocked(k)
	if block > 0 && (e.value == nil || e.block < block) && !e.inflight && !b.now().Before(e.retryAt) {
		e.inflight = true
		b.wg.Add(1)
		go b.refresh(k, block)
	}
	if e.value == nil || e.block > block {
		// Unknown, or only known for a newer block than the plan snapshot.
		return nil, false
	}
	return new(big.Int).Set(e.value), true
}

func (b *planBalances) refresh(k [2]common.Address, block uint64) {
	defer b.wg.Done()
	ctx, cancel := context.WithTimeout(context.Background(), planBalanceTimeout)
	defer cancel()
	token := k[1]
	data := append(append([]byte{}, selBalanceOf...), common.LeftPadBytes(k[0].Bytes(), 32)...)
	res, err := b.calls.CallContract(ctx, ethereum.CallMsg{To: &token, Data: data}, new(big.Int).SetUint64(block))
	b.mu.Lock()
	defer b.mu.Unlock()
	// A completed read is not a use: it does not move the entry in the LRU, and an entry evicted meanwhile is gone.
	el := b.entries[k]
	if el == nil {
		return
	}
	e := el.Value.(*planBalance)
	e.inflight = false
	if err != nil || len(res) != 32 {
		// Keep the previous answer and back off, so a failing RPC is not asked again on every heartbeat.
		e.failures++
		wait := planBalanceBackoff << min(e.failures-1, 10)
		e.retryAt = b.now().Add(min(wait, planBalanceMaxBackoff))
		if b.logger != nil {
			b.logger.Debug("plan balance read failed", "token", token.Hex(), "block", block, "failures", e.failures)
		}
		return
	}
	e.failures, e.retryAt = 0, time.Time{}
	if e.value == nil || e.block < block {
		e.block, e.value = block, new(big.Int).SetBytes(res)
	}
}
