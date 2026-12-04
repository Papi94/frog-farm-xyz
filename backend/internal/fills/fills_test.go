package fills

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"path/filepath"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

var (
	now      = time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	vaultA   = common.HexToAddress("0x00000000000000000000000000000000000fa171")
	stableT  = common.HexToAddress("0x00000000000000000000000000000000000000c1")
	assetT   = common.HexToAddress("0x00000000000000000000000000000000000000b7")
	operator = common.HexToAddress("0x00000000000000000000000000000000000000ee")
	buyID    = big.NewInt(7)
	sellID   = big.NewInt(8)
)

// chainFill is one Executed event on the fake chain.
type chainFill struct {
	grant    *big.Int
	in, out  int64
	block    uint64
	tx       common.Hash
	side     sdk.Action
	bookTime time.Time
}

// world is a fake chain and indexer over the same fills, with call counters.
type world struct {
	fills      []chainFill
	head       uint64
	indexed    uint64
	indexerErr error
	// indexerDrop hides the indexer's newest fills, as a lagging or broken indexer would.
	indexerDrop int

	ledgerCalls, headerCalls int
	queries                  []ethereum.FilterQuery
}

func (w *world) add(side sdk.Action, in, out int64, block uint64) chainFill {
	g := buyID
	if side == sdk.ActionSell {
		g = sellID
	}
	f := chainFill{grant: g, in: in, out: out, block: block, side: side, tx: common.BigToHash(big.NewInt(int64(1000 + len(w.fills)))),
		bookTime: now.Add(time.Duration(len(w.fills)) * time.Hour)}
	w.fills = append(w.fills, f)
	w.head, w.indexed = max(w.head, block+5), max(w.indexed, block+2)
	return f
}

func (w *world) Ledger(_ context.Context, v common.Address, grants []*big.Int) (costbasis.Ledger, error) {
	w.ledgerCalls++
	if w.indexerErr != nil {
		return costbasis.Ledger{}, w.indexerErr
	}
	l := costbasis.Ledger{Vault: v, IndexedBlock: w.indexed, FromBlock: 50, Fills: []costbasis.LedgerFill{}}
	var gf []costbasis.GrantFill
	for _, f := range w.fills[:len(w.fills)-w.indexerDrop] {
		if f.block > w.indexed {
			continue
		}
		gf = append(gf, costbasis.GrantFill{GrantID: f.grant.String(), AmountIn: big.NewInt(f.in), AmountOut: big.NewInt(f.out), TxHash: f.tx, Block: f.block})
		l.Fills = append(l.Fills, costbasis.LedgerFill{GrantID: f.grant.String(), AmountIn: fmt.Sprint(f.in), AmountOut: fmt.Sprint(f.out),
			Block: f.block, TxHash: f.tx, BlockTime: uint64(f.bookTime.Unix())})
	}
	t := costbasis.TotalsOf(gf)
	l.Count, l.Fingerprint, l.LastBlock = t.Count, t.Fingerprint, t.LastBlock
	for _, g := range grants {
		in, out := t.In[g.String()], t.Out[g.String()]
		if in == nil {
			in, out = new(big.Int), new(big.Int)
		}
		l.ByGrant = append(l.ByGrant, costbasis.GrantTotals{GrantID: g.String(), AmountIn: in.String(), AmountOut: out.String()})
		l.Grants = append(l.Grants, g.String())
	}
	return l, nil
}

func (w *world) HeaderByNumber(context.Context, *big.Int) (*types.Header, error) {
	w.headerCalls++
	return &types.Header{Number: new(big.Int).SetUint64(w.head)}, nil
}

func (w *world) FilterLogs(_ context.Context, q ethereum.FilterQuery) ([]types.Log, error) {
	w.queries = append(w.queries, q)
	ev := vault.ABI.Events["Executed"]
	var out []types.Log
	for i, f := range w.fills {
		if f.block < q.FromBlock.Uint64() || f.block > q.ToBlock.Uint64() {
			continue
		}
		in, outTok := stableT, assetT
		if f.side == sdk.ActionSell {
			in, outTok = assetT, stableT
		}
		data, _ := ev.Inputs.NonIndexed().Pack(in, outTok, big.NewInt(f.in), big.NewInt(f.out), big.NewInt(1), [32]byte{})
		out = append(out, types.Log{Address: vaultA, Topics: []common.Hash{ev.ID, common.BigToHash(f.grant), common.BytesToHash(operator.Bytes())},
			Data: data, BlockNumber: f.block, TxHash: f.tx, Index: uint(i)})
	}
	return out, nil
}

