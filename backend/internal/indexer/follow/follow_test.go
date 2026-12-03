package follow_test

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// fakeRPC is an in-memory chain. Logs carry the hash of their block at the time they were added.
type fakeRPC struct {
	mu       sync.Mutex
	head     uint64
	hashes   map[uint64]common.Hash
	logs     []types.Log
	failLogs int
	ranges   [][2]uint64
	// duringLogs runs once, inside the next eth_getLogs call, with the lock held.
	duringLogs func()
}

func newFakeRPC(head uint64) *fakeRPC {
	f := &fakeRPC{head: head, hashes: map[uint64]common.Hash{}}
	for n := uint64(0); n <= 1000; n++ {
		f.hashes[n] = indexertest.BlockHash(n)
	}
	return f
}

func (f *fakeRPC) add(l store.RawLog) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.logs = append(f.logs, types.Log{
		Address: l.Address, Topics: l.Topics, Data: l.Data, BlockNumber: l.Block,
		BlockHash: f.hashes[l.Block], TxHash: l.TxHash, Index: l.Index,
	})
}

func (f *fakeRPC) BlockNumber(context.Context) (uint64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.head, nil
}

func (f *fakeRPC) BlockByNumber(_ context.Context, n uint64) (follow.Block, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if n > f.head {
		return follow.Block{}, errors.New("not found")
	}
	return follow.Block{Number: n, Hash: f.hashes[n], Time: 1000 + n}, nil
}

func (f *fakeRPC) FilterLogs(_ context.Context, q ethereum.FilterQuery) ([]types.Log, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failLogs > 0 {
		f.failLogs--
		return nil, errors.New("query returned more than 10000 results")
	}
	if hook := f.duringLogs; hook != nil {
		f.duringLogs = nil
		hook()
	}
	from, to := q.FromBlock.Uint64(), q.ToBlock.Uint64()
	f.ranges = append(f.ranges, [2]uint64{from, to})
	var out []types.Log
	for _, l := range f.logs {
		if l.BlockNumber < from || l.BlockNumber > to || !slices.Contains(q.Addresses, l.Address) {
			continue
		}
		if len(q.Topics) > 0 && len(q.Topics[0]) > 0 && !slices.Contains(q.Topics[0], l.Topics[0]) {
			continue
		}
		out = append(out, l)
	}
	return out, nil
}

func (f *fakeRPC) setHash(n uint64, h common.Hash) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hashes[n] = h
}

var (
	tokenA = common.HexToAddress("0x00000000000000000000000000000000000000a1")
	tokenB = common.HexToAddress("0x00000000000000000000000000000000000000b2")
	vaultB = common.HexToAddress("0x00000000000000000000000000000000000000b0")
)

func cfg() follow.Config {
	return follow.Config{
		Factory: indexertest.Factory, StartBlock: 3, Confirmations: 2, MaxBlockRange: 4, AddressesPerQuery: 1,
		PollInterval: 10 * time.Millisecond, PersistEvery: time.Hour,
	}
}

func openStore(t *testing.T, dir string) *store.Store {
	t.Helper()
	st, err := store.Open(dir, store.Meta{ChainID: 31337, Factory: indexertest.Factory, StartBlock: 3}, nil)
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func drain(t *testing.T, f *follow.Follower) {
	t.Helper()
	for i := 0; i < 100; i++ {
		more, err := f.Step(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if !more {
			return
		}
	}
	t.Fatal("follower did not catch up")
}

func TestFollowerIndexesConfirmedBlocks(t *testing.T) {
	rpc := newFakeRPC(20)
	op := indexertest.DevAddress(t, 1)
	v := indexertest.VectorVault
	rpc.add(indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, v, indexertest.At{Block: 5}))
	rpc.add(indexertest.GrantCreated(t, v, 1, op, tokenA, tokenB, indexertest.At{Block: 7}))
	rpc.add(indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, vaultB, indexertest.At{Block: 9, Index: 0}))
	// Same block as vault B's creation.
	rpc.add(indexertest.GrantCreated(t, vaultB, 1, op, tokenA, tokenB, indexertest.At{Block: 9, Index: 1}))
	rpc.add(indexertest.Executed(t, v, 1, op, tokenA, tokenB, 10, indexertest.At{Block: 12}))
	// Not confirmed yet at head 20 with 2 confirmations.
	rpc.add(indexertest.GrantRevoked(v, 1, indexertest.At{Block: 19}))
	// A log from an address the factory never created.
	rpc.add(indexertest.GrantRevoked(common.HexToAddress("0x00000000000000000000000000000000000000ee"), 1, indexertest.At{Block: 10}))

	dir := t.TempDir()
	st := openStore(t, dir)
	f, err := follow.New(rpc, st, cfg(), nil)
	if err != nil {
		t.Fatal(err)
	}
	drain(t, f)
	if c, _ := st.Cursor(); c.Block != 18 || c.Hash != indexertest.BlockHash(18) {
		t.Fatalf("cursor %+v, want block 18", c)
	}
	for _, r := range rpc.ranges {
		if r[1]-r[0]+1 > 4 {
			t.Fatalf("eth_getLogs range %v exceeds maxBlockRange", r)
		}
	}
	if vs := st.VaultAddresses(); len(vs) != 2 {
		t.Fatalf("vaults: %v", vs)
	}
	if _, ok := st.Grant(vaultB, "1"); !ok {
		t.Fatal("grant created in the vault's creation block was missed")
	}
	g, _ := st.Grant(v, "1")
	if g.Revoked || g.Executions != 1 || g.CreatedAt != 1007 {
		t.Fatalf("grant: %+v", g)
	}

	// The head moves; the revocation becomes confirmed. A restart continues from the stored cursor.
	st.Close()
	rpc.mu.Lock()
	rpc.head = 25
	rpc.mu.Unlock()
	st = openStore(t, dir)
	defer st.Close()
	f, _ = follow.New(rpc, st, cfg(), nil)
	drain(t, f)
	g, _ = st.Grant(v, "1")
	if !g.Revoked || g.RevokedAt != 1019 || g.RevokedBlock != 19 {
		t.Fatalf("revocation: %+v", g)
	}
}

