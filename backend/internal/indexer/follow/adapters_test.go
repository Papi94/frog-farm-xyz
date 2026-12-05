package follow_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"math/big"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// fakeCodeRPC answers eth_blockNumber and eth_getCode. code maps an adapter to its current code; historic, when
// set, answers block-number reads, and an adapter missing from it fails like a node without that state.
type fakeCodeRPC struct {
	mu       sync.Mutex
	head     uint64
	code     map[common.Address][]byte
	historic map[common.Address][]byte
	calls    []string
	// onLatest, when set, runs during each latest-block code read, before it answers.
	onLatest func(common.Address)
}

func (f *fakeCodeRPC) CallContext(_ context.Context, result any, method string, args ...any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch method {
	case "eth_blockNumber":
		f.calls = append(f.calls, method)
		*(result.(*hexutil.Uint64)) = hexutil.Uint64(f.head)
		return nil
	case "eth_getCode":
		a, tag := args[0].(common.Address), args[1].(string)
		f.calls = append(f.calls, method+" "+tag)
		if tag == "latest" && f.onLatest != nil {
			f.onLatest(a)
		}
		code := f.code[a]
		if tag != "latest" && tag != hexutil.EncodeUint64(f.head) {
			c, ok := f.historic[a]
			if !ok {
				return errors.New("missing trie node")
			}
			code = c
		}
		*(result.(*hexutil.Bytes)) = append([]byte(nil), code...)
		return nil
	}
	return errors.New("unexpected call " + method)
}

func (f *fakeCodeRPC) set(a common.Address, code []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.code[a] = code
}

