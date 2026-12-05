package store_test

import (
	"encoding/json"
	"math/big"
	"slices"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/money"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

func transferLog(token, from, to common.Address, amount int64, at it.At) store.RawLog {
	return store.RawLog{Address: token, Topics: []common.Hash{store.TransferTopic, topicOf(from), topicOf(to)},
		Data: common.LeftPadBytes(big.NewInt(amount).Bytes(), 32), Block: at.Block, BlockHash: it.BlockHash(at.Block),
		BlockTime: at.Time, TxHash: at.Tx, Index: at.Index}
}

func withdrawnLog(t *testing.T, v, token, to common.Address, amount int64, at it.At) store.RawLog {
	t.Helper()
	data, err := vault.ABI.Events["Withdrawn"].Inputs.NonIndexed().Pack(big.NewInt(amount))
	if err != nil {
		t.Fatal(err)
	}
	return store.RawLog{Address: v, Topics: []common.Hash{store.WithdrawnTopic, topicOf(token), topicOf(to)}, Data: data,
		Block: at.Block, BlockHash: it.BlockHash(at.Block), BlockTime: at.Time, TxHash: at.Tx, Index: at.Index}
}

func txh(n int64) common.Hash { return common.BigToHash(big.NewInt(0x7700 + n)) }

// TestMoneyRecords: transfers, Withdrawn events, token metadata, rounds, and backfill records replay to the same
// state; coverage grows only contiguously; duplicates and spam transfers are ignored.
func TestMoneyRecords(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir, meta(), nil)
	if err != nil {
		t.Fatal(err)
	}
	v, ownerA, spam, stranger := it.VectorVault, common.HexToAddress("0x53aa"), common.HexToAddress("0x5"), common.HexToAddress("0x77")
	batch := store.ChainBatch{From: 10, To: 20, ToHash: it.BlockHash(20), CoversTokens: []common.Address{tokenA},
		CoversWithdrawn: true, Logs: []store.RawLog{
			it.VaultCreated(it.Factory, ownerA, v, it.At{Block: 11, Time: 1000, Tx: txh(1)}),
			it.TokenSet(t, v, tokenA, feed, it.At{Block: 12, Time: 1010, Tx: txh(2)}),
			transferLog(tokenA, ownerA, v, 500, it.At{Block: 13, Time: 1020, Tx: txh(3)}),
			// A token the vault never named: its transfer is not one of the vault's facts.
			transferLog(spam, stranger, v, 1_000_000, it.At{Block: 14, Time: 1030, Tx: txh(4)}),
			transferLog(tokenA, v, ownerA, 20, it.At{Block: 15, Time: 1040, Tx: txh(5), Index: 0}),
			withdrawnLog(t, v, tokenA, ownerA, 20, it.At{Block: 15, Time: 1040, Tx: txh(5), Index: 1}),
		}}
	if err := st.CommitChain(batch, true); err != nil {
		t.Fatal(err)
	}
	// tokenB was never covered: its history starts at the vault's creation block (11), not the start block (10),
	// because no vault can have money facts before the first one exists.
	if st.Coverage(tokenA) != 21 || st.Coverage(common.Address{}) != 21 || st.Coverage(tokenB) != 11 {
		t.Fatalf("coverage %d %d %d", st.Coverage(tokenA), st.Coverage(common.Address{}), st.Coverage(tokenB))
	}
	// tokenB starts being followed at 21: the range does not touch its first uncovered block, so it stays at 11.
	if err := st.CommitChain(store.ChainBatch{From: 21, To: 25, ToHash: it.BlockHash(25),
		CoversTokens: []common.Address{tokenA, tokenB}, CoversWithdrawn: true}, true); err != nil {
		t.Fatal(err)
	}
	if st.Coverage(tokenB) != 11 || st.Coverage(tokenA) != 26 {
		t.Fatalf("tokenB coverage %d, tokenA %d", st.Coverage(tokenB), st.Coverage(tokenA))
	}
	// A backfill past the cursor is refused; one below it extends tokenB, and a repeated log is not counted twice.
	dup := transferLog(tokenA, ownerA, v, 500, it.At{Block: 13, Time: 1020, Tx: txh(3)})
	if err := st.CommitTransfers(store.TransferBatch{From: 10, To: 26, Tokens: []common.Address{tokenB}}); err == nil {
		t.Fatal("backfill past the cursor accepted")
	}
	if err := st.CommitTransfers(store.TransferBatch{From: 10, To: 25, Tokens: []common.Address{tokenA, tokenB},
		Logs: []store.RawLog{dup, transferLog(tokenB, ownerA, v, 7, it.At{Block: 16, Time: 1050, Tx: txh(6)})}}); err != nil {
		t.Fatal(err)
	}
	if st.Coverage(tokenB) != 26 {
		t.Fatalf("tokenB coverage after backfill %d", st.Coverage(tokenB))
	}
	if err := st.CommitTokenMeta(store.TokenMeta{Token: tokenA, Symbol: "tUSDC", Decimals: 6, Status: store.MetaOK}); err != nil {
		t.Fatal(err)
	}
	if err := st.CommitTokenMeta(store.TokenMeta{Token: tokenB, Symbol: "bad symbol", Decimals: 8, Status: store.MetaOK}); err == nil {
		t.Fatal("unsanitized symbol accepted")
	}
	if n, err := st.CommitRounds(store.RoundBatch{Feed: feed, Decimals: 8, Rounds: []store.RoundEntry{
		{RoundID: "2", Answer: "100000000", UpdatedAt: 1000}, {RoundID: "1", Answer: "99000000", UpdatedAt: 900}}}); err != nil || n != 2 {
		t.Fatalf("rounds %d %v", n, err)
	}
	if n, err := st.CommitRounds(store.RoundBatch{Feed: feed, Decimals: 8, Rounds: []store.RoundEntry{
		{RoundID: "2", Answer: "100000000", UpdatedAt: 1000}}}); err != nil || n != 0 {
		t.Fatalf("a cached round was stored again: %d %v", n, err)
	}
	if _, err := st.CommitRounds(store.RoundBatch{Feed: feed, Decimals: 18, Rounds: []store.RoundEntry{
		{RoundID: "3", Answer: "1", UpdatedAt: 1100}}}); err == nil {
		t.Fatal("changed feed decimals accepted")
	}
	st.SetPricing([]store.PricedToken{{Token: tokenA, Feed: feed, MaxStaleness: 90000}})

	snapshot := func(st *store.Store) string {
		in, _ := st.MoneyInput(v, store.MoneyParams{Balances: map[common.Address]*big.Int{tokenA: big.NewInt(480), tokenB: big.NewInt(7)}, Now: 1100})
		flows, _, err := st.Cashflows(v)
		if err != nil {
			t.Fatal(err)
		}
		_, oldest, newest, _ := st.FeedSpan(feed)
		b, _ := json.Marshal([]any{in, flows, oldest, newest, st.Coverage(tokenA), st.Coverage(tokenB), st.Coverage(common.Address{})})
		return string(b)
	}
	before := snapshot(st)
	in, _ := st.MoneyInput(v, store.MoneyParams{Balances: map[common.Address]*big.Int{tokenA: big.NewInt(480), tokenB: big.NewInt(7)}, Now: 1100})
	// The spam token and tokenB (named by no TokenSet or grant of this vault, and not priced) are not its facts.
	if len(in.Transfers) != 2 || len(in.Events) != 1 || len(in.Tokens) != 2 || len(in.Rounds) != 2 {
		t.Fatalf("input %+v", in)
	}
	// tokenB has no metadata, so it is not priced and the money is marked partial for it.
	if !slices.Equal(in.ExtraPartialReasons, []string{store.ReasonTokenMetaMissing}) {
		t.Fatalf("reasons %v", in.ExtraPartialReasons)
	}
	m, err := money.Summarize(in)
	if err != nil {
		t.Fatal(err)
	}
	if m.WorthTodayUsdE6 != "480" || m.NetDepositedUsdE6 != "480" || m.ByToken[1].Symbol != "TOKEN" {
		t.Fatalf("money %+v", m)
	}
	st.Close()
	st, err = store.Open(dir, meta(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	st.SetPricing([]store.PricedToken{{Token: tokenA, Feed: feed, MaxStaleness: 90000}})
	if after := snapshot(st); after != before {
		t.Fatalf("replay differs\n%s\n%s", before, after)
	}
}

func topicOf(a common.Address) common.Hash { return common.BytesToHash(a.Bytes()) }