func TestFollowerStopsOnDeepReorg(t *testing.T) {
	rpc := newFakeRPC(10)
	rpc.add(indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, indexertest.VectorVault, indexertest.At{Block: 4}))
	st := openStore(t, t.TempDir())
	defer st.Close()
	f, _ := follow.New(rpc, st, cfg(), nil)
	drain(t, f)
	// Block 8 was processed with 2 confirmations; a reorg that replaces it is deeper than the confirmations.
	rpc.setHash(8, common.Hash{0xde, 0xad})
	rpc.mu.Lock()
	rpc.head = 12
	rpc.mu.Unlock()
	if _, err := f.Step(context.Background()); !errors.Is(err, follow.ErrDeepReorg) {
		t.Fatalf("step after a deep reorg: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := f.Run(ctx); !errors.Is(err, follow.ErrDeepReorg) {
		t.Fatalf("Run: %v", err)
	}
}

// A reorg deeper than the confirmations can land while a range is being read. If it replaces only blocks without
// followed logs, the logs alone cannot show it, so the follower must still refuse to commit the range and then stop.
func TestFollowerDetectsDeepReorgDuringARange(t *testing.T) {
	rpc := newFakeRPC(10)
	rpc.add(indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, indexertest.VectorVault, indexertest.At{Block: 4}))
	st := openStore(t, t.TempDir())
	defer st.Close()
	f, _ := follow.New(rpc, st, cfg(), nil)
	drain(t, f)
	if c, _ := st.Cursor(); c.Block != 8 {
		t.Fatalf("cursor %+v", c)
	}
	rpc.mu.Lock()
	rpc.head = 14
	rpc.duringLogs = func() {
		// Replace blocks 7 and up, below the stored cursor, after the follower checked the cursor.
		for n := uint64(7); n <= 1000; n++ {
			rpc.hashes[n] = common.Hash{0xf0, byte(n)}
		}
	}
	rpc.mu.Unlock()
	var err error
	for i := 0; i < 3 && !errors.Is(err, follow.ErrDeepReorg); i++ {
		_, err = f.Step(context.Background())
		if c, _ := st.Cursor(); c.Block != 8 {
			t.Fatalf("committed blocks past the cursor after a deep reorg: %+v", c)
		}
	}
	if !errors.Is(err, follow.ErrDeepReorg) {
		t.Fatalf("deep reorg during a range was not detected: %v", err)
	}
}

func TestFollowerRetriesInconsistentLogs(t *testing.T) {
	rpc := newFakeRPC(10)
	rpc.add(indexertest.VaultCreated(indexertest.Factory, indexertest.Owner, indexertest.VectorVault, indexertest.At{Block: 4}))
	// The node now reports another block 4 than the one the log came from: a reorg inside the confirmation window.
	rpc.setHash(4, common.Hash{0xbe, 0xef})
	st := openStore(t, t.TempDir())
	defer st.Close()
	f, _ := follow.New(rpc, st, cfg(), nil)
	if _, err := f.Step(context.Background()); err == nil {
		t.Fatal("committed logs whose block hash is no longer canonical")
	}
	if _, ok := st.Cursor(); ok || len(st.VaultAddresses()) != 0 {
		t.Fatal("the store changed")
	}
}

func TestFollowerShrinksRangeOnProviderErrors(t *testing.T) {
	rpc := newFakeRPC(40)
	rpc.failLogs = 2
	st := openStore(t, t.TempDir())
	defer st.Close()
	c := cfg()
	c.MaxBlockRange = 8
	f, _ := follow.New(rpc, st, c, nil)
	for i := 0; i < 2; i++ {
		if _, err := f.Step(context.Background()); err == nil {
			t.Fatal("expected the injected error")
		}
	}
	if _, err := f.Step(context.Background()); err != nil {
		t.Fatal(err)
	}
	if r := rpc.ranges[0]; r[1]-r[0]+1 != 2 {
		t.Fatalf("range after two failures: %v, want 2 blocks", r)
	}
	drain(t, f)
	if cur, _ := st.Cursor(); cur.Block != 38 {
		t.Fatalf("cursor %d", cur.Block)
	}
}
