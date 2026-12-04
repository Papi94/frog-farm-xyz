package main

import (
	"context"
	"errors"
	"math/big"
	"sync"
	"testing"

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

func TestPlanBalances(t *testing.T) {
	vault, token := common.Address{1}, common.Address{2}
	fc := &fakeCaller{bal: map[common.Address]int64{vault: 1000}}
	head, hasHead := uint64(10), true
	var headMu sync.Mutex
	b := newPlanBalances(fc, func() (uint64, bool) {
		headMu.Lock()
		defer headMu.Unlock()
		return head, hasHead
	}, nil)
	setHead := func(n uint64) {
		headMu.Lock()
		head = n
		headMu.Unlock()
	}

	// Unknown before the first answer; the read happens in the background at the indexed head.
	if _, ok := b.Balance(vault, token); ok {
		t.Fatal("balance known before any read")
	}
	b.wg.Wait()
	if v, ok := b.Balance(vault, token); !ok || v.Int64() != 1010 {
		t.Fatalf("balance %v %v, want 1010 at block 10", v, ok)
	}
	// Same head: cached, no further calls however many heartbeats ask.
	for range 50 {
		b.Balance(vault, token)
	}
	b.wg.Wait()
	if n := fc.count(); n != 1 {
		t.Fatalf("%d calls at one head, want 1", n)
	}
	// A new head serves the old answer at once and refreshes once.
	setHead(12)
	if v, _ := b.Balance(vault, token); v.Int64() != 1010 {
		t.Fatalf("served %v while refreshing", v)
	}
	b.Balance(vault, token)
	b.wg.Wait()
	if v, _ := b.Balance(vault, token); v.Int64() != 1012 || fc.count() != 2 {
		t.Fatalf("after refresh %v with %d calls", v, fc.count())
	}
	// A failed read keeps the last answer.
	fc.mu.Lock()
	fc.fail = true
	fc.mu.Unlock()
	setHead(13)
	b.Balance(vault, token)
	b.wg.Wait()
	if v, ok := b.Balance(vault, token); !ok || v.Int64() != 1012 {
		t.Fatalf("after a failed read %v %v", v, ok)
	}
	b.wg.Wait()
	// No indexed head yet: no read.
	b2 := newPlanBalances(fc, func() (uint64, bool) { return 0, false }, nil)
	before := fc.count()
	if _, ok := b2.Balance(vault, token); ok {
		t.Fatal("balance without a head")
	}
	b2.wg.Wait()
	if fc.count() != before {
		t.Fatal("read without an indexed head")
	}
}
