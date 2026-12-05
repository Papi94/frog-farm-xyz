package follow_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/money"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// fixtureDoc is testdata/hedera-296-vault-c27e.json: the chain facts of one live Hedera testnet vault, recorded
// read-only, so the replay test needs no RPC.
type fixtureDoc struct {
	Source     string         `json:"source"`
	ChainID    uint64         `json:"chainId"`
	Factory    common.Address `json:"factory"`
	StartBlock uint64         `json:"startBlock"`
	Vault      common.Address `json:"vault"`
	Head       uint64         `json:"head"`
	Blocks     map[string]struct {
		Hash common.Hash `json:"hash"`
		Time uint64      `json:"time"`
	} `json:"blocks"`
	Logs []types.Log `json:"logs"`
	Txs  []struct {
		Hash      common.Hash    `json:"hash"`
		From      common.Address `json:"from"`
		To        common.Address `json:"to"`
		Input     hexutil.Bytes  `json:"input"`
		Status    uint64         `json:"status"`
		Block     uint64         `json:"block"`
		BlockHash common.Hash    `json:"blockHash"`
	} `json:"txs"`
	Tokens []struct {
		Address       common.Address `json:"address"`
		Symbol        string         `json:"symbol"`
		Decimals      uint8          `json:"decimals"`
		BalanceAtHead string         `json:"balanceAtHead"`
		Feed          common.Address `json:"feed"`
	} `json:"tokens"`
	Feeds map[string]struct {
		Decimals      uint8  `json:"decimals"`
		LatestRoundID string `json:"latestRoundId"`
		Rounds        []struct {
			RoundID   string `json:"roundId"`
			Answer    string `json:"answer"`
			UpdatedAt string `json:"updatedAt"`
		} `json:"rounds"`
	} `json:"feeds"`
}

func loadFixture(t *testing.T) *fixtureDoc {
	t.Helper()
	b, err := os.ReadFile("testdata/hedera-296-vault-c27e.json")
	if err != nil {
		t.Fatal(err)
	}
	var d fixtureDoc
	if err := json.Unmarshal(b, &d); err != nil {
		t.Fatal(err)
	}
	return &d
}

// chainFake serves a recorded chain. Blocks without a recorded log get a synthetic hash and an interpolated time.
// Like Hashio, it refuses a multi-address eth_getLogs over more than 1000 blocks, and with rejectOR it refuses
// OR-lists in topics.
type chainFake struct {
	mu       sync.Mutex
	d        *fixtureDoc
	head     uint64
	logs     []types.Log
	known    []uint64
	rejectOR bool
	getLogs  int
	// moneyFrom is the lowest fromBlock of any Transfer or Withdrawn query; 0 before the first.
	moneyFrom uint64
	calls     map[string]int
	feeds     map[common.Address]map[string][3]*big.Int // roundId -> answer, updatedAt, id
	latest    map[common.Address]*big.Int
	// failRoundAt makes the getRoundData call with this number fail once with a transport error.
	failRoundAt int
	// failMeta makes symbol and decimals reads of these tokens fail with a transport error.
	failMeta map[common.Address]bool
}

func newChainFake(d *fixtureDoc) *chainFake {
	c := &chainFake{d: d, head: d.Head, logs: d.Logs, calls: map[string]int{}, feeds: map[common.Address]map[string][3]*big.Int{},
		latest: map[common.Address]*big.Int{}}
	for k := range d.Blocks {
		n, _ := strconv.ParseUint(k, 10, 64)
		c.known = append(c.known, n)
	}
	slices.Sort(c.known)
	for f, fd := range d.Feeds {
		feed := common.HexToAddress(f)
		c.feeds[feed] = map[string][3]*big.Int{}
		for _, r := range fd.Rounds {
			id, _ := new(big.Int).SetString(r.RoundID, 10)
			a, _ := new(big.Int).SetString(r.Answer, 10)
			u, _ := new(big.Int).SetString(r.UpdatedAt, 10)
			c.feeds[feed][r.RoundID] = [3]*big.Int{a, u, id}
		}
		c.latest[feed], _ = new(big.Int).SetString(fd.LatestRoundID, 10)
	}
	return c
}

func (c *chainFake) BlockNumber(context.Context) (uint64, error) { return c.head, nil }

func (c *chainFake) BlockByNumber(_ context.Context, n uint64) (follow.Block, error) {
	if n > c.head {
		return follow.Block{}, ethereum.NotFound
	}
	if b, ok := c.d.Blocks[strconv.FormatUint(n, 10)]; ok {
		return follow.Block{Number: n, Hash: b.Hash, Time: b.Time}, nil
	}
	i := sort.Search(len(c.known), func(i int) bool { return c.known[i] > n })
	lo, hi := c.known[max(0, i-1)], c.known[min(len(c.known)-1, i)]
	tl, th := c.d.Blocks[strconv.FormatUint(lo, 10)].Time, c.d.Blocks[strconv.FormatUint(hi, 10)].Time
	tm := tl
	if hi > lo && n > lo {
		tm = tl + (th-tl)*(n-lo)/(hi-lo)
	}
	return follow.Block{Number: n, Hash: crypto.Keccak256Hash([]byte("fixture"), new(big.Int).SetUint64(n).Bytes()), Time: tm}, nil
}

