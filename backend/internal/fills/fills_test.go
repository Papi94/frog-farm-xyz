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
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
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

	ledgerCalls, listCalls, headerCalls, receiptCalls int
	queries                                           []ethereum.FilterQuery
	// receipts are the receipts the chain can serve, by transaction.
	receipts map[common.Hash]*types.Receipt
}

func (w *world) TransactionReceipt(_ context.Context, h common.Hash) (*types.Receipt, error) {
	w.receiptCalls++
	if rc, ok := w.receipts[h]; ok {
		return rc, nil
	}
	return nil, ethereum.NotFound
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

func (w *world) Ledger(_ context.Context, v common.Address, grants []*big.Int, withFills bool) (costbasis.Ledger, error) {
	w.ledgerCalls++
	if withFills {
		w.listCalls++
	}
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
	if !withFills {
		l.Fills = []costbasis.LedgerFill{}
	}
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

func (w *world) rpcCalls() int { return w.headerCalls + len(w.queries) + w.receiptCalls }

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
	return &Reconciler{Vault: vaultA, Asset: "tWBTC", BuyGrant: buyID, SellGrant: sellID, Ledgers: w, Logs: w, Receipts: w, MaxRange: 10,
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
	res := r.Verify(context.Background(), w.book(), "pre-sell", 0)
	if !res.OK || res.Record.Outcome != OutcomeMatch || res.Rebuilt != nil {
		t.Fatalf("result = %+v", res.Record)
	}
	if w.rpcCalls() != 0 || w.ledgerCalls != 1 || w.listCalls != 0 {
		t.Fatalf("rpc calls %d, indexer reads %d (%d lists); a match must read the indexer's totals once and the chain never",
			w.rpcCalls(), w.ledgerCalls, w.listCalls)
	}
	// The checkpoint is the newest agreed fill's block, 70, not the indexer's processed block.
	if cp := r.Checkpoint(); cp == nil || cp.Block != 70 || cp.Count != 2 {
		t.Fatalf("checkpoint = %+v", cp)
	}
	// Capped by the runner's head when the runner is behind.
	if res := r.Verify(context.Background(), w.book(), "pre-sell", 65); !res.OK || r.Checkpoint().Block != 65 {
		t.Fatalf("capped checkpoint = %+v", r.Checkpoint())
	}
}

// A book tampered by one raw unit holds, rebuilds from one bounded eth_getLogs starting after the agreed checkpoint,
// and the rebuilt book then matches with no chain calls.
func TestTamperedBookRebuildsFromCheckpoint(t *testing.T) {
	w := twoBuys()
	r := w.reconciler(filepath.Join(t.TempDir(), "cp.json"))
	r.MaxRange = 1000
	if res := r.Verify(context.Background(), w.book(), "new-fill", 0); !res.OK {
		t.Fatalf("first check: %+v", res.Record)
	}
	cpBlock := r.Checkpoint().Block
	w.add(sdk.ActionBuy, 5_000000, 12000, 80)
	book := w.book()
	book[2].Out = big.NewInt(12001) // one raw unit off

	res := r.Verify(context.Background(), book, "pre-sell", 0)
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
	again := r.Verify(context.Background(), res.Rebuilt, "pre-sell", 0)
	if !again.OK || w.rpcCalls() != calls {
		t.Fatalf("rebuilt book: %+v, rpc calls %d -> %d", again.Record, calls, w.rpcCalls())
	}
}

func TestScanIsChunkedAndNeverFromGenesis(t *testing.T) {
	w := twoBuys()
	r := w.reconciler("")
	book := w.book()
	book[0].Amount = big.NewInt(1)
	res := r.Verify(context.Background(), book, "pre-sell", 0)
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
	if res := r2.Verify(context.Background(), book, "pre-sell", 0); res.OK || res.Record.Outcome != OutcomeNoStart || w2.rpcCalls() != 0 {
		t.Fatalf("no start: %+v, %d calls", res.Record, w2.rpcCalls())
	}
}

type noFrom struct{ w *world }

func (n noFrom) Ledger(ctx context.Context, v common.Address, g []*big.Int, all bool) (costbasis.Ledger, error) {
	l, err := n.w.Ledger(ctx, v, g, all)
	l.FromBlock = 0
	return l, err
}

func TestUnreachableIndexerHolds(t *testing.T) {
	w := twoBuys()
	w.indexerErr = errors.New("connection refused")
	res := w.reconciler("").Verify(context.Background(), w.book(), "pre-sell", 0)
	if res.OK || res.Record.Outcome != OutcomeIndexerDown || w.rpcCalls() != 0 {
		t.Fatalf("result %+v, %d rpc calls", res.Record, w.rpcCalls())
	}
}

// A fill the indexer has not processed yet holds without chain calls.
func TestIndexerBehindHoldsWithoutRPC(t *testing.T) {
	w := twoBuys()
	f := w.add(sdk.ActionSell, 22500, 11_000000, 90)
	w.indexed = f.block - 1
	res := w.reconciler("").Verify(context.Background(), w.book(), "new-fill", 0)
	if res.OK || res.Record.Outcome != OutcomeIndexerBehind || w.rpcCalls() != 0 {
		t.Fatalf("result %+v, %d rpc calls", res.Record, w.rpcCalls())
	}
}

func TestRestartUsesSavedCheckpoint(t *testing.T) {
	w := twoBuys()
	state := filepath.Join(t.TempDir(), "cp.json")
	if res := w.reconciler(state).Verify(context.Background(), w.book(), "new-fill", 0); !res.OK {
		t.Fatal(res.Record)
	}
	saved := uint64(70)
	w.add(sdk.ActionBuy, 5_000000, 12000, 100)
	// After a restart the book lost the newest fill, as a crash before the audit write would: the new reconciler
	// reads the saved checkpoint and scans only after it.
	r := w.reconciler(state)
	if cp := r.Checkpoint(); cp == nil || cp.Block != saved {
		t.Fatalf("checkpoint not restored: %+v", cp)
	}
	res := r.Verify(context.Background(), w.book()[:2], "pre-sell", 0)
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

// pendingSale adds a sale that landed on chain in block, whose receipt the runner did not read in time: its book entry
// is pending, with the order's amount and no output.
func (w *world) pendingSale(q, out int64, block uint64) (chainFill, sdk.Trade) {
	f := w.add(sdk.ActionSell, q, out, block)
	ev := vault.ABI.Events["Executed"]
	data, _ := ev.Inputs.NonIndexed().Pack(assetT, stableT, big.NewInt(q), big.NewInt(out), big.NewInt(1), [32]byte{})
	if w.receipts == nil {
		w.receipts = map[common.Hash]*types.Receipt{}
	}
	w.receipts[f.tx] = &types.Receipt{Status: types.ReceiptStatusSuccessful, BlockNumber: new(big.Int).SetUint64(block), Logs: []*types.Log{{
		Address: vaultA, Topics: []common.Hash{ev.ID, common.BigToHash(sellID), common.BytesToHash(operator.Bytes())}, Data: data,
		BlockNumber: block, TxHash: f.tx}}}
	return f, sdk.Trade{Time: f.bookTime, Side: sdk.ActionSell, Asset: "tWBTC", Amount: big.NewInt(q), Pending: true, TxHash: f.tx.Hex()}
}

// A sale that landed while the indexer lags: the pre-sale check never passes with a pending trade, and one targeted
// receipt read turns it into a fill. The indexer, still behind, then holds with no further chain calls, so a second
// sale can never go out on a book that misses the first.
func TestPendingSaleLandedWhileIndexerLags(t *testing.T) {
	w := twoBuys()
	r := w.reconciler("")
	if res := r.Verify(context.Background(), w.book(), "new-fill", 0); !res.OK {
		t.Fatal(res.Record)
	}
	f, pend := w.pendingSale(22500, 11_000000, 90)
	w.indexed = 80 // the indexer has not processed block 90
	book := append(w.book()[:2], pend)

	res := r.Verify(context.Background(), book, "pre-sell", 0)
	if res.OK || res.Record.Outcome != OutcomePending || w.ledgerCalls != 1 {
		t.Fatalf("pending sale passed: %+v", res.Record)
	}
	resolved, pc := r.Resolve(context.Background(), book, 100)
	if pc.Checked != 1 || pc.Landed != 1 || w.receiptCalls != 1 {
		t.Fatalf("resolve = %+v, %d receipt calls", pc, w.receiptCalls)
	}
	got := resolved[2]
	if !got.Filled || got.Pending || got.Out.Int64() != 11_000000 || got.Amount.Int64() != 22500 || got.Block != 90 || got.TxHash != f.tx.Hex() {
		t.Fatalf("resolved = %+v", got)
	}
	before := w.rpcCalls()
	res = r.Verify(context.Background(), resolved, "pre-sell", 0)
	if res.OK || res.Record.Outcome != OutcomeIndexerBehind || w.rpcCalls() != before {
		t.Fatalf("lagging indexer: %+v, rpc %d -> %d", res.Record, before, w.rpcCalls())
	}
	// Once the indexer catches up, the three sides agree.
	w.indexed = 95
	if res := r.Verify(context.Background(), resolved, "pre-sell", 0); !res.OK {
		t.Fatalf("after catch-up: %+v", res.Record)
	}
}

// A sale with no receipt anywhere stays pending: every sale holds until its outcome is known.
func TestPendingSaleUnknownStaysPending(t *testing.T) {
	w := twoBuys()
	r := w.reconciler("")
	unknown := sdk.Trade{Time: now, Side: sdk.ActionSell, Asset: "tWBTC", Amount: big.NewInt(1), Pending: true,
		TxHash: common.BigToHash(big.NewInt(777)).Hex()}
	book, pc := r.Resolve(context.Background(), append(w.book(), unknown), 100)
	if pc.Unknown != 1 || !r.Pending(book) {
		t.Fatalf("resolve = %+v", pc)
	}
	if res := r.Verify(context.Background(), book, "pre-sell", 0); res.OK || res.Record.Outcome != OutcomePending {
		t.Fatalf("verify = %+v", res.Record)
	}
	// A reverted sale is settled as no fill.
	w.receipts = map[common.Hash]*types.Receipt{common.HexToHash(unknown.TxHash): {Status: types.ReceiptStatusFailed, BlockNumber: big.NewInt(99)}}
	book, pc = r.Resolve(context.Background(), book, 100)
	if pc.Failed != 1 || r.Pending(book) || book[len(book)-1].Filled {
		t.Fatalf("reverted = %+v %+v", pc, book[len(book)-1])
	}
}

type nonces struct {
	mined uint64
	calls int
}

func (n *nonces) NonceAt(_ context.Context, a common.Address, _ *big.Int) (uint64, error) {
	n.calls++
	if a != operator {
		return 0, errors.New("wrong account")
	}
	return n.mined, nil
}

// A sale that was dropped and replaced never mines. It is settled as no fill only when the operator's mined nonce is
// past its nonce, its receipt is still not found, and the same holds again at least ReplaceBlocks blocks later: one
// observation, which a lagging replica can produce for a sale that landed, never settles it.
func TestReplacedPendingTradeIsSettled(t *testing.T) {
	w := twoBuys()
	r := w.reconciler("")
	n := &nonces{mined: 5}
	r.Nonces, r.Operator, r.ReplaceBlocks = n, operator, 5
	five := uint64(5)
	stuck := sdk.Trade{Time: now, Side: sdk.ActionSell, Asset: "tWBTC", Amount: big.NewInt(1), Pending: true,
		TxHash: common.BigToHash(big.NewInt(888)).Hex(), Nonce: &five}
	resolve := func(book []sdk.Trade, head uint64) ([]sdk.Trade, audit.PendingCheck) {
		return r.Resolve(context.Background(), book, head)
	}
	book, pc := resolve(append(w.book(), stuck), 100)
	if pc.Unknown != 1 || pc.Replaced != 0 || !r.Pending(book) {
		t.Fatalf("nonce 5 not yet used: %+v", pc)
	}
	n.mined = 6
	// First observation: not enough.
	if book, pc = resolve(book, 101); pc.Replaced != 0 || !r.Pending(book) {
		t.Fatalf("one observation settled it: %+v", pc)
	}
	// Again, too soon.
	if book, pc = resolve(book, 104); pc.Replaced != 0 || !r.Pending(book) {
		t.Fatalf("settled within 5 blocks: %+v", pc)
	}
	// Unknown head never settles.
	if book, pc = resolve(book, 0); pc.Replaced != 0 {
		t.Fatalf("settled with no head: %+v", pc)
	}
	if book, pc = resolve(book, 106); pc.Replaced != 1 || r.Pending(book) || book[len(book)-1].Filled {
		t.Fatalf("replaced: %+v %+v", pc, book[len(book)-1])
	}
	if res := r.Verify(context.Background(), book, "pre-sell", 0); !res.OK {
		t.Fatalf("after settling: %+v", res.Record)
	}
}

// A trade whose nonce looks used on one read but whose receipt then appears is a fill, not a replacement.
func TestReplacedObservationResetsWhenTheSaleLands(t *testing.T) {
	w := twoBuys()
	r := w.reconciler("")
	n := &nonces{mined: 9}
	r.Nonces, r.Operator = n, operator
	f, pend := w.pendingSale(22500, 11_000000, 90)
	eight := uint64(8)
	pend.Nonce = &eight
	receipt := w.receipts[f.tx]
	delete(w.receipts, f.tx) // a lagging replica does not have the receipt yet
	book := append(w.book()[:2], pend)
	book, pc := r.Resolve(context.Background(), book, 100)
	if pc.Replaced != 0 || !r.Pending(book) {
		t.Fatalf("first observation: %+v", pc)
	}
	w.receipts[f.tx] = receipt
	book, pc = r.Resolve(context.Background(), book, 200)
	if pc.Landed != 1 || !book[2].Filled {
		t.Fatalf("landed sale: %+v %+v", pc, book[2])
	}
}
