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

// headReads answers the summary's reads at the indexed head with at most one RPC call per block for its time and per
// (block, vault, token) for balanceOf and (block, vault) for the native balance: concurrent callers share one call
// in flight, and answers are cached for the newest block asked. A read for an older block is not cached. A failed
// call is not cached, so the next request retries it.
type headReads struct {
	blocks blockReader
	chain  headChain

	mu     sync.Mutex
	block  uint64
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
	return &headReads{blocks: blocks, chain: chain, values: map[[2]common.Address]*flight{}}
}

// share runs call once per key at block among concurrent callers. get and set address the slot for the key.
func (h *headReads) share(ctx context.Context, block uint64, get func() *flight, set func(*flight), call func(context.Context) (*big.Int, error)) (*big.Int, error) {
	h.mu.Lock()
	if block > h.block {
		h.block, h.time, h.values = block, nil, map[[2]common.Address]*flight{}
	}
	if block < h.block {
		h.mu.Unlock()
		ctx, cancel := context.WithTimeout(ctx, headReadTimeout)
		defer cancel()
		return call(ctx)
	}
	if f := get(); f != nil {
		h.mu.Unlock()
		select {
		case <-f.done:
			return f.v, f.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	f := &flight{done: make(chan struct{})}
	set(f)
	h.mu.Unlock()
	// The call outlives a caller that gives up, so the callers waiting on it still get its answer.
	cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), headReadTimeout)
	f.v, f.err = call(cctx)
	cancel()
	close(f.done)
	if f.err != nil {
		h.mu.Lock()
		if block == h.block && get() == f {
			set(nil)
		}
		h.mu.Unlock()
	}
	return f.v, f.err
}

func (h *headReads) blockTime(ctx context.Context, block uint64) (uint64, error) {
	v, err := h.share(ctx, block, func() *flight { return h.time }, func(f *flight) { h.time = f },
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
		v, err := h.share(ctx, block, func() *flight { return h.values[k] }, func(f *flight) {
			if f == nil {
				delete(h.values, k)
			} else {
				h.values[k] = f
			}
		}, call)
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
