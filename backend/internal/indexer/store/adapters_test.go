package store_test

import (
	"reflect"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

var (
	watchAdapter = common.HexToAddress("0xada0000000000000000000000000000000000001")
	houseAdapter = common.HexToAddress("0x00000000000000000000000000000000000ada97")
	codeA        = crypto.Keccak256Hash(it.AdapterRuntime)
	codeB        = crypto.Keccak256Hash([]byte{0x60, 0x01, 0x60, 0x00, 0xfd})
)

func (e *propEnv) adapterItem(a common.Address) (store.AdapterView, bool) {
	e.t.Helper()
	page, ok := e.st.Adapters(it.VectorVault)
	if !ok {
		e.t.Fatal("vault unknown")
	}
	for _, v := range page.Items {
		if v.Adapter == lowerHex(a) {
			return v, true
		}
	}
	return store.AdapterView{}, false
}

func lowerHex(a common.Address) string { return strings.ToLower(a.Hex()) }

// TestAdapterWatchEnabled: an enabled adapter is unchecked until its codehash is recorded and read, ok while the
// reads match, and adapter-changed once they differ. The recorded codehash survives a restart; reads do not.
// Disabling drops the adapter, and re-enabling starts a new baseline.
func TestAdapterWatchEnabled(t *testing.T) {
	e := newPropEnv(t)
	enableAt := e.next(0)
	e.commit(it.AdapterSet(t, it.VectorVault, watchAdapter, true, enableAt))
	enabledBlock := e.block

	v, ok := e.adapterItem(watchAdapter)
	if !ok || v.Status != store.AdapterUnchecked || v.Codehash != nil || v.EnabledBlock != enabledBlock ||
		v.EnabledTx != enableAt.Tx || v.EnabledAt != itoa(enableAt.Time) {
		t.Fatalf("after enable: %+v %v", v, ok)
	}
	tasks := e.st.AdapterCodePending(10)
	want := []store.AdapterCodeTask{{Vault: it.VectorVault, Adapter: watchAdapter, EnabledBlock: enabledBlock}}
	if !reflect.DeepEqual(tasks, want) {
		t.Fatalf("pending %+v, want %+v", tasks, want)
	}
	// A codehash for another enable, or a block before the enable, is not recorded.
	if n, err := e.st.CommitAdapterCode([]store.AdapterCode{
		{Vault: it.VectorVault, Adapter: watchAdapter, EnabledBlock: enabledBlock - 1, Codehash: codeA, Block: enabledBlock},
		{Vault: it.VectorVault, Adapter: watchAdapter, EnabledBlock: enabledBlock, Codehash: codeA, Block: enabledBlock - 1},
		{Vault: it.VectorVault, Adapter: houseAdapter, EnabledBlock: enabledBlock, Codehash: codeA, Block: enabledBlock},
	}); n != 0 || err != nil {
		t.Fatalf("stale codehashes recorded: %d, %v", n, err)
	}
	if n, err := e.st.CommitAdapterCode([]store.AdapterCode{
		{Vault: it.VectorVault, Adapter: watchAdapter, EnabledBlock: enabledBlock, Codehash: codeA, Block: enabledBlock},
	}); n != 1 || err != nil {
		t.Fatalf("CommitAdapterCode: %d, %v", n, err)
	}
	if len(e.st.AdapterCodePending(10)) != 0 {
		t.Fatal("a recorded adapter is still pending")
	}
	if v, _ = e.adapterItem(watchAdapter); v.Status != store.AdapterUnchecked || *v.Codehash != codeA || *v.CodehashBlock != enabledBlock {
		t.Fatalf("before a read: %+v", v)
	}
	now := blockTime(enabledBlock) + 60
	e.st.ObserveAdapterCode(watchAdapter, codeA, int64(now))
	if v, _ = e.adapterItem(watchAdapter); v.Status != store.AdapterOK || *v.ObservedCodehash != codeA || *v.CheckedAt != itoa(now) {
		t.Fatalf("matching read: %+v", v)
	}
	if e.st.AdapterChanged(watchAdapter, now) {
		t.Fatal("AdapterChanged on a matching read")
	}
	e.st.ObserveAdapterCode(watchAdapter, codeB, int64(now+300))
	// An older read never replaces a newer one.
	e.st.ObserveAdapterCode(watchAdapter, codeA, int64(now+1))
	if v, _ = e.adapterItem(watchAdapter); v.Status != store.AdapterChanged || *v.ObservedCodehash != codeB {
		t.Fatalf("changed read: %+v", v)
	}
	if !e.st.AdapterChanged(watchAdapter, now) {
		t.Fatal("AdapterChanged is false after a change")
	}
	if got := e.st.WatchedAdapters(now); !reflect.DeepEqual(got, []common.Address{watchAdapter}) {
		t.Fatalf("watched %v", got)
	}

	// After a restart the codehash is still recorded, and the adapter is unchecked until the next read.
	e.reopen()
	if v, _ = e.adapterItem(watchAdapter); v.Status != store.AdapterUnchecked || v.Codehash == nil || *v.Codehash != codeA {
		t.Fatalf("after reopen: %+v", v)
	}
	// A repeated enable keeps the baseline.
	e.commit(it.AdapterSet(t, it.VectorVault, watchAdapter, true, e.next(0)))
	if v, _ = e.adapterItem(watchAdapter); v.EnabledBlock != enabledBlock || v.Codehash == nil {
		t.Fatalf("repeated enable: %+v", v)
	}
	// Disabled: not listed, not watched.
	e.commit(it.AdapterSet(t, it.VectorVault, watchAdapter, false, e.next(0)))
	if _, ok := e.adapterItem(watchAdapter); ok {
		t.Fatal("a disabled adapter is listed")
	}
	if got := e.st.WatchedAdapters(now); len(got) != 0 {
		t.Fatalf("watched after disable: %v", got)
	}
	// Enabled again: a new baseline is needed.
	e.commit(it.AdapterSet(t, it.VectorVault, watchAdapter, true, e.next(0)))
	if v, _ = e.adapterItem(watchAdapter); v.EnabledBlock != e.block || v.Codehash != nil || v.Status != store.AdapterUnchecked {
		t.Fatalf("re-enabled: %+v", v)
	}
	if tasks := e.st.AdapterCodePending(10); len(tasks) != 1 || tasks[0].EnabledBlock != e.block {
		t.Fatalf("pending after re-enable: %+v", tasks)
	}
}

// TestAdapterProposalWatchAndExecution: an adapter.enable proposal's watch measures from its signed codehash, is
// watched while open, and is executed by a later AdapterSet(adapter, true) on the vault.
func TestAdapterProposalWatchAndExecution(t *testing.T) {
	e := newPropEnv(t)
	spec := it.AdapterSpec(it.VectorChainID, it.VectorVault, watchAdapter, it.AdapterRuntime)
	id := e.mustPut(e.sign(prop{operator: propOp, nonce: 1, payload: it.AdapterPayload(t, spec), based: e.block}), propT0)
	now := propT0 + 10
	w := e.view(id, now).AdapterWatch
	if w == nil || w.Status != store.AdapterUnchecked || *w.Codehash != codeA || w.Adapter != lowerHex(watchAdapter) {
		t.Fatalf("watch %+v", w)
	}
	if got := e.st.WatchedAdapters(now); !reflect.DeepEqual(got, []common.Address{watchAdapter}) {
		t.Fatalf("watched %v", got)
	}
	e.st.ObserveAdapterCode(watchAdapter, codeB, int64(now))
	if w = e.view(id, now).AdapterWatch; w.Status != store.AdapterChanged {
		t.Fatalf("watch after change %+v", w)
	}
	if !e.st.AdapterChanged(watchAdapter, now) {
		t.Fatal("AdapterChanged is false for an open proposal")
	}
	// Other kinds have no watch.
	rid := e.mustPut(e.sign(prop{operator: propOp, nonce: 2, payload: it.RevokePayload(t, 1), based: e.block}), propT0)
	if e.view(rid, now).AdapterWatch != nil {
		t.Fatal("a permit.revoke has an adapter watch")
	}
	// Another adapter's enable does not execute it; this one's does.
	e.commit(it.AdapterSet(t, it.VectorVault, houseAdapter, true, e.next(0)))
	e.wantStatus(id, now, store.ProposalPending)
	at := e.next(0)
	e.commit(it.AdapterSet(t, it.VectorVault, watchAdapter, true, at))
	e.wantStatus(id, now, store.ProposalExecuted)
	if ex := e.view(id, now).Executed; ex == nil || ex.TxHash != at.Tx || ex.Block != e.block {
		t.Fatalf("execution %+v", ex)
	}
	e.reopen()
	e.wantStatus(id, now, store.ProposalExecuted)
}
