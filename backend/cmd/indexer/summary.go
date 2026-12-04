package main

import (
	"context"
	"math/big"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// headReadTimeout bounds the chain reads one summary makes. On a timeout the summary falls back to replayed
// balances and marks its pricing partial.
const headReadTimeout = 5 * time.Second

// summaryConfig wires the summary's head reads: the indexed block's time and the vault's balances there, each
// cached per block so polling clients cost one round of calls per vault per block.
func summaryConfig(cfg config.Config, rc *rpc.Client, eth *ethclient.Client) store.SummaryConfig {
	c := cfg.SummaryConfig()
	h := &headReads{rpc: follow.EthRPC{C: rc}, eth: eth, balances: follow.NewBalances(eth), native: map[common.Address]*big.Int{}}
	c.BlockTime, c.Balances = h.blockTime, h.read
	return c
}

type headReads struct {
	rpc      follow.EthRPC
	eth      *ethclient.Client
	balances *follow.Balances

	mu          sync.Mutex
	timeBlock   uint64
	time        uint64
	nativeBlock uint64
	native      map[common.Address]*big.Int
}

func (h *headReads) blockTime(ctx context.Context, block uint64) (uint64, error) {
	h.mu.Lock()
	if h.timeBlock == block && h.time > 0 {
		t := h.time
		h.mu.Unlock()
		return t, nil
	}
	h.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, headReadTimeout)
	defer cancel()
	b, err := h.rpc.BlockByNumber(ctx, block)
	if err != nil {
		return 0, err
	}
	h.mu.Lock()
	if block >= h.timeBlock {
		h.timeBlock, h.time = block, b.Time
	}
	h.mu.Unlock()
	return b.Time, nil
}

func (h *headReads) read(ctx context.Context, vault common.Address, tokens []common.Address, block uint64) (map[common.Address]*big.Int, *big.Int, error) {
	ctx, cancel := context.WithTimeout(ctx, headReadTimeout)
	defer cancel()
	bal, err := h.balances.Read(ctx, vault, tokens, block)
	if err != nil {
		return nil, nil, err
	}
	h.mu.Lock()
	if block > h.nativeBlock {
		h.nativeBlock, h.native = block, map[common.Address]*big.Int{}
	}
	n, ok := h.native[vault]
	current := block == h.nativeBlock
	h.mu.Unlock()
	if !ok {
		// The native balance is optional: the summary reports it beside the totals and marks it unread on failure.
		v, err := h.eth.BalanceAt(ctx, vault, new(big.Int).SetUint64(block))
		if err != nil {
			return bal, nil, nil
		}
		n = v
		if current {
			h.mu.Lock()
			if block == h.nativeBlock {
				h.native[vault] = v
			}
			h.mu.Unlock()
		}
	}
	return bal, new(big.Int).Set(n), nil
}
