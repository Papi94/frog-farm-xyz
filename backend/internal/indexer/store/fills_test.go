package store_test

import (
	"math/big"
	"reflect"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

var otherVault = common.HexToAddress("0x00000000000000000000000000000000000000dd")

func e30(n int64) *big.Int {
	x := new(big.Int).Exp(big.NewInt(10), big.NewInt(30), nil)
	return x.Add(x, big.NewInt(n))
}

// fillsHistory creates the vector vault with grants 1 (block 12), 3 (block 12), 2 (block 13), and 5 (block 15), and
// another vault with its own grant 1. Grants 1 and 2 have fills interleaved across blocks 14, 16, and 18 with amounts
// above 2^64; grant 3 and the other vault's grant 1 have fills that a request for 1 and 2 must exclude.
func fillsHistory(t *testing.T) []store.ChainBatch {
	op := it.DevAddress(t, 1)
	v := it.VectorVault
	return []store.ChainBatch{
		{From: 10, To: 13, ToHash: it.BlockHash(13), Logs: []store.RawLog{
			it.VaultCreated(it.Factory, it.Owner, v, it.At{Block: 11, Index: 0, Tx: tx(1)}),
			it.VaultCreated(it.Factory, it.Owner, otherVault, it.At{Block: 11, Index: 1, Tx: tx(1)}),
			it.GrantCreated(t, v, 1, op, tokenA, tokenB, it.At{Block: 12, Index: 0, Tx: tx(2)}),
			it.GrantCreated(t, v, 3, op, tokenA, tokenB, it.At{Block: 12, Index: 1, Tx: tx(2)}),
			it.GrantCreated(t, otherVault, 1, op, tokenA, tokenB, it.At{Block: 12, Index: 2, Tx: tx(2)}),
			it.GrantCreated(t, v, 2, op, tokenB, tokenA, it.At{Block: 13, Index: 0, Tx: tx(3)}),
		}},
		{From: 14, To: 20, ToHash: it.BlockHash(20), Logs: []store.RawLog{
			it.ExecutedFill(t, v, 2, op, tokenB, tokenA, e30(1), big.NewInt(70), it.At{Block: 14, Time: 1400, Index: 0, Tx: tx(10)}),
			it.ExecutedFill(t, v, 1, op, tokenA, tokenB, big.NewInt(40), e30(2), it.At{Block: 14, Time: 1400, Index: 1, Tx: tx(11)}),
			it.ExecutedFill(t, v, 3, op, tokenA, tokenB, big.NewInt(99), big.NewInt(99), it.At{Block: 14, Time: 1400, Index: 2, Tx: tx(12)}),
			it.GrantCreated(t, v, 5, op, tokenA, tokenB, it.At{Block: 15, Index: 0, Tx: tx(13)}),
			it.ExecutedFill(t, v, 1, op, tokenA, tokenB, e30(3), e30(4), it.At{Block: 16, Time: 1600, Index: 0, Tx: tx(14)}),
			it.ExecutedFill(t, otherVault, 1, op, tokenA, tokenB, big.NewInt(77), big.NewInt(77), it.At{Block: 16, Time: 1600, Index: 1, Tx: tx(15)}),
			it.ExecutedFill(t, v, 2, op, tokenB, tokenA, big.NewInt(5), big.NewInt(6), it.At{Block: 18, Time: 1800, Index: 3, Tx: tx(16)}),
		}},
	}
}

func commitAll(t *testing.T, s *store.Store, bs []store.ChainBatch) {
	t.Helper()
	for _, b := range bs {
		if err := s.CommitChain(b, false); err != nil {
			t.Fatal(err)
		}
	}
}

func sum(xs ...*big.Int) string {
	s := new(big.Int)
	for _, x := range xs {
		s.Add(s, x)
	}
	return s.String()
}

func TestFillsLedger(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir)
	commitAll(t, s, fillsHistory(t))
	// An empty range advances the indexed block past the last fill.
	if err := s.CommitChain(store.ChainBatch{From: 21, To: 25, ToHash: it.BlockHash(25)}, false); err != nil {
		t.Fatal(err)
	}

	want := costbasis.Ledger{
		Vault: it.VectorVault, Grants: []string{"1", "2", "5"}, IndexedBlock: 25, FromBlock: 12,
		Count: 4, LastBlock: 18,
		Fingerprint: costbasis.Fingerprint([]common.Hash{tx(10), tx(11), tx(14), tx(16)}),
		ByGrant: []costbasis.GrantTotals{
			{GrantID: "1", Count: 2, AmountIn: sum(big.NewInt(40), e30(3)), AmountOut: sum(e30(2), e30(4))},
			{GrantID: "2", Count: 2, AmountIn: sum(e30(1), big.NewInt(5)), AmountOut: "76"},
			{GrantID: "5", Count: 0, AmountIn: "0", AmountOut: "0"},
		},
		Fills: []costbasis.LedgerFill{
			{GrantID: "2", TokenIn: tokenB, TokenOut: tokenA, AmountIn: e30(1).String(), AmountOut: "70", Block: 14, BlockTime: 1400, TxHash: tx(10), LogIndex: 0},
			{GrantID: "1", TokenIn: tokenA, TokenOut: tokenB, AmountIn: "40", AmountOut: e30(2).String(), Block: 14, BlockTime: 1400, TxHash: tx(11), LogIndex: 1},
			{GrantID: "1", TokenIn: tokenA, TokenOut: tokenB, AmountIn: e30(3).String(), AmountOut: e30(4).String(), Block: 16, BlockTime: 1600, TxHash: tx(14), LogIndex: 0},
			{GrantID: "2", TokenIn: tokenB, TokenOut: tokenA, AmountIn: "5", AmountOut: "6", Block: 18, BlockTime: 1800, TxHash: tx(16), LogIndex: 3},
		},
	}
	check := func(s *store.Store, wantIndexed uint64) {
		t.Helper()
		w := want
		w.IndexedBlock = wantIndexed
		// Request order does not matter; the ledger lists grants ascending.
		got, ok := s.Fills(it.VectorVault, []string{"5", "2", "1"})
		if !ok || !reflect.DeepEqual(got, w) {
			t.Fatalf("ledger:\n got %+v\nwant %+v", got, w)
		}
		// The ledger's totals agree with the same fills summed independently.
		tot, ok := got.Totals()
		if !ok {
			t.Fatal("ledger totals do not parse")
		}
		var gf []costbasis.GrantFill
		for _, f := range w.Fills {
			in, _ := new(big.Int).SetString(f.AmountIn, 10)
			out, _ := new(big.Int).SetString(f.AmountOut, 10)
			gf = append(gf, costbasis.GrantFill{GrantID: f.GrantID, AmountIn: in, AmountOut: out, TxHash: f.TxHash, Block: f.Block})
		}
		if !tot.Equal(costbasis.TotalsOf(gf)) {
			t.Fatal("ledger totals differ from the fills' totals")
		}
	}
	check(s, 25)
	// After a restart the state is replayed from the log; the ledger is the same at the last persisted block.
	s.Close()
	s = open(t, dir)
	defer s.Close()
	check(s, 20)

	// FromBlock is the lowest creation block of the requested grants the indexer knows.
	if got, _ := s.Fills(it.VectorVault, []string{"2", "5"}); got.FromBlock != 13 || got.Count != 2 {
		t.Fatalf("grants 2 and 5: %+v", got)
	}
	if got, _ := s.Fills(it.VectorVault, []string{"5", "99"}); got.FromBlock != 15 || got.Count != 0 {
		t.Fatalf("grants 5 and 99: %+v", got)
	}

	// Unknown grants: no fills, a zero fingerprint, zero sums, FromBlock 0, and non-nil lists.
	got, ok := s.Fills(it.VectorVault, []string{"99"})
	if !ok || got.Count != 0 || got.LastBlock != 0 || got.FromBlock != 0 || got.Fingerprint != (common.Hash{}) ||
		got.Fills == nil || len(got.Fills) != 0 ||
		!reflect.DeepEqual(got.ByGrant, []costbasis.GrantTotals{{GrantID: "99", AmountIn: "0", AmountOut: "0"}}) {
		t.Fatalf("unknown grant: %+v", got)
	}

	// The other vault sees only its own grant 1 fill.
	got, ok = s.Fills(otherVault, []string{"1"})
	if !ok || got.Count != 1 || got.Fills[0].TxHash != tx(15) || got.ByGrant[0].AmountIn != "77" || got.FromBlock != 12 {
		t.Fatalf("other vault: %+v", got)
	}

	// IDs sort by value, not as strings.
	if got, _ := s.Fills(it.VectorVault, []string{"10", "9", "100"}); !reflect.DeepEqual(got.Grants, []string{"9", "10", "100"}) {
		t.Fatalf("grant order: %v", got.Grants)
	}

	if _, ok := s.Fills(common.HexToAddress("0x00000000000000000000000000000000000000ee"), []string{"1"}); ok {
		t.Fatal("found an unknown vault")
	}
}