func (c *chainFake) FilterLogs(_ context.Context, q ethereum.FilterQuery) ([]types.Log, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.getLogs++
	from, to := q.FromBlock.Uint64(), q.ToBlock.Uint64()
	if len(q.Topics) > 0 && len(q.Topics[0]) == 1 && (q.Topics[0][0] == store.TransferTopic || q.Topics[0][0] == store.WithdrawnTopic) &&
		(c.moneyFrom == 0 || from < c.moneyFrom) {
		c.moneyFrom = from
	}
	if len(q.Addresses) > 1 && to-from+1 > 1000 {
		return nil, errors.New("Exceeded maximum block range: 1000")
	}
	for i, pos := range q.Topics {
		if c.rejectOR && i > 0 && len(pos) > 1 {
			return nil, errors.New("topics: OR-lists are not supported")
		}
	}
	var out []types.Log
	for _, l := range c.logs {
		if l.BlockNumber < from || l.BlockNumber > to || (len(q.Addresses) > 0 && !slices.Contains(q.Addresses, l.Address)) {
			continue
		}
		match := true
		for i, pos := range q.Topics {
			if len(pos) == 0 {
				continue
			}
			if i >= len(l.Topics) || !slices.Contains(pos, l.Topics[i]) {
				match = false
				break
			}
		}
		if match {
			out = append(out, l)
		}
	}
	return out, nil
}

func (c *chainFake) Transaction(_ context.Context, h common.Hash) (settings.Tx, error) {
	for _, tx := range c.d.Txs {
		if tx.Hash == h {
			to := tx.To
			return settings.Tx{Hash: h, From: tx.From, To: &to, Input: tx.Input, Status: tx.Status, Block: tx.Block,
				BlockHash: tx.BlockHash}, nil
		}
	}
	for _, l := range c.logs {
		if l.TxHash == h {
			return settings.Tx{Hash: h, Status: 1, Block: l.BlockNumber, BlockHash: l.BlockHash}, nil
		}
	}
	return settings.Tx{}, ethereum.NotFound
}

type revertError struct{}

func (revertError) Error() string          { return "execution reverted" }
func (revertError) ErrorData() interface{} { return "0x" }

var abiString, _ = abi.NewType("string", "", nil)

func word(v *big.Int) []byte {
	if v.Sign() < 0 {
		v = new(big.Int).Add(v, new(big.Int).Lsh(big.NewInt(1), 256))
	}
	return common.LeftPadBytes(v.Bytes(), 32)
}

func (c *chainFake) CallContract(_ context.Context, msg ethereum.CallMsg, block *big.Int) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	sel := hexutil.Encode(msg.Data[:4])
	c.calls[sel]++
	if sel == "0x9a6fc8f5" && c.calls[sel] == c.failRoundAt {
		return nil, errors.New("connection reset by peer")
	}
	if c.failMeta[*msg.To] && (sel == "0x313ce567" || sel == "0x95d89b41") {
		return nil, errors.New("connection reset by peer")
	}
	for _, t := range c.d.Tokens {
		if *msg.To != t.Address {
			continue
		}
		switch sel {
		case "0x70a08231":
			if block == nil || block.Uint64() != c.d.Head || common.BytesToAddress(msg.Data[4:]) != c.d.Vault {
				return nil, errors.New("fixture has balanceOf of the vault at head only")
			}
			b, _ := new(big.Int).SetString(t.BalanceAtHead, 10)
			return word(b), nil
		case "0x313ce567":
			return word(big.NewInt(int64(t.Decimals))), nil
		case "0x95d89b41":
			return abi.Arguments{{Type: abiString}}.Pack(t.Symbol)
		}
	}
	rounds, ok := c.feeds[*msg.To]
	if !ok {
		return nil, revertError{}
	}
	pack := func(r [3]*big.Int) []byte {
		out := append(word(r[2]), word(r[0])...)
		out = append(out, word(r[1])...)
		out = append(out, word(r[1])...)
		return append(out, word(r[2])...)
	}
	switch sel {
	case "0x313ce567":
		return word(big.NewInt(int64(c.d.Feeds[strings.ToLower(msg.To.Hex())].Decimals))), nil
	case "0xfeaf968c":
		return pack(rounds[c.latest[*msg.To].String()]), nil
	case "0x9a6fc8f5":
		id := new(big.Int).SetBytes(msg.Data[4:])
		r, ok := rounds[id.String()]
		if !ok {
			return nil, revertError{}
		}
		return pack(r), nil
	}
	return nil, revertError{}
}

