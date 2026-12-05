package ingest

import (
	"context"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// TestGateBoundsConcurrency (Codex I1): a gate admits n holders; the next caller gives up after the wait or when its
// context ends, and a released slot is reusable.
func TestGateBoundsConcurrency(t *testing.T) {
	g := newGate(2, 20*time.Millisecond)
	ctx := context.Background()
	if !g.acquire(ctx) || !g.acquire(ctx) {
		t.Fatal("free slots refused")
	}
	start := time.Now()
	if g.acquire(ctx) {
		t.Fatal("a third holder was admitted")
	}
	if time.Since(start) < 20*time.Millisecond {
		t.Fatal("gave up before the wait")
	}
	cctx, cancel := context.WithCancel(ctx)
	cancel()
	if g.acquire(cctx) {
		t.Fatal("admitted with a cancelled context")
	}
	g.release()
	if !g.acquire(ctx) {
		t.Fatal("released slot refused")
	}
}

type blockingGrants struct{ release chan struct{} }

func (b blockingGrants) GetGrant(ctx context.Context, _ common.Address, _ *big.Int) (vault.Grant, error) {
	<-b.release
	return vault.Grant{}, nil
}

// TestGrantRPCGate: with every RPC slot held, readGrant gives up instead of queueing without bound.
func TestGrantRPCGate(t *testing.T) {
	h := &Handler{cfg: Config{ChainTimeout: time.Second}, rpc: newGate(1, 10*time.Millisecond)}
	bg := blockingGrants{release: make(chan struct{})}
	h.grants = bg
	done := make(chan struct{})
	go func() {
		h.readGrant(context.Background(), common.Address{}, big.NewInt(1))
		close(done)
	}()
	for len(h.rpc.slots) == 0 {
		time.Sleep(time.Millisecond)
	}
	if _, err := h.readGrant(context.Background(), common.Address{}, big.NewInt(1)); !errors.Is(err, errRPCBusy) {
		t.Fatalf("second RPC: %v", err)
	}
	close(bg.release)
	<-done
}