func (w *world) rpcCalls() int { return w.headerCalls + len(w.queries) }

// book is the runner's book of the fills, as its receipts recorded them.
func (w *world) book() []sdk.Trade {
	var out []sdk.Trade
	for _, f := range w.fills {
		out = append(out, sdk.Trade{Time: f.bookTime, Side: f.side, Asset: "tWBTC", Amount: big.NewInt(f.in), Out: big.NewInt(f.out),
			Filled: true, TxHash: f.tx.Hex(), Block: f.block})
	}
	return out
}

func (w *world) reconciler(state string) *Reconciler {
	return &Reconciler{Vault: vaultA, Asset: "tWBTC", BuyGrant: buyID, SellGrant: sellID, Ledgers: w, Logs: w, MaxRange: 10,
		StatePath: state, Now: func() time.Time { return now }}
}

func twoBuys() *world {
	w := &world{}
	w.add(sdk.ActionBuy, 10_000000, 20000, 60)
	w.add(sdk.ActionBuy, 10_000000, 25000, 70)
	return w
}

func TestMatchMakesNoChainCalls(t *testing.T) {
	w := twoBuys()
	state := filepath.Join(t.TempDir(), "cp.json")
	r := w.reconciler(state)
	res := r.Verify(context.Background(), w.book(), "pre-sell")
	if !res.OK || res.Record.Outcome != OutcomeMatch || res.Rebuilt != nil {
		t.Fatalf("result = %+v", res.Record)
	}
	if w.rpcCalls() != 0 || w.ledgerCalls != 1 {
		t.Fatalf("rpc calls %d, indexer reads %d; a match must read the indexer once and the chain never", w.rpcCalls(), w.ledgerCalls)
	}
	if cp := r.Checkpoint(); cp == nil || cp.Block != w.indexed || cp.Count != 2 {
		t.Fatalf("checkpoint = %+v", cp)
	}
}

// A book tampered by one raw unit holds, rebuilds from one bounded eth_getLogs starting after the agreed checkpoint,
// and the rebuilt book then matches with no chain calls.
func TestTamperedBookRebuildsFromCheckpoint(t *testing.T) {
	w := twoBuys()
	r := w.reconciler(filepath.Join(t.TempDir(), "cp.json"))
	r.MaxRange = 1000
	if res := r.Verify(context.Background(), w.book(), "new-fill"); !res.OK {
		t.Fatalf("first check: %+v", res.Record)
	}
	cpBlock := r.Checkpoint().Block
	w.add(sdk.ActionBuy, 5_000000, 12000, 80)
	book := w.book()
	book[2].Out = big.NewInt(12001) // one raw unit off

	res := r.Verify(context.Background(), book, "pre-sell")
	if res.OK || res.Record.Outcome != OutcomeRebuilt || res.Record.Chain == nil {
		t.Fatalf("tampered book passed: %+v", res.Record)
	}
	if len(w.queries) != 1 || w.headerCalls != 1 || w.queries[0].FromBlock.Uint64() != cpBlock+1 || w.queries[0].ToBlock.Uint64() != w.head {
		t.Fatalf("queries = %+v (checkpoint %d, head %d)", w.queries, cpBlock, w.head)
	}
	q := w.queries[0]
	if len(q.Addresses) != 1 || q.Addresses[0] != vaultA || q.Topics[0][0] != vault.ABI.Events["Executed"].ID || len(q.Topics[1]) != 2 {
		t.Fatalf("query not filtered to the vault, the Executed topic, and the grants: %+v", q)
	}
	if res.Record.Book.Fingerprint != res.Record.Indexer.Fingerprint || res.Record.Book.In["7"] == res.Record.Indexer.In["7"] &&
		res.Record.Book.Out["7"] == res.Record.Indexer.Out["7"] {
		t.Fatalf("record should show both sides and the difference: %+v %+v", res.Record.Book, res.Record.Indexer)
	}
	if res.Rebuilt[2].Out.Int64() != 12000 || res.Rebuilt[2].Time != book[2].Time {
		t.Fatalf("rebuilt = %+v", res.Rebuilt[2])
	}
	calls := w.rpcCalls()
	again := r.Verify(context.Background(), res.Rebuilt, "pre-sell")
	if !again.OK || w.rpcCalls() != calls {
		t.Fatalf("rebuilt book: %+v, rpc calls %d -> %d", again.Record, calls, w.rpcCalls())
	}
}