func (c *chainFake) count(sel string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.calls[sel]
}

// moneyConfig follows the five Hedera demo tokens, as config/indexer.hedera-testnet.json does.
func moneyConfig(d *fixtureDoc, c follow.Caller) follow.Config {
	var tokens []common.Address
	for _, t := range d.Tokens {
		tokens = append(tokens, t.Address)
	}
	return follow.Config{
		Factory: d.Factory, StartBlock: d.StartBlock, Confirmations: 0, MaxBlockRange: 1000, AddressesPerQuery: 50,
		PollInterval: time.Millisecond, PersistEvery: time.Hour, Accounts: &mirrorFake{},
		Money: &follow.MoneyConfig{Tokens: tokens, Calls: c},
	}
}

func openFixtureStore(t *testing.T, d *fixtureDoc, dir string) *store.Store {
	t.Helper()
	st, err := store.Open(dir, store.Meta{ChainID: d.ChainID, Factory: d.Factory, StartBlock: d.StartBlock}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var priced []store.PricedToken
	for _, tk := range d.Tokens {
		priced = append(priced, store.PricedToken{Token: tk.Address, Feed: tk.Feed, MaxStaleness: 90000})
	}
	st.SetPricing(priced)
	return st
}

func drainAll(t *testing.T, f *follow.Follower) {
	t.Helper()
	for i := 0; i < 1000; i++ {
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

func feedsOf(d *fixtureDoc) []follow.FeedTokens {
	var out []follow.FeedTokens
	for _, tk := range d.Tokens {
		out = append(out, follow.FeedTokens{Feed: tk.Feed, Tokens: []common.Address{tk.Address}})
	}
	return out
}

// moneySnapshot is everything a money read depends on, as JSON, for comparing two stores.
func moneySnapshot(t *testing.T, d *fixtureDoc, st *store.Store) string {
	t.Helper()
	in, ok := st.MoneyInput(d.Vault, store.MoneyParams{Now: 1})
	if !ok {
		t.Fatal("vault not indexed")
	}
	flows, _, err := st.Cashflows(d.Vault)
	if err != nil {
		t.Fatal(err)
	}
	// Coverage is compared relative to the cursor: a restart resumes from the last persisted batch, and the
	// follower re-reads the empty blocks after it.
	cur, _ := st.Cursor()
	var cov []string
	for _, tk := range d.Tokens {
		cov = append(cov, fmt.Sprint(int64(st.Coverage(tk.Address))-int64(cur.Block)))
		m, _ := st.TokenMeta(tk.Address)
		cov = append(cov, fmt.Sprint(m))
	}
	cov = append(cov, fmt.Sprint(int64(st.Coverage(common.Address{}))-int64(cur.Block)))
	b, err := json.Marshal([]any{in, flows, cov})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// TestReplayLiveVaultMatchesBalanceOf follows the recorded history of Hedera testnet vault 0xc27e…1272 (a mint of
// 1000 tUSDC into the vault, a 50 tUSDC → tWBTC swap, and a 20 tUSDC owner withdrawal) and checks that the replayed
// money facts equal balanceOf at head for every token, that the swap output is not a deposit, that a restart replays
// to an identical state, and that the summary prices it from the walked rounds.
func TestReplayLiveVaultMatchesBalanceOf(t *testing.T) {
	d := loadFixture(t)
	chain := newChainFake(d)
	dir := t.TempDir()
	st := openFixtureStore(t, d, dir)
	f, err := follow.New(chain, st, moneyConfig(d, chain), nil)
	if err != nil {
		t.Fatal(err)
	}
	drainAll(t, f)
	if cur, _ := st.Cursor(); cur.Block != d.Head {
		t.Fatalf("cursor %d, head %d", cur.Block, d.Head)
	}

	facts, _ := st.MoneyFacts(d.Vault)
	flows, _, err := st.Cashflows(d.Vault)
	if err != nil {
		t.Fatal(err)
	}
	// Per token, the transfers replay to balanceOf, and so do cashflows plus swaps.
	for _, tk := range d.Tokens {
		want, _ := new(big.Int).SetString(tk.BalanceAtHead, 10)
		byTransfers := new(big.Int)
		for _, tr := range facts.Transfers {
			if tr.Token != tk.Address {
				continue
			}
			a, _ := new(big.Int).SetString(tr.AmountRaw, 10)
			if tr.To == d.Vault {
				byTransfers.Add(byTransfers, a)
			} else {
				byTransfers.Sub(byTransfers, a)
			}
		}
		byFlows := new(big.Int)
		for _, c := range flows {
			if c.TokenAddress() == tk.Address {
				if c.Kind == money.KindDeposit {
					byFlows.Add(byFlows, c.Amount())
				} else {
					byFlows.Sub(byFlows, c.Amount())
				}
			}
		}
		for _, e := range facts.Events {
			if e.Kind != money.EventExecuted {
				continue
			}
			if *e.TokenOut == tk.Address {
				a, _ := new(big.Int).SetString(e.AmountOut, 10)
				byFlows.Add(byFlows, a)
			}
			if *e.TokenIn == tk.Address {
				a, _ := new(big.Int).SetString(e.AmountIn, 10)
				byFlows.Sub(byFlows, a)
			}
		}
		if byTransfers.Cmp(want) != 0 || byFlows.Cmp(want) != 0 {
			t.Errorf("%s: transfers replay %s, cashflows+swaps replay %s, balanceOf %s", tk.Symbol, byTransfers, byFlows, want)
		}
		if m, ok := st.TokenMeta(tk.Address); !ok || m.Symbol != tk.Symbol || m.Decimals != tk.Decimals || m.Status != store.MetaOK {
			t.Errorf("%s: metadata %+v", tk.Symbol, m)
		}
	}
	got, _ := json.Marshal(flows)
	// The tUSDC mint of 1000 into the vault, then the owner's withdrawal of 20; the swap gives no cashflow.
	tusdc := money.Hex(d.Tokens[0].Address)
	want := fmt.Sprintf(`[{"id":"tx:0x9fc7435d","kind":"deposit","source":"erc20-transfer","token":%q,"amountRaw":"1000000000",`+
		`"counterparty":"0x0000000000000000000000000000000000000000","block":43891191},`+
		`{"id":"tx:0xcb147405","kind":"withdraw","source":"vault-withdraw","token":%q,"amountRaw":"20000000",`+
		`"counterparty":%q,"block":43905419}]`, tusdc, tusdc, money.Hex(d.Txs[0].From))
	type shortFlow struct {
		ID           string `json:"id"`
		Kind         string `json:"kind"`
		Source       string `json:"source"`
		Token        string `json:"token"`
		AmountRaw    string `json:"amountRaw"`
		Counterparty string `json:"counterparty"`
		Block        uint64 `json:"block"`
	}
	var short []shortFlow
	for _, c := range flows {
		short = append(short, shortFlow{c.ID[:13], c.Kind, c.Source, c.Token, c.AmountRaw, c.Counterparty, c.Block})
	}
	sb, _ := json.Marshal(short)
	if string(sb) != want {
		t.Fatalf("cashflows\n got %s\nwant %s\n(full %s)", sb, want, got)
	}
	for _, c := range flows {
		if strings.HasPrefix(c.TxHash, "0x7abfa48a") {
			t.Fatalf("the swap transaction produced a cashflow: %+v", c)
		}
	}

	// The round walker reads only the two feeds whose tokens moved, and only back to the first transfer.
	var logBuf bytes.Buffer
	w := follow.NewRoundWalker(chain, st, follow.RoundConfig{Feeds: feedsOf(d), ProgressEvery: 20},
		slog.New(slog.NewTextHandler(&logBuf, nil)))
	if err := w.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	hist, total := w.Calls()
	if hist == 0 || hist > follow.DefaultRoundMaxCalls || total > hist+2*2 {
		t.Fatalf("round calls: history %d, total %d", hist, total)
	}
	if !strings.Contains(logBuf.String(), "walking Chainlink rounds") || !strings.Contains(logBuf.String(), "Chainlink round walk") {
		t.Fatalf("no progress logs:\n%s", logBuf.String())
	}
	for _, tk := range d.Tokens {
		_, oldest, _, ok := st.FeedSpan(tk.Feed)
		first, moved := st.EarliestTransfer([]common.Address{tk.Address})
		if ok != moved {
			t.Fatalf("%s: feed walked %v, token moved %v", tk.Symbol, ok, moved)
		}
		if moved && oldest.UpdatedAt > first {
			t.Fatalf("%s: oldest round %d is after the first transfer %d", tk.Symbol, oldest.UpdatedAt, first)
		}
	}

	// The summary at head: balanceOf through follow.Balances, no partial pricing, worth = Σ balance × price.
	headTime := d.Blocks[strconv.FormatUint(d.Head, 10)].Time
	var tokens []common.Address
	for _, tk := range d.Tokens {
		tokens = append(tokens, tk.Address)
	}
	bal, err := follow.NewBalances(chain).Read(context.Background(), d.Vault, tokens, d.Head)
	if err != nil {
		t.Fatal(err)
	}
	in, _ := st.MoneyInput(d.Vault, store.MoneyParams{Balances: bal, Native: money.Native{Symbol: "HBAR", BalanceRaw: "0"}, Now: headTime})
	m, err := money.Summarize(in)
	if err != nil {
		t.Fatal(err)
	}
	if m.Pricing.Partial {
		t.Fatalf("partial pricing %v", m.Pricing.PartialReasons)
	}
	worth := new(big.Int)
	for _, tk := range d.Tokens {
		rs := st.Rounds(tk.Feed)
		if bal[tk.Address].Sign() == 0 {
			continue
		}
		var last money.Round
		for _, r := range rs {
			if uint64(r.UpdatedAt) <= headTime {
				last = r
			}
		}
		p, _ := new(big.Int).SetString(last.Answer, 10)
		worth.Add(worth, money.USDE6(bal[tk.Address], p, tk.Decimals))
	}
	if m.WorthTodayUsdE6 != worth.String() || m.TotalDepositedUsdE6 == "0" || m.TotalWithdrawnUsdE6 == "0" {
		t.Fatalf("money %+v, want worth %s", m, worth)
	}

	// A restart replays the log to an identical state and needs no history calls.
	before := moneySnapshot(t, d, st)
	var rounds []string
	for _, tk := range d.Tokens {
		b, _ := json.Marshal(st.Rounds(tk.Feed))
		rounds = append(rounds, string(b))
	}
	st.Close()
	st = openFixtureStore(t, d, dir)
	defer st.Close()
	if after := moneySnapshot(t, d, st); after != before {
		t.Fatalf("replay differs\nbefore %s\nafter  %s", before, after)
	}
	for i, tk := range d.Tokens {
		if b, _ := json.Marshal(st.Rounds(tk.Feed)); string(b) != rounds[i] {
			t.Fatalf("%s: rounds differ after replay", tk.Symbol)
		}
	}
	getRound := chain.count("0x9a6fc8f5")
	w2 := follow.NewRoundWalker(chain, st, follow.RoundConfig{Feeds: feedsOf(d)}, nil)
	if err := w2.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	if n := chain.count("0x9a6fc8f5") - getRound; n != 0 {
		t.Fatalf("a restarted walker made %d getRoundData calls with a full cache", n)
	}
	f2, err := follow.New(chain, st, moneyConfig(d, chain), nil)
	if err != nil {
		t.Fatal(err)
	}
	drainAll(t, f2)
	if after := moneySnapshot(t, d, st); after != before {
		t.Fatal("a follower step after the restart changed the money state")
	}
}

// TestBackfillMatchesFreshIndexing indexes the vault first without money (a store from before this code), then
// with it: the backfill reaches the same facts as indexing with money from the start.
func TestBackfillMatchesFreshIndexing(t *testing.T) {
	d := loadFixture(t)
	chain := newChainFake(d)

	fresh := openFixtureStore(t, d, t.TempDir())
	defer fresh.Close()
	f, err := follow.New(chain, fresh, moneyConfig(d, chain), nil)
	if err != nil {
		t.Fatal(err)
	}
	drainAll(t, f)

	dir := t.TempDir()
	old := openFixtureStore(t, d, dir)
	c := moneyConfig(d, chain)
	c.Money = nil
	f, err = follow.New(chain, old, c, nil)
	if err != nil {
		t.Fatal(err)
	}
	drainAll(t, f)
	if facts, _ := old.MoneyFacts(d.Vault); len(facts.Transfers) != 0 {
		t.Fatal("transfers indexed without money")
	}
	old.Close()
	old = openFixtureStore(t, d, dir)
	defer old.Close()
	if in, _ := old.MoneyInput(d.Vault, store.MoneyParams{}); !slices.Contains(in.ExtraPartialReasons, store.ReasonHistoryIncomplete) {
		t.Fatalf("an unbackfilled store is not marked incomplete: %v", in.ExtraPartialReasons)
	}
	f, err = follow.New(chain, old, moneyConfig(d, chain), nil)
	if err != nil {
		t.Fatal(err)
	}
	drainAll(t, f)
	if a, b := moneySnapshot(t, d, fresh), moneySnapshot(t, d, old); a != b {
		t.Fatalf("backfill differs from fresh indexing\nfresh    %s\nbackfill %s", a, b)
	}
	if in, _ := old.MoneyInput(d.Vault, store.MoneyParams{}); len(in.ExtraPartialReasons) != 0 {
		t.Fatalf("backfilled store still partial: %v", in.ExtraPartialReasons)
	}
}

// TestRoundWalkBudget: the history walk stops at its call budget with a warning and progress logs, and later syncs
// spend nothing more on history.
func TestRoundWalkBudget(t *testing.T) {
	d := loadFixture(t)
	chain := newChainFake(d)
	st := openFixtureStore(t, d, t.TempDir())
	defer st.Close()
	f, err := follow.New(chain, st, moneyConfig(d, chain), nil)
	if err != nil {
		t.Fatal(err)
	}
	drainAll(t, f)
	var logBuf bytes.Buffer
	w := follow.NewRoundWalker(chain, st, follow.RoundConfig{Feeds: feedsOf(d), MaxCalls: 30, ProgressEvery: 10},
		slog.New(slog.NewTextHandler(&logBuf, nil)))
	for i := 0; i < 3; i++ {
		if err := w.Sync(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if hist, _ := w.Calls(); hist != 30 {
		t.Fatalf("history calls %d, want the budget 30", hist)
	}
	logs := logBuf.String()
	if strings.Count(logs, "walking Chainlink rounds") != 3 || !strings.Contains(logs, "budget exhausted") {
		t.Fatalf("logs:\n%s", logs)
	}
}

// TestTransfersFallBackPerVault: when the RPC rejects OR-lists of vault topics, the follower queries one vault at a
// time and indexes the same transfers.
func TestTransfersFallBackPerVault(t *testing.T) {
	d := loadFixture(t)
	// Add a second vault created by the factory, with one deposit, so the vault topics form an OR-list.
	second := common.HexToAddress("0x00000000000000000000000000000000000b0b02")
	var created types.Log
	for _, l := range d.Logs {
		if l.Address == d.Factory {
			created = l
		}
	}
	created.Topics = []common.Hash{created.Topics[0], created.Topics[1], common.BytesToHash(second.Bytes())}
	created.Index = 7
	dep := types.Log{Address: d.Tokens[0].Address, BlockNumber: 43900001, BlockHash: crypto.Keccak256Hash([]byte("fixture"), big.NewInt(43900001).Bytes()),
		TxHash: common.HexToHash("0xabc1"), Index: 0,
		Topics: []common.Hash{store.TransferTopic, common.BytesToHash(d.Vault.Bytes()), common.BytesToHash(second.Bytes())},
		Data:   word(big.NewInt(5))}
	d.Logs = append(d.Logs, created, dep)
	sort.SliceStable(d.Logs, func(i, j int) bool {
		if d.Logs[i].BlockNumber != d.Logs[j].BlockNumber {
			return d.Logs[i].BlockNumber < d.Logs[j].BlockNumber
		}
		return d.Logs[i].Index < d.Logs[j].Index
	})
	run := func(rejectOR bool) (string, int) {
		chain := newChainFake(d)
		chain.rejectOR = rejectOR
		st := openFixtureStore(t, d, t.TempDir())
		defer st.Close()
		f, err := follow.New(chain, st, moneyConfig(d, chain), nil)
		if err != nil {
			t.Fatal(err)
		}
		drainAll(t, f)
		a, _ := st.MoneyFacts(d.Vault)
		b, _ := st.MoneyFacts(second)
		if len(b.Transfers) != 1 {
			t.Fatalf("second vault transfers %+v", b.Transfers)
		}
		out, _ := json.Marshal([]any{a, b})
		return string(out), chain.getLogs
	}
	or, nOR := run(false)
	per, nPer := run(true)
	if or != per {
		t.Fatalf("per-vault fallback indexed different facts\n%s\n%s", or, per)
	}
	if nPer <= nOR {
		t.Fatalf("fallback made %d getLogs, OR-lists %d", nPer, nOR)
	}
}

// TestRoundWalkKeepsRoundsOnRPCError (review finding 1): a transport error in the middle of a history walk stores
// the rounds fetched before it, charges the budget only for stored rounds, and the next sync resumes below them, so
// the walk ends with the same rounds and the same budget as one without the error.
func TestRoundWalkKeepsRoundsOnRPCError(t *testing.T) {
	d := loadFixture(t)
	run := func(failAt int) (string, int, int) {
		chain := newChainFake(d)
		chain.failRoundAt = failAt
		st := openFixtureStore(t, d, t.TempDir())
		defer st.Close()
		f, err := follow.New(chain, st, moneyConfig(d, chain), nil)
		if err != nil {
			t.Fatal(err)
		}
		drainAll(t, f)
		w := follow.NewRoundWalker(chain, st, follow.RoundConfig{Feeds: feedsOf(d)}, nil)
		err = w.Sync(context.Background())
		if failAt > 0 {
			if err == nil {
				t.Fatal("the injected RPC error was not reported")
			}
			hist, _ := w.Calls()
			// The calls before the failure are stored and charged; the failed call is not.
			stored := 0
			for _, tk := range d.Tokens {
				stored += len(st.Rounds(tk.Feed))
			}
			if hist != failAt-1 || stored < failAt {
				t.Fatalf("after the error: history charged %d, rounds stored %d, failed call %d", hist, stored, failAt)
			}
			err = w.Sync(context.Background())
		}
		if err != nil {
			t.Fatal(err)
		}
		var rounds []string
		for _, tk := range d.Tokens {
			b, _ := json.Marshal(st.Rounds(tk.Feed))
			rounds = append(rounds, string(b))
		}
		hist, _ := w.Calls()
		return strings.Join(rounds, "\n"), hist, chain.count("0x9a6fc8f5")
	}
	clean, cleanHist, cleanCalls := run(0)
	t.Logf("clean walk: %d history calls, %d getRoundData calls", cleanHist, cleanCalls)
	// The clean tWBTC walk takes 117 calls. Fail at call 110: after the first commit of 100 rounds, with 10 rounds
	// buffered since.
	if cleanCalls <= 110 {
		t.Fatalf("the clean walk is too short for the test: %d calls", cleanCalls)
	}
	got, hist, calls := run(110)
	if got != clean || hist != cleanHist {
		t.Fatalf("after an RPC error: budget %d (clean %d), rounds equal %v", hist, cleanHist, got == clean)
	}
	if calls != cleanCalls+1 {
		t.Fatalf("getRoundData calls %d, want the clean %d plus the failed one", calls, cleanCalls)
	}
}

// TestTokenMetaRotates (review finding 3): tokens whose metadata reads keep failing do not starve the others.
func TestTokenMetaRotates(t *testing.T) {
	d := loadFixture(t)
	chain := newChainFake(d)
	chain.failMeta = map[common.Address]bool{d.Tokens[0].Address: true, d.Tokens[1].Address: true}
	st := openFixtureStore(t, d, t.TempDir())
	defer st.Close()
	c := moneyConfig(d, chain)
	c.Money.MetaPerStep = 2
	f, err := follow.New(chain, st, c, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		if _, err := f.Step(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	for i, tk := range d.Tokens {
		_, ok := st.TokenMeta(tk.Address)
		if ok != (i >= 2) {
			t.Fatalf("%s: metadata stored %v", tk.Symbol, ok)
		}
	}
}

// TestWithdrawnTokenIsTracked (review finding 4): a token the vault names only in a Withdrawn event is tracked, so the
// transfer that brought it in is backfilled and its history is complete.
func TestWithdrawnTokenIsTracked(t *testing.T) {
	d := loadFixture(t)
	other := common.HexToAddress("0x0000000000000000000000000000000000c0ffee")
	owner := d.Txs[0].From
	at := func(n uint64) common.Hash {
		return crypto.Keccak256Hash([]byte("fixture"), new(big.Int).SetUint64(n).Bytes())
	}
	in := types.Log{Address: other, BlockNumber: 43900001, BlockHash: at(43900001), TxHash: common.HexToHash("0xd1"),
		Topics: []common.Hash{store.TransferTopic, common.BytesToHash(owner.Bytes()), common.BytesToHash(d.Vault.Bytes())},
		Data:   word(big.NewInt(9))}
	wdata, _ := abi.Arguments{{Type: abiUint}}.Pack(big.NewInt(4))
	outT := types.Log{Address: other, BlockNumber: 43920001, BlockHash: at(43920001), TxHash: common.HexToHash("0xd2"),
		Topics: []common.Hash{store.TransferTopic, common.BytesToHash(d.Vault.Bytes()), common.BytesToHash(owner.Bytes())},
		Data:   word(big.NewInt(4))}
	wd := types.Log{Address: d.Vault, BlockNumber: 43920001, BlockHash: at(43920001), TxHash: common.HexToHash("0xd2"), Index: 1,
		Topics: []common.Hash{store.WithdrawnTopic, common.BytesToHash(other.Bytes()), common.BytesToHash(owner.Bytes())},
		Data:   wdata}
	d.Logs = append(d.Logs, in, outT, wd)
	sort.SliceStable(d.Logs, func(i, j int) bool {
		if d.Logs[i].BlockNumber != d.Logs[j].BlockNumber {
			return d.Logs[i].BlockNumber < d.Logs[j].BlockNumber
		}
		return d.Logs[i].Index < d.Logs[j].Index
	})
	chain := newChainFake(d)
	st := openFixtureStore(t, d, t.TempDir())
	defer st.Close()
	f, err := follow.New(chain, st, moneyConfig(d, chain), nil)
	if err != nil {
		t.Fatal(err)
	}
	drainAll(t, f)
	if !slices.Contains(st.TrackedTokens(), other) {
		t.Fatal("the withdrawn token is not tracked")
	}
	cur, _ := st.Cursor()
	if st.Coverage(other) != cur.Block+1 {
		t.Fatalf("coverage %d, cursor %d", st.Coverage(other), cur.Block)
	}
	facts, _ := st.MoneyFacts(d.Vault)
	n := 0
	for _, tr := range facts.Transfers {
		if tr.Token == other {
			n++
		}
	}
	if n != 2 {
		t.Fatalf("transfers of the withdrawn token: %d, want the deposit and the withdrawal", n)
	}
	in2, _ := st.MoneyInput(d.Vault, store.MoneyParams{})
	if slices.Contains(in2.ExtraPartialReasons, store.ReasonHistoryIncomplete) {
		t.Fatalf("history still incomplete: %v", in2.ExtraPartialReasons)
	}
}

var abiUint, _ = abi.NewType("uint256", "", nil)

// indexWithoutMoney indexes the fixture into a new store in dir without money (a store from before a token was
// tracked) and reopens it.
func indexWithoutMoney(t *testing.T, d *fixtureDoc, chain *chainFake, dir string) *store.Store {
	t.Helper()
	st := openFixtureStore(t, d, dir)
	c := moneyConfig(d, chain)
	c.Money = nil
	f, err := follow.New(chain, st, c, nil)
	if err != nil {
		t.Fatal(err)
	}
	drainAll(t, f)
	st.Close()
	return openFixtureStore(t, d, dir)
}

// TestBackfillStartsAtFirstVault: with the start block far below the first vault, the history of tokens tracked late
// is read from the vault's creation block, not from the start block, and reaches the same facts as indexing with money
// from the start.
func TestBackfillStartsAtFirstVault(t *testing.T) {
	d := loadFixture(t)
	d.StartBlock -= 20_000
	chain := newChainFake(d)

	fresh := openFixtureStore(t, d, t.TempDir())
	defer fresh.Close()
	f, err := follow.New(chain, fresh, moneyConfig(d, chain), nil)
	if err != nil {
		t.Fatal(err)
	}
	drainAll(t, f)

	old := indexWithoutMoney(t, d, chain, t.TempDir())
	defer old.Close()
	v, ok := old.Vault(d.Vault)
	if !ok || v.CreatedBlock <= d.StartBlock {
		t.Fatalf("fixture vault created at %d, start %d", v.CreatedBlock, d.StartBlock)
	}
	for _, tk := range d.Tokens {
		if got := old.Coverage(tk.Address); got != v.CreatedBlock {
			t.Fatalf("%s: uncovered from %d, want the vault's creation block %d", tk.Symbol, got, v.CreatedBlock)
		}
	}
	chain.moneyFrom = 0
	f, err = follow.New(chain, old, moneyConfig(d, chain), nil)
	if err != nil {
		t.Fatal(err)
	}
	drainAll(t, f)
	if chain.moneyFrom != v.CreatedBlock {
		t.Fatalf("money history read from block %d, want the vault's creation block %d", chain.moneyFrom, v.CreatedBlock)
	}
	if a, b := moneySnapshot(t, d, fresh), moneySnapshot(t, d, old); a != b {
		t.Fatalf("backfill differs from fresh indexing\nfresh    %s\nbackfill %s", a, b)
	}
}

// TestHeadAdvancesDuringBackfill: while a long backfill is pending, every step also follows the head, so new blocks
// are indexed without waiting for the backfill to finish.
func TestHeadAdvancesDuringBackfill(t *testing.T) {
	d := loadFixture(t)
	chain := newChainFake(d)
	st := indexWithoutMoney(t, d, chain, t.TempDir())
	defer st.Close()
	c := moneyConfig(d, chain)
	c.MaxBlockRange = 100
	f, err := follow.New(chain, st, c, nil)
	if err != nil {
		t.Fatal(err)
	}
	token := d.Tokens[0].Address
	prev, _ := st.Cursor()
	if st.Coverage(token) > prev.Block || prev.Block >= d.Head {
		t.Fatalf("setup: coverage %d, cursor %d, head %d", st.Coverage(token), prev.Block, d.Head)
	}
	for i := 1; i <= 5; i++ {
		before := st.Coverage(token)
		more, err := f.Step(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		cur, _ := st.Cursor()
		if cur.Block <= prev.Block {
			t.Fatalf("step %d: the cursor stayed at %d during the backfill", i, cur.Block)
		}
		if after := st.Coverage(token); after <= before || after > prev.Block {
			t.Fatalf("step %d: backfill moved from %d to %d below cursor %d", i, before, after, prev.Block)
		}
		if !more {
			t.Fatalf("step %d: the pending work is not reported", i)
		}
		prev = cur
	}
	drainAll(t, f)
	cur, _ := st.Cursor()
	if st.Coverage(token) != cur.Block+1 {
		t.Fatalf("coverage %d after the backfill, cursor %d", st.Coverage(token), cur.Block)
	}
	if in, _ := st.MoneyInput(d.Vault, store.MoneyParams{}); slices.Contains(in.ExtraPartialReasons, store.ReasonHistoryIncomplete) {
		t.Fatalf("history still incomplete: %v", in.ExtraPartialReasons)
	}
}
