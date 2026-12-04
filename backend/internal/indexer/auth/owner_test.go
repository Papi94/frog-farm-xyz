package auth

import (
	"context"
	"errors"
	"math/big"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// ownerChain answers FrogVault.owner() with a settable owner and counts calls.
type ownerChain struct {
	mu    sync.Mutex
	owner common.Address
	err   error
	calls int
	gate  chan struct{}
}

func (o *ownerChain) CallContract(ctx context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	if o.gate != nil {
		<-o.gate
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls++
	if o.err != nil {
		return nil, o.err
	}
	return vault.ABI.Methods["owner"].Outputs.Pack(o.owner)
}

func (o *ownerChain) set(a common.Address, err error) {
	o.mu.Lock()
	o.owner, o.err = a, err
	o.mu.Unlock()
}

func TestOwnerCache(t *testing.T) {
	v := common.HexToAddress("0x00000000000000000000000000000000000000f1")
	alice, bob := common.HexToAddress("0xa11ce"), common.HexToAddress("0xb0b")
	chain := &ownerChain{owner: alice}
	clk := &clock{t: time.Unix(1_800_000_000, 0)}
	var mu sync.Mutex
	indexed := alice
	c := NewOwnerCache(chain, func(common.Address) (common.Address, bool) {
		mu.Lock()
		defer mu.Unlock()
		return indexed, true
	}, 30*time.Second, time.Second, clk.now)
	ctx := context.Background()

	if got, err := c.Owner(ctx, v); err != nil || got != alice || chain.calls != 1 {
		t.Fatalf("first read %s %v calls=%d", got.Hex(), err, chain.calls)
	}
	// Cached within the TTL, even after an on-chain transfer the follower has not indexed yet.
	chain.set(bob, nil)
	if got, _ := c.Owner(ctx, v); got != alice || chain.calls != 1 {
		t.Fatalf("cached read %s calls=%d", got.Hex(), chain.calls)
	}
	// The follower indexes OwnershipTransferred: the cache is bypassed at once.
	mu.Lock()
	indexed = bob
	mu.Unlock()
	if got, _ := c.Owner(ctx, v); got != bob || chain.calls != 2 {
		t.Fatalf("after indexed transfer %s calls=%d", got.Hex(), chain.calls)
	}
	// Without an indexed change, the TTL bounds staleness.
	chain.set(alice, nil)
	clk.add(30 * time.Second)
	if got, _ := c.Owner(ctx, v); got != alice || chain.calls != 3 {
		t.Fatalf("after TTL %s calls=%d", got.Hex(), chain.calls)
	}
	// Failures are returned and never cached.
	chain.set(alice, errors.New("rpc down"))
	clk.add(30 * time.Second)
	if _, err := c.Owner(ctx, v); err == nil {
		t.Fatal("RPC error swallowed")
	}
	chain.set(bob, nil)
	if got, err := c.Owner(ctx, v); err != nil || got != bob {
		t.Fatalf("after recovery %s %v", got.Hex(), err)
	}
}

func TestOwnerCacheSharesConcurrentReads(t *testing.T) {
	v := common.HexToAddress("0x00000000000000000000000000000000000000f2")
	chain := &ownerChain{owner: common.HexToAddress("0xa11ce"), gate: make(chan struct{})}
	c := NewOwnerCache(chain, func(common.Address) (common.Address, bool) { return common.Address{}, true }, 0, 0, nil)
	var wg sync.WaitGroup
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := c.Owner(context.Background(), v); err != nil {
				t.Error(err)
			}
		}()
	}
	time.Sleep(50 * time.Millisecond)
	close(chain.gate)
	wg.Wait()
	if chain.calls != 1 {
		t.Fatalf("%d calls for 20 concurrent reads", chain.calls)
	}
}
