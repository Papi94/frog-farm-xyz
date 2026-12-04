package main

import (
	"context"
	"errors"
	"math/big"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
)

type fakeCaller struct {
	mu    sync.Mutex
	calls []uint64
	fail  bool
	bal   map[common.Address]int64
}

func (f *fakeCaller) CallContract(_ context.Context, msg ethereum.CallMsg, block *big.Int) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, block.Uint64())
	if f.fail {
		return nil, errors.New("rpc down")
	}
	if len(msg.Data) != 36 || string(msg.Data[:4]) != string(selBalanceOf) {
		return nil, errors.New("not balanceOf")
	}
	owner := common.BytesToAddress(msg.Data[4:])
	return common.LeftPadBytes(big.NewInt(f.bal[owner]+int64(block.Uint64())).Bytes(), 32), nil
}

func (f *fakeCaller) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func (f *fakeCaller) setFail(v bool) {
	f.mu.Lock()
	f.fail = v
	f.mu.Unlock()
}

func TestPlanBalances(t *testing.T) {
	vault, token := common.Address{1}, common.Address{2}
	fc := &fakeCaller{bal: map[common.Address]int64{vault: 1000}}
	b := newPlanBalances(fc, nil)
	clock := time.Unix(1_000_000, 0)
	b.now = func() time.Time { return clock }

	// Unknown before the first answer; the read happens in the background at the snapshot's block.
	if _, ok := b.Balance(vault, token, 10); ok {
		t.Fatal("balance known before any read")
	}
	b.wg.Wait()
	if v, ok := b.Balance(vault, token, 10); !ok || v.Int64() != 1010 {
		t.Fatalf("balance %v %v, want 1010 at block 10", v, ok)
	}
	// Same block: cached, no further calls however many heartbeats ask.
	for range 50 {
		b.Balance(vault, token, 10)
	}
	b.wg.Wait()
	if n := fc.count(); n != 1 {
		t.Fatalf("%d calls at one block, want 1", n)
	}
	// A newer snapshot block serves the older answer at once and reads once at exactly that block.
	if v, _ := b.Balance(vault, token, 12); v.Int64() != 1010 {
		t.Fatalf("served %v while refreshing", v)
	}
	b.Balance(vault, token, 12)
	b.wg.Wait()
	if v, _ := b.Balance(vault, token, 12); v.Int64() != 1012 || fc.count() != 2 || fc.calls[1] != 12 {
		t.Fatalf("after refresh %v with calls %v", v, fc.calls)
	}
	// An older snapshot than the cached answer gets no answer rather than a future balance.
	if _, ok := b.Balance(vault, token, 11); ok {
		t.Fatal("answered block 11 with the block 12 balance")
	}

	// A failed read keeps the last answer and backs off: no retry until the backoff passes, then doubling.
	fc.setFail(true)
	b.Balance(vault, token, 13)
	b.wg.Wait()
	calls := fc.count()
	for range 20 {
		if v, ok := b.Balance(vault, token, 13); !ok || v.Int64() != 1012 {
			t.Fatalf("after a failed read %v %v", v, ok)
		}
	}
	b.wg.Wait()
	if fc.count() != calls {
		t.Fatalf("retried during backoff: %d calls, want %d", fc.count(), calls)
	}
	clock = clock.Add(planBalanceBackoff)
	b.Balance(vault, token, 13)
	b.wg.Wait()
	if fc.count() != calls+1 {
		t.Fatalf("no retry after the backoff")
	}
	clock = clock.Add(planBalanceBackoff) // second failure doubled the wait
	b.Balance(vault, token, 13)
	b.wg.Wait()
	if fc.count() != calls+1 {
		t.Fatalf("retried before the doubled backoff")
	}
	fc.setFail(false)
	clock = clock.Add(planBalanceBackoff)
	b.Balance(vault, token, 13)
	b.wg.Wait()
	if v, _ := b.Balance(vault, token, 13); v.Int64() != 1013 {
		t.Fatalf("after recovery %v", v)
	}

	// Block 0 (no indexed head yet): no read.
	before := fc.count()
	if _, ok := b.Balance(common.Address{9}, token, 0); ok {
		t.Fatal("balance without a block")
	}
	b.wg.Wait()
	if fc.count() != before {
		t.Fatal("read without an indexed block")
	}
}

func TestPlanBalancesLRU(t *testing.T) {
	fc := &fakeCaller{bal: map[common.Address]int64{}}
	b := newPlanBalances(fc, nil)
	token := common.Address{2}
	vault := func(i int) common.Address { return common.BigToAddress(big.NewInt(int64(i + 100))) }
	for i := range planBalanceMaxKeys {
		b.Balance(vault(i), token, 5)
	}
	b.wg.Wait()
	// Touch the oldest entry, then add one more: only the least recently asked (vault 1) is evicted.
	b.Balance(vault(0), token, 5)
	b.Balance(vault(planBalanceMaxKeys), token, 5)
	b.wg.Wait()
	if b.lru.Len() != planBalanceMaxKeys {
		t.Fatalf("%d entries, want %d", b.lru.Len(), planBalanceMaxKeys)
	}
	b.mu.Lock()
	_, kept0 := b.entries[[2]common.Address{vault(0), token}]
	_, kept1 := b.entries[[2]common.Address{vault(1), token}]
	_, kept2 := b.entries[[2]common.Address{vault(2), token}]
	b.mu.Unlock()
	if !kept0 || kept1 || !kept2 {
		t.Fatalf("eviction kept vault0=%v vault1=%v vault2=%v; want only vault 1 evicted", kept0, kept1, kept2)
	}
	if v, ok := b.Balance(vault(0), token, 5); !ok || v.Int64() != 5 {
		t.Fatalf("recently used entry lost its answer: %v %v", v, ok)
	}
}