func TestScanIsChunkedAndNeverFromGenesis(t *testing.T) {
	w := twoBuys()
	r := w.reconciler("")
	book := w.book()
	book[0].Amount = big.NewInt(1)
	res := r.Verify(context.Background(), book, "pre-sell")
	// No checkpoint: the scan starts at the grants' creation block, 50, and runs to the head, 75, in 10-block chunks.
	if res.OK || res.Record.ScanFrom != 50 || len(w.queries) != 3 {
		t.Fatalf("record %+v, %d queries", res.Record, len(w.queries))
	}
	for i, q := range w.queries {
		if q.ToBlock.Uint64()-q.FromBlock.Uint64() > 9 || q.FromBlock.Uint64() != 50+uint64(i)*10 {
			t.Fatalf("query %d = %d..%d", i, q.FromBlock, q.ToBlock)
		}
	}
	// An indexer that knows no grant creation gives no start: hold, never scan from genesis.
	w2 := twoBuys()
	r2 := w2.reconciler("")
	r2.Ledgers = noFrom{w2}
	if res := r2.Verify(context.Background(), book, "pre-sell"); res.OK || res.Record.Outcome != OutcomeNoStart || w2.rpcCalls() != 0 {
		t.Fatalf("no start: %+v, %d calls", res.Record, w2.rpcCalls())
	}
}

type noFrom struct{ w *world }

func (n noFrom) Ledger(ctx context.Context, v common.Address, g []*big.Int) (costbasis.Ledger, error) {
	l, err := n.w.Ledger(ctx, v, g)
	l.FromBlock = 0
	return l, err
}

func TestUnreachableIndexerHolds(t *testing.T) {
	w := twoBuys()
	w.indexerErr = errors.New("connection refused")
	res := w.reconciler("").Verify(context.Background(), w.book(), "pre-sell")
	if res.OK || res.Record.Outcome != OutcomeIndexerDown || w.rpcCalls() != 0 {
		t.Fatalf("result %+v, %d rpc calls", res.Record, w.rpcCalls())
	}
}

// A fill the indexer has not processed yet holds without chain calls.
func TestIndexerBehindHoldsWithoutRPC(t *testing.T) {
	w := twoBuys()
	f := w.add(sdk.ActionSell, 22500, 11_000000, 90)
	w.indexed = f.block - 1
	res := w.reconciler("").Verify(context.Background(), w.book(), "new-fill")
	if res.OK || res.Record.Outcome != OutcomeIndexerBehind || w.rpcCalls() != 0 {
		t.Fatalf("result %+v, %d rpc calls", res.Record, w.rpcCalls())
	}
}

func TestRestartUsesSavedCheckpoint(t *testing.T) {
	w := twoBuys()
	state := filepath.Join(t.TempDir(), "cp.json")
	if res := w.reconciler(state).Verify(context.Background(), w.book(), "new-fill"); !res.OK {
		t.Fatal(res.Record)
	}
	saved := w.indexed
	w.add(sdk.ActionBuy, 5_000000, 12000, 100)
	// After a restart the book lost the newest fill, as a crash before the audit write would: the new reconciler
	// reads the saved checkpoint and scans only after it.
	r := w.reconciler(state)
	if cp := r.Checkpoint(); cp == nil || cp.Block != saved {
		t.Fatalf("checkpoint not restored: %+v", cp)
	}
	res := r.Verify(context.Background(), w.book()[:2], "pre-sell")
	if res.OK || len(w.queries) == 0 || w.queries[0].FromBlock.Uint64() != saved+1 {
		t.Fatalf("result %+v, queries %+v", res.Record, w.queries)
	}
	if len(res.Rebuilt) != 3 || !res.Rebuilt[2].Filled || res.Rebuilt[2].Block != 100 {
		t.Fatalf("rebuilt = %+v", res.Rebuilt)
	}
	// A checkpoint for another grant set is ignored.
	other := w.reconciler(state)
	other.SellGrant = big.NewInt(99)
	if other.Checkpoint() != nil {
		t.Fatal("another grant set's checkpoint was used")
	}
}
