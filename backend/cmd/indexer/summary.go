package main

import (
	"context"
	"fmt"
	"math/big"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// headReadTimeout bounds one chain read for a summary. On a timeout the summary falls back to replayed balances
// and marks its pricing partial.
const headReadTimeout = 5 * time.Second

// blockReader reads a block's timestamp; follow.EthRPC implements it.
type blockReader interface {
	BlockByNumber(ctx context.Context, n uint64) (follow.Block, error)
}

// nativeReader reads an account's native balance; *ethclient.Client implements it.
type nativeReader interface {
	BalanceAt(ctx context.Context, account common.Address, block *big.Int) (*big.Int, error)
}

// headChain is what the summary's head reads call.
type headChain interface {
	contractCaller
	nativeReader
}

// summaryConfig wires the summary's head reads (store.SummaryConfig.BlockTime and Balances) to the chain.
func summaryConfig(cfg config.Config, blocks blockReader, chain headChain) store.SummaryConfig {
	c := cfg.SummaryConfig()
	h := newHeadReads(blocks, chain)
	c.BlockTime, c.Balances = h.blockTime, h.balances
	return c
}

// Head read cache limits: answers are kept for the newest headBlocks blocks, at most headKeysPerBlock (vault, token)
// pairs each; a read beyond either limit is made directly.
const (
	headBlocks       = 4
	headKeysPerBlock = 4096
)

// headReads answers the summary's reads with at most one RPC call per block for its time, per (block, vault, token)
// for balanceOf, and per (block, vault) for the native balance: concurrent callers share one call in flight, and
// answers are kept for the newest headBlocks blocks, so requests snapshotted just before a new block still share. A
// failed call is not kept, so the next request retries it.
type headReads struct {
	blocks blockReader
	chain  headChain

	mu    sync.Mutex
	slots map[uint64]*headSlot
}

// headSlot is one block's shared reads.
type headSlot struct {
	time   *flight
	values map[[2]common.Address]*flight // (vault, token); the zero token is the native balance
}

// flight is one call that callers wait on. v and err are set before done is closed.
type flight struct {
	done chan struct{}
	v    *big.Int
	err  error
}

func newHeadReads(blocks blockReader, chain headChain) *headReads {
	return &headReads{blocks: blocks, chain: chain, slots: map[uint64]*headSlot{}}
}

// slot returns block's slot, creating it and evicting the oldest beyond headBlocks; nil when block is older than
// every kept block and the cache is full. The caller holds h.mu.
func (h *headReads) slot(block uint64) *headSlot {
	if sl := h.slots[block]; sl != nil {
		return sl
	}
	if len(h.slots) >= headBlocks {
		oldest := block
		for b := range h.slots {
			oldest = min(oldest, b)
		}
		if oldest == block {
			return nil
		}
		delete(h.slots, oldest)
	}
	sl := &headSlot{values: map[[2]common.Address]*flight{}}
	h.slots[block] = sl
	return sl
}

// share runs call once per key at block among concurrent callers. key is nil for the block time.
func (h *headReads) share(ctx context.Context, block uint64, key *[2]common.Address, call func(context.Context) (*big.Int, error)) (*big.Int, error) {
	get := func(sl *headSlot) *flight {
		if key == nil {
			return sl.time
		}
		return sl.values[*key]
	}
	put := func(sl *headSlot, f *flight) {
		switch {
		case key == nil:
			sl.time = f
		case f == nil:
			delete(sl.values, *key)
		default:
			sl.values[*key] = f
		}
	}
	h.mu.Lock()
	sl := h.slot(block)
	if sl == nil || (key != nil && sl.values[*key] == nil && len(sl.values) >= headKeysPerBlock) {
		h.mu.Unlock()
		ctx, cancel := context.WithTimeout(ctx, headReadTimeout)
		defer cancel()
		return call(ctx)
	}
	if f := get(sl); f != nil {
		h.mu.Unlock()
		select {
		case <-f.done:
			return f.v, f.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	f := &flight{done: make(chan struct{})}
	put(sl, f)
	h.mu.Unlock()
	// The call outlives a caller that gives up, so the callers waiting on it still get its answer.
	cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), headReadTimeout)
	f.v, f.err = call(cctx)
	cancel()
	close(f.done)
	if f.err != nil {
		h.mu.Lock()
		if get(sl) == f {
			put(sl, nil)
		}
		h.mu.Unlock()
	}
	return f.v, f.err
}

func (h *headReads) blockTime(ctx context.Context, block uint64) (uint64, error) {
	v, err := h.share(ctx, block, nil,
		func(ctx context.Context) (*big.Int, error) {
			b, err := h.blocks.BlockByNumber(ctx, block)
			if err != nil {
				return nil, err
			}
			return new(big.Int).SetUint64(b.Time), nil
		})
	if err != nil {
		return 0, err
	}
	return v.Uint64(), nil
}

// balances reads balanceOf(vault) for tokens and the vault's native balance at block. A failed balanceOf fails the
// whole read; a failed native read returns a nil native balance.
func (h *headReads) balances(ctx context.Context, vault common.Address, tokens []common.Address, block uint64) (map[common.Address]*big.Int, *big.Int, error) {
	n := new(big.Int).SetUint64(block)
	read := func(token common.Address, call func(context.Context) (*big.Int, error)) (*big.Int, error) {
		k := [2]common.Address{vault, token}
		v, err := h.share(ctx, block, &k, call)
		if err != nil {
			return nil, err
		}
		return new(big.Int).Set(v), nil
	}
	type answer struct {
		token common.Address
		v     *big.Int
		err   error
	}
	results := make(chan answer, len(tokens))
	for _, t := range tokens {
		go func(t common.Address) {
			v, err := read(t, func(ctx context.Context) (*big.Int, error) {
				to := t
				data := append(append([]byte{}, selBalanceOf...), common.LeftPadBytes(vault.Bytes(), 32)...)
				res, err := h.chain.CallContract(ctx, ethereum.CallMsg{To: &to, Data: data}, n)
				if err != nil {
					return nil, err
				}
				if len(res) != 32 {
					return nil, fmt.Errorf("balanceOf %s: answer of %d bytes", t.Hex(), len(res))
				}
				return new(big.Int).SetBytes(res), nil
			})
			results <- answer{t, v, err}
		}(t)
	}
	native, nerr := read(common.Address{}, func(ctx context.Context) (*big.Int, error) { return h.chain.BalanceAt(ctx, vault, n) })
	if nerr != nil {
		native = nil
	}
	out := map[common.Address]*big.Int{}
	var err error
	for range tokens {
		a := <-results
		if a.err != nil {
			err = fmt.Errorf("balanceOf %s: %w", a.token.Hex(), a.err)
			continue
		}
		out[a.token] = a.v
	}
	if err != nil {
		return nil, native, err
	}
	return out, native, nil
}