// TestAdapterWatcher: baselines at the enabling block, or at the head when the node has no state for it; a re-read
// that differs flags adapter-changed, logged once; a proposal's adapter is watched while open.
func TestAdapterWatcher(t *testing.T) {
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	archived := common.HexToAddress("0xada0000000000000000000000000000000000001")
	pruned := common.HexToAddress("0xada0000000000000000000000000000000000002")
	proposed := common.HexToAddress("0xada0000000000000000000000000000000000003")
	// lateCode had no code at the enabling block; code deployed later must be a change, never the baseline.
	lateCode := common.HexToAddress("0xada0000000000000000000000000000000000004")
	t0 := uint64(1_796_400_000)
	at := func(i uint) it.At { return it.At{Block: 1, Time: t0, Index: i} }
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 1, ToHash: it.BlockHash(1), Logs: []store.RawLog{
		it.VaultCreated(it.Factory, it.Owner, it.VectorVault, at(0)),
		it.GrantCreated(t, it.VectorVault, 1, it.DevAddress(t, 1), common.HexToAddress("0x600d000000000000000000000000000000000001"),
			common.HexToAddress("0x9a65000000000000000000000000000000000002"), at(1)),
		it.AdapterSet(t, it.VectorVault, archived, true, at(2)),
		it.AdapterSet(t, it.VectorVault, pruned, true, at(3)),
		it.AdapterSet(t, it.VectorVault, lateCode, true, at(4)),
	}}, true); err != nil {
		t.Fatal(err)
	}
	spec := it.AdapterSpec(it.VectorChainID, it.VectorVault, proposed, it.AdapterRuntime)
	req := it.SignProposal(t, it.VectorChainID, it.ProposalSpec{Vault: it.VectorVault, Operator: it.DevAddress(t, 1),
		Nonce: 1, IssuedAt: t0, ExpiresAt: t0 + 3600, Payload: it.AdapterPayload(t, spec)}, 1, 1, 1)
	if err := st.CommitProposal(store.ProposalRecord{Request: req, ReceivedAt: int64(t0)},
		store.ProposalLimits{OpenPerAgent: 5, OpenPerVault: 5, DailyPerAgent: 5}); err != nil {
		t.Fatal(err)
	}

	oldCode, newCode := it.AdapterRuntime, []byte{0x60, 0x01, 0x60, 0x00, 0xfd}
	rpc := &fakeCodeRPC{head: 50,
		code:     map[common.Address][]byte{archived: oldCode, pruned: oldCode, proposed: oldCode, lateCode: oldCode},
		historic: map[common.Address][]byte{archived: oldCode, lateCode: {}}}
	var logs bytes.Buffer
	now := time.Unix(int64(t0)+60, 0)
	w := follow.NewAdapterWatcher(rpc, st, follow.AdapterConfig{Now: func() time.Time { return now }},
		slog.New(slog.NewTextHandler(&logs, nil)))
	if err := w.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	page, _ := st.Adapters(it.VectorVault)
	if len(page.Items) != 3 {
		t.Fatalf("items %+v", page.Items)
	}
	h := crypto.Keccak256Hash(oldCode)
	for i, wantBlock := range []uint64{1, 50} {
		v := page.Items[i]
		if v.Status != store.AdapterOK || *v.Codehash != h || *v.CodehashBlock != wantBlock {
			t.Fatalf("item %d: %+v (codehashBlock %v)", i, v, v.CodehashBlock)
		}
	}
	if v := page.Items[2]; v.Status != store.AdapterChanged || *v.Codehash != crypto.Keccak256Hash(nil) || *v.CodehashBlock != 1 {
		t.Fatalf("empty at enable: %+v", v)
	}
	if got := st.WatchedAdapters(uint64(now.Unix())); len(got) != 4 {
		t.Fatalf("watched %v", got)
	}

	// A second sync records nothing new and only re-reads.
	before := len(rpc.calls)
	if err := w.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := rpc.calls[before:]; len(got) != 4 {
		t.Fatalf("second sync calls %v, want 4 latest reads", got)
	}

	rpc.set(archived, newCode)
	rpc.set(proposed, nil)
	for range 2 {
		if err := w.Sync(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	page, _ = st.Adapters(it.VectorVault)
	if page.Items[0].Status != store.AdapterChanged || page.Items[1].Status != store.AdapterOK {
		t.Fatalf("after change: %+v", page.Items)
	}
	props, _, _ := st.Proposals(it.VectorVault, false, uint64(now.Unix()), "", 10)
	if aw := props.Items[0].AdapterWatch; aw.Status != store.AdapterChanged || *aw.ObservedCodehash != crypto.Keccak256Hash(nil) {
		t.Fatalf("proposal watch %+v", aw)
	}
	if n := bytes.Count(logs.Bytes(), []byte("adapter code changed")); n != 3 {
		t.Fatalf("logged %d changes, want 3 (once per adapter):\n%s", n, logs.String())
	}
	// The code changing back to the baseline does not clear the latched flag.
	rpc.set(archived, oldCode)
	if err := w.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	if page, _ = st.Adapters(it.VectorVault); page.Items[0].Status != store.AdapterChanged || *page.Items[0].ObservedCodehash != h {
		t.Fatalf("after reverting: %+v", page.Items[0])
	}
}

// TestAdapterWatcherRoundRobin: with more watched adapters than MaxPerSync, each sync reads the next ones.
func TestAdapterWatcherRoundRobin(t *testing.T) {
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	logs := []store.RawLog{it.VaultCreated(it.Factory, it.Owner, it.VectorVault, it.At{Block: 1, Time: 1})}
	rpc := &fakeCodeRPC{head: 1, code: map[common.Address][]byte{}, historic: map[common.Address][]byte{}}
	var adapters []common.Address
	for i := range 3 {
		addr := common.BigToAddress(big.NewInt(int64(0xada0 + i)))
		adapters = append(adapters, addr)
		rpc.code[addr] = []byte{byte(i + 1)}
		logs = append(logs, it.AdapterSet(t, it.VectorVault, addr, true, it.At{Block: 1, Time: 1, Index: uint(i + 1)}))
	}
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 1, ToHash: it.BlockHash(1), Logs: logs}, true); err != nil {
		t.Fatal(err)
	}
	w := follow.NewAdapterWatcher(rpc, st, follow.AdapterConfig{MaxPerSync: 2}, nil)
	for range 2 {
		if err := w.Sync(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	page, _ := st.Adapters(it.VectorVault)
	for _, v := range page.Items {
		if v.CheckedAt == nil || v.Status != store.AdapterOK {
			t.Fatalf("adapter %s not read after two syncs: %+v", v.Adapter, v)
		}
	}
}

// TestAdapterWatcherIgnoresStaleRead: a read that started before the owner disabled and re-enabled the adapter, and
// finished after the new baseline was recorded, never latches the new baseline.
func TestAdapterWatcherIgnoresStaleRead(t *testing.T) {
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	adapter := common.HexToAddress("0xada0000000000000000000000000000000000001")
	oldCode, newCode := it.AdapterRuntime, []byte{0x60, 0x01, 0x60, 0x00, 0xfd}
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 1, ToHash: it.BlockHash(1), Logs: []store.RawLog{
		it.VaultCreated(it.Factory, it.Owner, it.VectorVault, it.At{Block: 1, Time: 1}),
		it.AdapterSet(t, it.VectorVault, adapter, true, it.At{Block: 1, Time: 1, Index: 1}),
	}}, true); err != nil {
		t.Fatal(err)
	}
	rpc := &fakeCodeRPC{head: 1, code: map[common.Address][]byte{adapter: oldCode}, historic: map[common.Address][]byte{adapter: oldCode}}
	w := follow.NewAdapterWatcher(rpc, st, follow.AdapterConfig{}, nil)
	if err := w.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	// During the next read the owner disables and re-enables the adapter, its new baseline is recorded, and the read
	// itself returns other code.
	rpc.onLatest = func(common.Address) {
		rpc.onLatest = nil
		if err := st.CommitChain(store.ChainBatch{From: 2, To: 2, ToHash: it.BlockHash(2), Logs: []store.RawLog{
			it.AdapterSet(t, it.VectorVault, adapter, false, it.At{Block: 2, Time: 2}),
			it.AdapterSet(t, it.VectorVault, adapter, true, it.At{Block: 2, Time: 2, Index: 1}),
		}}, true); err != nil {
			t.Error(err)
		}
		if _, err := st.CommitAdapterCode([]store.AdapterCode{{Vault: it.VectorVault, Adapter: adapter, EnabledBlock: 2,
			Codehash: crypto.Keccak256Hash(oldCode), Block: 2}}); err != nil {
			t.Error(err)
		}
		rpc.code[adapter] = newCode
	}
	if err := w.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	page, _ := st.Adapters(it.VectorVault)
	if len(page.Items) != 1 || page.Items[0].Status == store.AdapterChanged {
		t.Fatalf("a stale read latched the new baseline: %+v", page.Items)
	}
	// The next read, from the current generation, does latch.
	if err := w.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	if page, _ = st.Adapters(it.VectorVault); page.Items[0].Status != store.AdapterChanged {
		t.Fatalf("a current read did not latch: %+v", page.Items[0])
	}
}
