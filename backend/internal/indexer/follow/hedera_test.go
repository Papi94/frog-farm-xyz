package follow_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

type mirrorFake struct {
	mu    sync.Mutex
	addr  map[uint64]common.Address
	err   error
	calls int
}

func (m *mirrorFake) AccountEVMAddress(_ context.Context, num uint64) (common.Address, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	if m.err != nil {
		return common.Address{}, m.err
	}
	a, ok := m.addr[num]
	if !ok {
		return common.Address{}, settings.ErrAccountUnresolved
	}
	return a, nil
}

// On Hedera testnet, the relay reports a settings transaction's sender as the owner's long-zero address (the real
// case: vault 0xc9Ba...2E25, owner 0x53aa...92c9, account 0.0.11717801). The follower resolves it through the mirror
// node before storing the fact: resolved to the owner it is valid, resolved to anyone else it is not-owner, and an
// unreachable mirror node fails the range for a retry instead of recording a verdict. A replay of the store needs no
// mirror node.
func TestFollowerResolvesHederaLongZeroSenders(t *testing.T) {
	alias := common.HexToAddress("0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9")
	longZero := common.HexToAddress("0x0000000000000000000000000000000000b2cca9")
	otherLongZero := common.HexToAddress("0x0000000000000000000000000000000000b2ccaa")
	v, op := indexertest.VectorVault, indexertest.DevAddress(t, 1)
	doc := strings.Replace(string(trench(t, "10")), `"chainId":31337`, `"chainId":296`, 1)

	rpc := newFakeRPC(20)
	rpc.add(indexertest.VaultCreated(indexertest.Factory, alias, v, indexertest.At{Block: 4}))
	rpc.add(indexertest.TokenSet(t, v, tokenA, common.Address{0xfe, 1}, indexertest.At{Block: 5, Index: 0}))
	rpc.add(indexertest.TokenSet(t, v, tokenB, common.Address{0xfe, 2}, indexertest.At{Block: 5, Index: 1}))
	hire := txHash(1)
	rpc.add(indexertest.GrantCreated(t, v, 1, op, tokenA, tokenB, indexertest.At{Block: 6, Index: 0, Tx: hire}))
	rpc.add(indexertest.GrantRateLimitSet(t, v, 1, 4, 21600, indexertest.At{Block: 6, Index: 1, Tx: hire}))
	rpc.txs[hire] = settings.Tx{Hash: hire, From: longZero, To: &v, Status: 1, Block: 6, Input: settingsCall(t, suffixOf(t, []byte(doc)))}
	stranger := txHash(2)
	rpc.add(indexertest.AdapterSet(t, v, adapter, true, indexertest.At{Block: 8, Tx: stranger}))
	rpc.txs[stranger] = settings.Tx{Hash: stranger, From: otherLongZero, To: &v, Status: 1, Block: 8,
		Input: settingsCall(t, suffixOf(t, []byte(strings.Replace(doc, `"buySize":"10"`, `"buySize":"11"`, 1))))}

	dir := t.TempDir()
	open := func() *store.Store {
		st, err := store.Open(dir, store.Meta{ChainID: 296, Factory: indexertest.Factory, StartBlock: 3}, nil)
		if err != nil {
			t.Fatal(err)
		}
		return st
	}
	st := open()
	if _, err := follow.New(rpc, st, cfg(), nil); err == nil {
		t.Fatal("a Hedera follower without a mirror resolver was accepted")
	}
	m := &mirrorFake{addr: map[uint64]common.Address{0xb2cca9: alias, 0xb2ccaa: common.HexToAddress("0x00000000000000000000000000000000c0ffee00")},
		err: errors.New("mirror node unreachable")}
	c := cfg()
	c.Accounts = m
	f, err := follow.New(rpc, st, c, nil)
	if err != nil {
		t.Fatal(err)
	}
	// The mirror node is down: the range with the hire fails and nothing is recorded for it.
	for i := 0; i < 10; i++ {
		if _, err := f.Step(context.Background()); err != nil {
			break
		}
	}
	if vs, _ := st.Settings(v, store.Page{Limit: 50}); len(vs.History) != 0 {
		t.Fatalf("recorded while the mirror node was down: %+v", vs.History)
	}
	m.mu.Lock()
	m.err = nil
	m.mu.Unlock()
	drain(t, f)

	check := func(st *store.Store) {
		t.Helper()
		vs, _ := st.Settings(v, store.Page{Limit: 50})
		if len(vs.History) != 2 {
			t.Fatalf("history %+v", vs.History)
		}
		if h := vs.History[0]; h.TxHash != hire || h.Status != settings.StatusValid || h.From != longZero {
			t.Fatalf("hire: %+v", h)
		}
		if h := vs.History[1]; h.Status != settings.StatusInvalid || h.Error != settings.CodeNotOwner {
			t.Fatalf("other sender: %+v", h)
		}
		if cur, ok := vs.Current[settings.FarmhandTrenchDigger]; !ok || cur.TxHash != hire {
			t.Fatalf("current %+v", vs.Current)
		}
	}
	check(st)
	st.Close()
	calls := m.calls
	st = open() // replay from disk: no mirror calls
	defer st.Close()
	check(st)
	if m.calls != calls {
		t.Fatal("the replay asked the mirror node")
	}
}
