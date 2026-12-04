package main

import (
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
	planBalanceMaxKeys = 4096
)

// planBalances is store.PlanConfig.Balances for the read API: a vault's stable balance at the indexed head, read
// with at most one eth_call per (vault, token) per indexed block. A heartbeat never waits for the RPC: it gets the
// last answer, which is at most a few blocks old, and a newer head starts one background read. Before the first
// answer the balance is unknown, so no-cash is simply not reported yet.
type planBalances struct {
	calls  contractCaller
	head   func() (uint64, bool)
	logger *slog.Logger

	mu       sync.Mutex
	cache    map[[2]common.Address]planBalance
	inflight map[[2]common.Address]bool
	wg       sync.WaitGroup
}

type planBalance struct {
	block uint64
	value *big.Int
}

func newPlanBalances(calls contractCaller, head func() (uint64, bool), logger *slog.Logger) *planBalances {
	return &planBalances{calls: calls, head: head, logger: logger,
		cache: map[[2]common.Address]planBalance{}, inflight: map[[2]common.Address]bool{}}
}

// Balance implements store.BalanceFunc.
func (b *planBalances) Balance(vault, token common.Address) (*big.Int, bool) {
	head, ok := b.head()
	k := [2]common.Address{vault, token}
	b.mu.Lock()
	defer b.mu.Unlock()
	cur, have := b.cache[k]
	if ok && (!have || cur.block < head) && !b.inflight[k] {
		if len(b.cache) >= planBalanceMaxKeys && !have {
			b.cache = map[[2]common.Address]planBalance{}
		}
		b.inflight[k] = true
		b.wg.Add(1)
		go b.refresh(k, head)
	}
	if !have {
		return nil, false
	}
	return new(big.Int).Set(cur.value), true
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
	delete(b.inflight, k)
	if err != nil || len(res) != 32 {
		// Keep the previous answer; the next heartbeat after a new block retries.
		if b.logger != nil {
			b.logger.Debug("plan balance read failed", "token", token.Hex(), "block", block)
		}
		return
	}
	if cur, have := b.cache[k]; !have || cur.block < block {
		b.cache[k] = planBalance{block: block, value: new(big.Int).SetBytes(res)}
	}
}
