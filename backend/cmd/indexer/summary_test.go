package main

import (
	"context"
	"errors"
	"math/big"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
)

// countingChain answers balanceOf with the token's last byte, the native balance with 7, and block times with the
// block number, after a delay, and counts every call.
type countingChain struct {
	calls, natives, blocks atomic.Int64
	fail                   atomic.Bool
	mu                     sync.Mutex
	perKey                 map[string]int
}

func (c *countingChain) CallContract(_ context.Context, msg ethereum.CallMsg, block *big.Int) ([]byte, error) {
	c.calls.Add(1)
	c.mu.Lock()
	c.perKey[msg.To.Hex()+"@"+block.String()+"/"+common.BytesToAddress(msg.Data[4:]).Hex()]++
	c.mu.Unlock()
	time.Sleep(20 * time.Millisecond)
	if c.fail.Load() {
		return nil, errors.New("rpc down")
	}
	return common.LeftPadBytes([]byte{msg.To[19]}, 32), nil
}

func (c *countingChain) BalanceAt(context.Context, common.Address, *big.Int) (*big.Int, error) {
	c.natives.Add(1)
	time.Sleep(20 * time.Millisecond)
	return big.NewInt(7), nil
}

func (c *countingChain) BlockByNumber(_ context.Context, n uint64) (follow.Block, error) {
	c.blocks.Add(1)
	time.Sleep(20 * time.Millisecond)
	return follow.Block{Number: n, Time: 1_796_000_000 + n}, nil
}

// TestHeadReadsSingleFlight: 50 concurrent summaries of two vaults at one block make one balanceOf per (vault,
// token), one native read per vault, and one block read; a new block reads again; a failure is not cached.
func TestHeadReadsSingleFlight(t *testing.T) {
	c := &countingChain{perKey: map[string]int{}}
	h := newHeadReads(c, c)
	vaults := []common.Address{common.HexToAddress("0xa1"), common.HexToAddress("0xa2")}
	tokens := []common.Address{common.HexToAddress("0x11"), common.HexToAddress("0x12"), common.HexToAddress("0x13")}
	run := func(block uint64) {
		var wg sync.WaitGroup
		for i := 0; i < 50; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				v := vaults[i%2]
				bt, err := h.blockTime(context.Background(), block)
				if err != nil || bt != 1_796_000_000+block {
					t.Errorf("block time %d %v", bt, err)
				}
				bal, native, err := h.balances(context.Background(), v, tokens, block)
				if err != nil || native == nil || native.Int64() != 7 || len(bal) != 3 || bal[tokens[1]].Int64() != 0x12 {
					t.Errorf("balances %v %v %v", bal, native, err)
				}
			}(i)
		}
		wg.Wait()
	}
	run(100)
	if c.calls.Load() != 6 || c.natives.Load() != 2 || c.blocks.Load() != 1 {
		t.Fatalf("calls %d natives %d blocks %d, want 6 2 1", c.calls.Load(), c.natives.Load(), c.blocks.Load())
	}
	for k, n := range c.perKey {
		if n != 1 {
			t.Errorf("%s read %d times", k, n)
		}
	}
	run(101)
	if c.calls.Load() != 12 || c.natives.Load() != 4 || c.blocks.Load() != 2 {
		t.Fatalf("after a new block: calls %d natives %d blocks %d", c.calls.Load(), c.natives.Load(), c.blocks.Load())
	}
	// Requests snapshotted at the prior block still share: block 100 is kept, so a burst there costs nothing more.
	run(100)
	if c.calls.Load() != 12 || c.natives.Load() != 4 || c.blocks.Load() != 2 {
		t.Fatalf("prior block re-read: calls %d natives %d blocks %d", c.calls.Load(), c.natives.Load(), c.blocks.Load())
	}
	// A failed read is not cached: the next request at the same block calls again.
	c.fail.Store(true)
	if _, _, err := h.balances(context.Background(), common.HexToAddress("0xa3"), tokens[:1], 101); err == nil {
		t.Fatal("a failed balanceOf succeeded")
	}
	c.fail.Store(false)
	before := c.calls.Load()
	if _, _, err := h.balances(context.Background(), common.HexToAddress("0xa3"), tokens[:1], 101); err != nil || c.calls.Load() != before+1 {
		t.Fatalf("retry after failure: %v, %d calls", err, c.calls.Load()-before)
	}
}

// TestHeadReadsManyVaultsPriorBlock: after a newer block was read, 40 vaults asked concurrently at the prior block
// make one call per (vault, token); blocks beyond the newest four are read directly, not cached.
func TestHeadReadsManyVaultsPriorBlock(t *testing.T) {
	c := &countingChain{perKey: map[string]int{}}
	h := newHeadReads(c, c)
	token := []common.Address{common.HexToAddress("0x11")}
	if _, _, err := h.balances(context.Background(), common.HexToAddress("0xff"), token, 201); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if _, _, err := h.balances(context.Background(), common.BigToAddress(big.NewInt(int64(i%40+1))), token, 200); err != nil {
				t.Error(err)
			}
		}(i)
	}
	wg.Wait()
	if c.calls.Load() != 41 || c.natives.Load() != 41 {
		t.Fatalf("calls %d natives %d, want 41 41", c.calls.Load(), c.natives.Load())
	}
	for b := uint64(202); b <= 204; b++ {
		h.blockTime(context.Background(), b)
	}
	// 200 is now older than the four kept blocks (201-204): each read goes to the chain.
	before := c.calls.Load()
	for i := 0; i < 3; i++ {
		h.balances(context.Background(), common.HexToAddress("0x01"), token, 200)
	}
	if c.calls.Load() != before+3 {
		t.Fatalf("old block: %d calls, want 3", c.calls.Load()-before)
	}
}
