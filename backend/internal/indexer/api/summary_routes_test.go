package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/money"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// The money fixture: one Hedera testnet store with three vaults, priced tokens, and Chainlink rounds.
//
//   - vTD: a hosted Trench Digger takeProfit plan (+10%, sell 50%, then stop) that bought twice and sold once;
//   - vOver: a BYO plan that sold tokens the owner deposited before it bought any (an oversell), and also holds a
//     WBTC→WETH grant outside its stable pairs, which fills once;
//   - vStack: two BYO plans, the first never revoked, so the second stacks on it (an overlap); the first plan's
//     grant fills once more after the second hire.
const (
	day = 86400
	t0  = 1_796_000_000
)

func TestSummaryVerificationInputs(t *testing.T) {
	f := newMoneyFixture(t)
	path := "/v1/vaults/" + vTD.Hex() + "/summary"
	get := func(path string) (*httptest.ResponseRecorder, store.Summary) {
		t.Helper()
		rec := httptest.NewRecorder()
		f.read.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("summary status %d: %s", rec.Code, rec.Body)
		}
		validate(t, compileByID(t, "indexer/summary.v1.schema.json"), rec.Body.Bytes())
		var summary store.Summary
		if err := json.Unmarshal(rec.Body.Bytes(), &summary); err != nil {
			t.Fatal(err)
		}
		return rec, summary
	}
	plainResponse, plain := get(path)
	rawResponse, extended := get(path + "?verify=1")
	raw := extended.Verification
	extended.Verification = nil
	if plain.Verification != nil || raw == nil || !reflect.DeepEqual(plain, extended) {
		t.Fatal("the opt-in response should add inputs to the same summary")
	}
	if plainResponse.Header().Get("ETag") == rawResponse.Header().Get("ETag") {
		t.Fatal("different response bodies share an ETag")
	}
	if raw.Input.Vault != vTD || len(raw.Input.Events) == 0 || len(raw.KeptTokens) != 2 {
		t.Fatalf("incomplete verification inputs: %+v", raw)
	}
	if raw.Plan == nil || extended.Plan == nil || raw.Plan.ID != extended.Plan.PlanID ||
		!slices.Equal(raw.Plan.Assets, []string{extended.Plan.Assets[0].Asset.Address}) {
		t.Fatalf("verification plan differs from the served plan: %+v", raw.Plan)
	}
	recomputed, err := money.Summarize(raw.Input)
	if err != nil || !reflect.DeepEqual(recomputed, plain.Money) {
		t.Fatalf("raw inputs did not reproduce the summary: %+v, %v", recomputed, err)
	}
}

func TestVerifiedSummaryCache(t *testing.T) {
	f := newMoneyFixture(t)
	balances := f.cfg.Balances
	var reads atomic.Int64
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})
	f.cfg.Balances = func(ctx context.Context, v common.Address, tokens []common.Address, block uint64) (map[common.Address]*big.Int, *big.Int, error) {
		if reads.Add(1) == 1 {
			started <- struct{}{}
			<-release
		}
		return balances(ctx, v, tokens, block)
	}
	f.read.SetSummaryConfig(f.cfg)
	path := "/v1/vaults/" + vTD.Hex() + "/summary?verify=1"
	const requests = 8
	responses := make(chan *httptest.ResponseRecorder, requests)
	for range requests {
		go func() {
			rec := httptest.NewRecorder()
			f.read.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
			responses <- rec
		}()
	}
	select {
	case <-started:
		close(release)
	case <-time.After(2 * time.Second):
		t.Fatal("no response build started")
	}
	var tag string
	for range requests {
		select {
		case rec := <-responses:
			if tag == "" {
				tag = rec.Header().Get("ETag")
			}
			if rec.Code != http.StatusOK || tag == "" || rec.Header().Get("ETag") != tag {
				t.Fatalf("cache response %d etag %q", rec.Code, rec.Header().Get("ETag"))
			}
		case <-time.After(2 * time.Second):
			t.Fatal("request waiting on cache build did not finish")
		}
	}
	cached := f.get(t, path, "If-None-Match", tag)
	if cached.Code != http.StatusNotModified || reads.Load() != 1 {
		t.Fatalf("expected a cached 304, status %d, balance reads %d", cached.Code, reads.Load())
	}

	// A newly cached price changes the response even while the indexed block stays the same.
	if _, err := f.st.CommitRounds(store.RoundBatch{Feed: feedWBTC, Decimals: 8, Rounds: []store.RoundEntry{
		{RoundID: "18446744073709562405", Answer: "5700000000000", UpdatedAt: t0 - 1},
	}}); err != nil {
		t.Fatal(err)
	}
	repriced := f.get(t, path, "If-None-Match", tag)
	if repriced.Code != http.StatusOK || repriced.Header().Get("ETag") == tag || reads.Load() != 2 {
		t.Fatalf("same-block price update left stale cache, status %d, balance reads %d", repriced.Code, reads.Load())
	}

	// A non-persisted empty chain batch advances the head and invalidates the cached snapshot.
	if err := f.st.CommitChain(store.ChainBatch{From: 111, To: 111, ToHash: it.BlockHash(111)}, false); err != nil {
		t.Fatal(err)
	}
	advanced := f.get(t, path)
	if advanced.Code != http.StatusOK || advanced.Header().Get("ETag") == repriced.Header().Get("ETag") || reads.Load() != 3 {
		t.Fatalf("new block left stale cache, status %d, balance reads %d", advanced.Code, reads.Load())
	}
	f.now = f.now.Add(6 * time.Second)
	if rec := f.get(t, path); rec.Code != http.StatusOK || reads.Load() != 4 {
		t.Fatalf("cache failed to refresh after TTL, status %d, balance reads %d", rec.Code, reads.Load())
	}
}

var (
	tUSDC    = common.HexToAddress("0x600d000000000000000000000000000000000001")
	tWBTC    = common.HexToAddress("0x9a65000000000000000000000000000000000002")
	tWETH    = common.HexToAddress("0x5f6f000000000000000000000000000000000003")
	feedUSDC = common.HexToAddress("0xfeed000000000000000000000000000000000001")
	feedWBTC = common.HexToAddress("0xfeed000000000000000000000000000000000002")
	house    = common.HexToAddress("0x8959000000000000000000000000000000d05b00")
	byoOp    = common.HexToAddress("0xb0b0000000000000000000000000000000000001")
	byoOp2   = common.HexToAddress("0xb0b0000000000000000000000000000000000002")
	adapter  = common.HexToAddress("0x00000000000000000000000000000000000ada97")
	owner    = common.HexToAddress("0x53aa000000000000000000000000000000c092c9")
	vTD      = common.HexToAddress("0xc27ee903d5dba3bb844a3aa15f303231ed9a1272")
	vOver    = common.HexToAddress("0xc27ee903d5dba3bb844a3aa15f303231ed9a0002")
	vStack   = common.HexToAddress("0xc27ee903d5dba3bb844a3aa15f303231ed9a0003")
)

func tx(n int64) common.Hash { return crypto.Keccak256Hash(big.NewInt(n).Bytes()) }

func at(block uint64, time uint64, txn int64, index uint) it.At {
	return it.At{Block: block, Time: time, Tx: tx(txn), Index: index}
}

func grantLog(t *testing.T, v common.Address, id int64, op, in, out common.Address, maxPer, budget *big.Int, a it.At) store.RawLog {
	t.Helper()
	route := vault.RouteHash(append(append([]byte(nil), in.Bytes()...), out.Bytes()...))
	data, err := vault.ABI.Events["GrantCreated"].Inputs.NonIndexed().Pack(in, out, maxPer, budget, uint64(t0+30*day), [][32]byte{route})
	if err != nil {
		t.Fatal(err)
	}
	return rawLog(v, a, []common.Hash{vault.ABI.Events["GrantCreated"].ID, common.BigToHash(big.NewInt(id)),
		common.BytesToHash(op.Bytes()), common.BytesToHash(adapter.Bytes())}, data)
}

func rateLog(t *testing.T, v common.Address, id int64, a it.At) store.RawLog {
	return it.GrantRateLimitSet(t, v, id, 2, 21600, a)
}

func rawLog(addr common.Address, a it.At, topics []common.Hash, data []byte) store.RawLog {
	return store.RawLog{Address: addr, Topics: topics, Data: data, Block: a.Block, BlockHash: it.BlockHash(a.Block),
		BlockTime: a.Time, TxHash: a.Tx, Index: a.Index}
}

func transfer(token, from, to common.Address, amount int64, a it.At) store.RawLog {
	return rawLog(token, a, []common.Hash{store.TransferTopic, common.BytesToHash(from.Bytes()), common.BytesToHash(to.Bytes())},
		common.LeftPadBytes(big.NewInt(amount).Bytes(), 32))
}

// fill is a swap's two transfer legs and its Executed event, in one transaction at log indexes i, i+1, i+2.
func fill(t *testing.T, v common.Address, id int64, op, in, out common.Address, amountIn, amountOut int64, a it.At) []store.RawLog {
	l1 := transfer(in, v, adapter, amountIn, a)
	a.Index++
	l2 := transfer(out, adapter, v, amountOut, a)
	a.Index++
	ex := it.ExecutedFill(t, v, id, op, in, out, big.NewInt(amountIn), big.NewInt(amountOut), a)
	return []store.RawLog{l1, l2, ex}
}

const tdDoc = `{"schemaVersion":"2","farmhand":"trench-digger","rulebook":"trench-digger-2.0.0","chainId":296,` +
	`"stable":"0x600d000000000000000000000000000000000001","assets":["0x9a65000000000000000000000000000000000002"],` +
	`"triggers":[{"kind":"drop24hPct","pct":5}],"buySize":"10","cooldownHours":6,"maxBuysPerDay":4,` +
	`"priceSource":"coinbase","maxSourceGapPct":2,"exit":{"mode":"takeProfit","upPct":10,"sellSharePct":50,"after":"stop"}}`

type moneyFixture struct {
	st   *store.Store
	read *api.Handler
	now  time.Time
	cfg  store.SummaryConfig
}

func newMoneyFixture(t *testing.T) *moneyFixture {
	t.Helper()
	return newMoneyFixtureWithSettings(t, tdDoc)
}

func newMoneyFixtureWithSettings(t *testing.T, doc string) *moneyFixture {
	t.Helper()
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: 296, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	usdc := big.NewInt(1_000_000)
	var logs []store.RawLog
	add := func(ls ...store.RawLog) { logs = append(logs, ls...) }

	// Block 100-102: the vaults, their tokens, and the owner's deposits.
	for i, v := range []common.Address{vTD, vOver, vStack} {
		add(it.VaultCreated(it.Factory, owner, v, at(100, t0-10*day, int64(10+i), uint(i))))
	}
	for i, v := range []common.Address{vTD, vOver, vStack} {
		add(it.TokenSet(t, v, tUSDC, feedUSDC, at(101, t0-10*day, int64(20+i), uint(2*i))),
			it.TokenSet(t, v, tWBTC, feedWBTC, at(101, t0-10*day, int64(20+i), uint(2*i+1))))
	}
	add(transfer(tUSDC, owner, vTD, 1000_000_000, at(102, t0-10*day+100, 30, 0)),
		transfer(tUSDC, owner, vOver, 500_000_000, at(102, t0-10*day+100, 31, 1)),
		transfer(tWBTC, owner, vOver, 500_000, at(102, t0-10*day+100, 31, 2)),
		transfer(tUSDC, owner, vStack, 500_000_000, at(102, t0-10*day+100, 32, 3)))

	// Block 103: the Trench Digger hire (settings suffix, setAdapter, a buy grant and a sell grant), vOver's BYO
	// hire, and vStack's first BYO hire.
	hireTD := at(103, t0-9*day, 40, 0)
	adapterSet, _ := vault.ABI.Events["AdapterSet"].Inputs.NonIndexed().Pack(true)
	add(rawLog(vTD, hireTD, []common.Hash{vault.ABI.Events["AdapterSet"].ID, common.BytesToHash(adapter.Bytes())}, adapterSet))
	add(grantLog(t, vTD, 1, house, tUSDC, tWBTC, new(big.Int).Mul(big.NewInt(100), usdc), new(big.Int).Mul(big.NewInt(500), usdc), at(103, t0-9*day, 40, 1)),
		rateLog(t, vTD, 1, at(103, t0-9*day, 40, 2)),
		grantLog(t, vTD, 2, house, tWBTC, tUSDC, big.NewInt(1_000_000), big.NewInt(2_000_000), at(103, t0-9*day, 40, 3)),
		rateLog(t, vTD, 2, at(103, t0-9*day, 40, 4)))
	add(grantLog(t, vOver, 3, byoOp, tUSDC, tWBTC, new(big.Int).Mul(big.NewInt(100), usdc), new(big.Int).Mul(big.NewInt(500), usdc), at(103, t0-8*day, 41, 5)),
		rateLog(t, vOver, 3, at(103, t0-8*day, 41, 6)),
		grantLog(t, vOver, 4, byoOp, tWBTC, tUSDC, big.NewInt(1_000_000), big.NewInt(1_000_000), at(103, t0-8*day, 41, 7)),
		rateLog(t, vOver, 4, at(103, t0-8*day, 41, 8)),
		grantLog(t, vOver, 7, byoOp, tWBTC, tWETH, big.NewInt(100_000), big.NewInt(100_000), at(103, t0-8*day, 41, 9)),
		rateLog(t, vOver, 7, at(103, t0-8*day, 41, 10)))
	add(grantLog(t, vStack, 5, byoOp, tUSDC, tWBTC, new(big.Int).Mul(big.NewInt(100), usdc), new(big.Int).Mul(big.NewInt(500), usdc), at(103, t0-8*day, 42, 11)),
		rateLog(t, vStack, 5, at(103, t0-8*day, 42, 12)))

	// Fills.
	add(fill(t, vTD, 1, house, tUSDC, tWBTC, 100_000_000, 200_000, at(104, t0-9*day+3600, 50, 0))...)   // $50k
	add(fill(t, vOver, 4, byoOp, tWBTC, tUSDC, 300_000, 150_000_000, at(104, t0-8*day+3600, 51, 3))...) // sells the owner's
	add(fill(t, vStack, 5, byoOp, tUSDC, tWBTC, 55_000_000, 110_000, at(104, t0-7*day, 52, 6))...)
	add(fill(t, vOver, 3, byoOp, tUSDC, tWBTC, 40_000_000, 80_000, at(105, t0-3*day, 53, 0))...)
	add(fill(t, vOver, 7, byoOp, tWBTC, tWETH, 10_000, 1_000_000, at(105, t0-3*day+60, 57, 3))...) // outside the stable pairs
	// vStack's second plan, with grant 5 still live: a stacked plan.
	add(grantLog(t, vStack, 6, byoOp2, tUSDC, tWBTC, new(big.Int).Mul(big.NewInt(100), usdc), new(big.Int).Mul(big.NewInt(500), usdc), at(106, t0-5*day, 54, 0)),
		rateLog(t, vStack, 6, at(106, t0-5*day, 54, 1)))
	add(fill(t, vTD, 1, house, tUSDC, tWBTC, 100_000_000, 250_000, at(107, t0-2*day, 55, 0))...) // $40k
	add(fill(t, vTD, 2, house, tWBTC, tUSDC, 150_000, 90_000_000, at(108, t0-day, 56, 0))...)    // $60k
	// The first vStack plan's grant fills after the second hire: not part of the first plan's result at its end.
	add(fill(t, vStack, 5, byoOp, tUSDC, tWBTC, 10_000_000, 30_000, at(109, t0-day/2, 58, 0))...)

	canonical, err := settings.Canonical([]byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	suffix, err := settings.EncodeSuffix(canonical)
	if err != nil {
		t.Fatal(err)
	}
	to := vTD
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 110, ToHash: it.BlockHash(110), Logs: logs,
		CoversTokens: []common.Address{tUSDC, tWBTC}, CoversWithdrawn: true,
		Txs: []store.TxFact{{Vault: vTD, Hash: tx(40), Block: 103, From: owner, To: &to, Status: 1, Suffix: suffix}}}, true); err != nil {
		t.Fatal(err)
	}
	for _, m := range []store.TokenMeta{{Token: tUSDC, Symbol: "tUSDC", Decimals: 6, Status: store.MetaOK},
		{Token: tWBTC, Symbol: "tWBTC", Decimals: 8, Status: store.MetaOK},
		{Token: tWETH, Symbol: "tWETH", Decimals: 18, Status: store.MetaOK}} {
		if err := st.CommitTokenMeta(m); err != nil {
			t.Fatal(err)
		}
	}
	// USDC has one round; WBTC has a seven-day gap between its first and second rounds, longer than its 25 h
	// staleness, so the history has stale points while the vault holds WBTC.
	if _, err := st.CommitRounds(store.RoundBatch{Feed: feedUSDC, Decimals: 8, Rounds: []store.RoundEntry{
		{RoundID: "18446744073709552229", Answer: "100000000", UpdatedAt: t0 - 11*day}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CommitRounds(store.RoundBatch{Feed: feedWBTC, Decimals: 8, Rounds: []store.RoundEntry{
		{RoundID: "18446744073709562401", Answer: "5000000000000", UpdatedAt: t0 - 9*day - 60},
		{RoundID: "18446744073709562402", Answer: "4000000000000", UpdatedAt: t0 - 2*day - 60},
		{RoundID: "18446744073709562403", Answer: "6000000000000", UpdatedAt: t0 - day - 60},
		{RoundID: "18446744073709562404", Answer: "5500000000000", UpdatedAt: t0 - 3600}}}); err != nil {
		t.Fatal(err)
	}
	st.SetPricing([]store.PricedToken{{Token: tUSDC, Feed: feedUSDC, MaxStaleness: 30 * day},
		{Token: tWBTC, Feed: feedWBTC, MaxStaleness: 90000}})
	st.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{house},
		Stables: []store.Stable{{Address: tUSDC, Decimals: 6}}})

	balances := map[common.Address]map[common.Address]int64{
		vTD:    {tUSDC: 1000_000_000 - 200_000_000 + 90_000_000, tWBTC: 200_000 + 250_000 - 150_000},
		vOver:  {tUSDC: 500_000_000 + 150_000_000 - 40_000_000, tWBTC: 500_000 - 300_000 + 80_000 - 10_000, tWETH: 1_000_000},
		vStack: {tUSDC: 500_000_000 - 55_000_000 - 10_000_000, tWBTC: 110_000 + 30_000},
	}
	f := &moneyFixture{st: st, now: time.Unix(t0+60, 0)}
	f.cfg = store.SummaryConfig{
		Testnet: true, NativeSymbol: "HBAR",
		BlockTime: func(_ context.Context, block uint64) (uint64, error) { return t0, nil },
		Balances: func(_ context.Context, v common.Address, tokens []common.Address, block uint64) (map[common.Address]*big.Int, *big.Int, error) {
			out := map[common.Address]*big.Int{}
			for _, tk := range tokens {
				out[tk] = big.NewInt(balances[v][tk])
			}
			return out, big.NewInt(0), nil
		},
	}
	read, err := api.New(st, nil)
	if err != nil {
		t.Fatal(err)
	}
	read.SetClock(func() time.Time { return f.now })
	read.SetSummaryConfig(f.cfg)
	f.read = read
	return f
}

func (f *moneyFixture) get(t *testing.T, path string, hdr ...string) *httptest.ResponseRecorder {
	t.Helper()
	fx := &fixture{read: f.read}
	return fx.get(t, path, hdr...)
}

func validate(t *testing.T, schema *jsonschema.Schema, body []byte) {
	t.Helper()
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if err := schema.Validate(inst); err != nil {
		t.Fatalf("does not validate: %v\n%s", err, body)
	}
}

// summaryOf fetches and validates a vault's summary.
func (f *moneyFixture) summaryOf(t *testing.T, v common.Address) (store.Summary, []byte) {
	t.Helper()
	rec := f.get(t, "/v1/vaults/"+v.Hex()+"/summary")
	if rec.Code != http.StatusOK {
		t.Fatalf("summary %s: HTTP %d %s", v.Hex(), rec.Code, rec.Body)
	}
	validate(t, compileByID(t, "indexer/summary.v1.schema.json"), rec.Body.Bytes())
	var s store.Summary
	if err := json.Unmarshal(rec.Body.Bytes(), &s); err != nil {
		t.Fatal(err)
	}
	return s, rec.Body.Bytes()
}

// planBook recomputes a plan asset's book independently: the /fills ledger of the asset's grants, then
// costbasis.Compute and costbasis.Evaluate.
func planBook(t *testing.T, f *moneyFixture, v common.Address, grants string, assetE8, stableE8, upPct int64) (costbasis.Ledger, costbasis.Position, costbasis.Progress) {
	t.Helper()
	var l costbasis.Ledger
	(&fixture{read: f.read}).getJSON(t, "/v1/vaults/"+v.Hex()+"/fills?grants="+grants+"&limit=200", &l)
	var fills []costbasis.Fill
	for _, x := range l.Fills {
		in, _ := new(big.Int).SetString(x.AmountIn, 10)
		out, _ := new(big.Int).SetString(x.AmountOut, 10)
		side := costbasis.Buy
		if x.TokenIn == tWBTC {
			side = costbasis.Sell
		}
		fills = append(fills, costbasis.Fill{Side: side, Paid: in, Got: out})
	}
	pos, err := costbasis.Compute(fills)
	if err != nil {
		t.Fatal(err)
	}
	prog, err := costbasis.Evaluate(pos, costbasis.Prices{AssetE8: assetE8, StableE8: stableE8, AssetDecimals: 8, StableDecimals: 6}, upPct)
	if err != nil {
		t.Fatal(err)
	}
	return l, pos, prog
}

func i64s(v int64) string { return big.NewInt(v).String() }

func deref(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}

// TestSummaryBookEqualsCostbasis: the hosted Trench Digger plan's book is costbasis over the same fills /fills
// serves, and the take-profit line follows costbasis.ExitOf.
func TestSummaryBookEqualsCostbasis(t *testing.T) {
	f := newMoneyFixture(t)
	s, _ := f.summaryOf(t, vTD)
	if s.ChainID != 296 || !s.Testnet || s.ChainNote != nil || s.AsOf.Block != 110 || s.AsOf.Time != i64s(t0) {
		t.Fatalf("head %+v", s)
	}
	p := s.Plan
	if p == nil || p.Kind != store.PlanHosted || deref(p.Farmhand) != "trench-digger" || p.Settings == nil ||
		deref(p.SettingsStatus) != store.SettingsVerified || p.SettingsInvalidCode != nil ||
		p.Settings.Schema != "trench-digger.v2" || p.Settings.Exit == nil || p.Settings.Exit.Mode != "takeProfit" ||
		*p.Settings.Exit.UpPct != 10 || *p.Settings.Exit.SellSharePct != 50 || p.Settings.Exit.After != "stop" {
		t.Fatalf("plan %+v settings %+v", p, p.Settings)
	}
	if p.State != store.StateStarting || p.Liveness.Status != store.LivenessFirstCheckPending || len(p.Grants) != 2 ||
		p.Grants[0].Role != "buy" || p.Grants[1].Role != "sell" || len(p.Assets) != 1 {
		t.Fatalf("plan %+v", p)
	}
	// The sell grant filled once a day ago, inside no open window; the buy grant's last fill was two days ago.
	if w := p.Grants[1].Window; w.Max != 2 || w.Seconds != 21600 || w.UsedNow != 0 || w.ResetsAt != nil {
		t.Errorf("window %+v", w)
	}
	a := p.Assets[0]
	if a.Price == nil || a.Price.AssetE8 != "5500000000000" || a.Price.StableE8 != "100000000" ||
		a.Price.RoundID != "18446744073709562404" || a.Price.UpdatedAt != i64s(t0-3600) {
		t.Fatalf("price %+v", a.Price)
	}
	l, pos, prog := planBook(t, f, vTD, "1,2", 5_500_000_000_000, 100_000_000, 10)
	b := a.Book
	if b == nil || b.Fills != l.Count || b.Fingerprint != strings.ToLower(l.Fingerprint.Hex()) || b.Units != pos.Units.String() ||
		b.Cost != pos.Cost.String() || b.Bought != pos.Bought.String() || b.Sold != pos.Sold.String() ||
		b.Realized != pos.Realized.String() || deref(b.AvgCostE8) != i64s(prog.AvgCostE8) ||
		deref(b.BasisE8) != i64s(prog.BasisE8) || deref(b.ValueE8) != i64s(prog.ValueE8) || deref(b.UpBps) != i64s(prog.UpBps) ||
		b.Oversell || b.VaultHoldsRaw != "300000" {
		t.Fatalf("book %+v\nwant %+v %+v", b, pos, prog)
	}
	// By hand: buys 100 USDC → 200000 and 100 USDC → 250000, then a sale of 150000 removes 200e6×150000/450000 cost.
	if b.Units != "300000" || b.Cost != "133333334" || b.Realized != "23333334" || deref(b.ValueE8) != "16500000000" {
		t.Fatalf("book by hand %+v", b)
	}
	// result = (90 − 200) USDC + 300000 sat × $55,000 = −110 + 165 = $55.
	if b.ResultSinceHireUsdE6 != "55000000" {
		t.Fatalf("result %s", b.ResultSinceHireUsdE6)
	}
	// The open sale's target is 50% of the 450000 held before it; 150000 is sold, so 75000 remains.
	if tp := a.TakeProfit; tp == nil || tp.UpPct != 10 || tp.TargetBps != "1000" || tp.Reached != prog.Reached || !tp.Reached ||
		tp.SellAmountRaw != "75000" || tp.Finished {
		t.Fatalf("takeProfit %+v", a.TakeProfit)
	}
	if len(s.PreviousPlans) != 0 || s.Overlap != nil {
		t.Fatalf("previous %v overlap %v", s.PreviousPlans, s.Overlap)
	}
	// Money is B4's money.Summarize over the same facts: 890 USDC + 300000 sat at $55,000.
	if s.Money.WorthTodayUsdE6 != "1055000000" || s.Money.TotalDepositedUsdE6 != "1000000000" || s.Money.Pricing.Partial ||
		s.Money.NativeExcluded.Symbol != "HBAR" {
		t.Fatalf("money %+v", s.Money)
	}
}

// TestSummaryOversell: a BYO plan that sold the owner's tokens before buying has an oversold book. Its avg-cost
// fields are null and its result since hire is still Σ received − Σ paid + (bought − sold) × price.
func TestSummaryOversell(t *testing.T) {
	f := newMoneyFixture(t)
	s, _ := f.summaryOf(t, vOver)
	p := s.Plan
	if p == nil || p.Kind != store.PlanBYO || p.Farmhand != nil || p.Settings != nil || p.SettingsStatus != nil ||
		p.SettingsInvalidCode != nil || len(p.Assets) != 1 || len(p.Grants) != 3 || p.Assets[0].Asset.Symbol != "tWBTC" {
		t.Fatalf("plan %+v", p)
	}
	// Grant 7 (WBTC→WETH) is listed but books nothing: no WETH asset, and the WBTC book's count and fingerprint
	// cover only the two stable fills, as /fills over the book grants 3 and 4 does.
	var l costbasis.Ledger
	(&fixture{read: f.read}).getJSON(t, "/v1/vaults/"+vOver.Hex()+"/fills?grants=3,4", &l)
	if p.Assets[0].Book.Fingerprint != strings.ToLower(l.Fingerprint.Hex()) || p.Assets[0].Book.Fills != l.Count {
		t.Fatalf("book fingerprint %s, /fills %s", p.Assets[0].Book.Fingerprint, l.Fingerprint.Hex())
	}
	b := p.Assets[0].Book
	// (150 − 40) USDC + (80000 − 300000) sat × $55,000 = 110 − 121 = −$11.
	if b == nil || !b.Oversell || b.ResultSinceHireUsdE6 != "-11000000" || b.AvgCostE8 != nil || b.BasisE8 != nil ||
		b.UpBps != nil || b.Bought != "80000" || b.Sold != "300000" || b.Units != "80000" || b.Cost != "40000000" ||
		b.Realized != "150000000" || deref(b.ValueE8) != "4400000000" || b.VaultHoldsRaw != "270000" || b.Fills != 2 ||
		b.Fingerprint != strings.ToLower(costbasis.Fingerprint([]common.Hash{tx(51), tx(53)}).Hex()) {
		t.Fatalf("book %+v", b)
	}
	r, err := money.PlanResult(money.ResultInput{Fills: []money.Fill{{Side: "sell", Paid: "300000", Got: "150000000"},
		{Side: "buy", Paid: "40000000", Got: "80000"}}, AssetDecimals: 8, StableDecimals: 6, AssetE8: "5500000000000", StableE8: "100000000"})
	if err != nil || r.ResultSinceHireUsdE6 != b.ResultSinceHireUsdE6 || !r.Oversell {
		t.Fatalf("money.PlanResult %+v %v", r, err)
	}
	if p.Assets[0].TakeProfit != nil {
		t.Fatal("a BYO plan has no take-profit line")
	}
	// The sell grant's one fill opened a window 8 days ago that has long ended; the buy grant's 3 days ago too.
	for _, g := range p.Grants {
		if g.Window.UsedNow != 0 || g.Window.ResetsAt != nil {
			t.Errorf("grant %s window %+v", g.GrantID, g.Window)
		}
	}
}

// TestSummaryOverlapAndPrevious: a second plan hired while the first is still live replaces it in previousPlans,
// valued at the second hire, and both are listed in overlap.
func TestSummaryOverlapAndPrevious(t *testing.T) {
	f := newMoneyFixture(t)
	s, _ := f.summaryOf(t, vStack)
	if s.Plan == nil || s.Plan.PlanID != strings.ToLower(tx(54).Hex()) || s.Plan.Operator != strings.ToLower(byoOp2.Hex()) ||
		len(s.Plan.Assets) != 1 || s.Plan.Assets[0].Book != nil || s.Plan.Assets[0].Price == nil {
		t.Fatalf("plan %+v", s.Plan)
	}
	if len(s.PreviousPlans) != 1 {
		t.Fatalf("previous %+v", s.PreviousPlans)
	}
	pp := s.PreviousPlans[0]
	// Valued at the replacing hire (t0 − 5d), when WBTC's newest round is the $50,000 one: −55 + 110000 × 50000.
	// Grant 5's later fill (10 USDC for 30000 sat, after the replacement) is not part of it.
	if pp.PlanID != strings.ToLower(tx(42).Hex()) || pp.EndReason != store.EndReplaced || pp.EndedAt.Block != 106 ||
		pp.EndedAt.Time != i64s(t0-5*day) || pp.HiredAt.Block != 103 || deref(pp.ResultSinceHireUsdE6) != "0" {
		t.Fatalf("previous %+v result %s", pp, deref(pp.ResultSinceHireUsdE6))
	}
	if s.Overlap == nil || len(s.Overlap.Plans) != 2 || s.Overlap.Plans[0].PlanID != s.Plan.PlanID ||
		s.Overlap.Plans[1].PlanID != pp.PlanID || !slices.Equal(s.Overlap.Plans[1].Grants, []string{"5"}) {
		t.Fatalf("overlap %+v", s.Overlap)
	}
}

// TestSummaryETagAndChainNote: an unchanged summary answers If-None-Match with 304; a new Chainlink round changes
// it. The chain note is the configured catalog code.
func TestSummaryETagAndChainNote(t *testing.T) {
	f := newMoneyFixture(t)
	f.cfg.ChainNote = "chain-no-trading"
	f.read.SetSummaryConfig(f.cfg)
	for _, path := range []string{"/v1/vaults/" + vTD.Hex() + "/summary", "/v1/vaults/" + vTD.Hex() + "/history?range=all"} {
		rec := f.get(t, path)
		etag := rec.Header().Get("ETag")
		if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-cache" || len(etag) != 34 {
			t.Fatalf("%s: HTTP %d %v", path, rec.Code, rec.Header())
		}
		for _, inm := range []string{etag, "W/" + etag, `"x", ` + etag} {
			if nm := f.get(t, path, "If-None-Match", inm); nm.Code != http.StatusNotModified || nm.Body.Len() != 0 {
				t.Errorf("%s If-None-Match %s: HTTP %d", path, inm, nm.Code)
			}
		}
		// Ten seconds later with nothing new: the same ETag.
		f.now = f.now.Add(10 * time.Second)
		if again := f.get(t, path); again.Header().Get("ETag") != etag {
			t.Errorf("%s: ETag changed with nothing new", path)
		}
	}
	s, _ := f.summaryOf(t, vTD)
	if deref(s.ChainNote) != "chain-no-trading" {
		t.Fatalf("chainNote %v", s.ChainNote)
	}
	path := "/v1/vaults/" + vTD.Hex() + "/summary"
	etag := f.get(t, path).Header().Get("ETag")
	if _, err := f.st.CommitRounds(store.RoundBatch{Feed: feedWBTC, Decimals: 8, Rounds: []store.RoundEntry{
		{RoundID: "18446744073709562405", Answer: "5600000000000", UpdatedAt: t0 - 60}}}); err != nil {
		t.Fatal(err)
	}
	if rec := f.get(t, path, "If-None-Match", etag); rec.Code != http.StatusOK || rec.Header().Get("ETag") == etag {
		t.Fatalf("a new round kept the ETag: HTTP %d", rec.Code)
	}
}

// TestSummaryPartialPricingPassesThrough: without balance reads the summary falls back to replayed balances and
// says so, and the native balance is marked unread.
func TestSummaryPartialPricingPassesThrough(t *testing.T) {
	f := newMoneyFixture(t)
	f.cfg.Balances = nil
	f.read.SetSummaryConfig(f.cfg)
	s, _ := f.summaryOf(t, vTD)
	if !s.Money.Pricing.Partial || !slices.Equal(s.Money.Pricing.PartialReasons, []string{"balance-unread", store.ReasonNativeUnread}) ||
		s.Money.HoldDepositsNowUsdE6 != nil {
		t.Fatalf("pricing %+v", s.Money.Pricing)
	}
}

// TestHistory: at most 240 points on the range, stale gaps marked, and every marker with its numbers.
func TestHistory(t *testing.T) {
	f := newMoneyFixture(t)
	schema := compileByID(t, "indexer/history.v1.schema.json")
	for _, rng := range []string{"", "?range=24h", "?range=7d", "?range=30d", "?range=all"} {
		rec := f.get(t, "/v1/vaults/"+vTD.Hex()+"/history"+rng)
		if rec.Code != http.StatusOK {
			t.Fatalf("history %s: HTTP %d %s", rng, rec.Code, rec.Body)
		}
		validate(t, schema, rec.Body.Bytes())
		var h store.History
		if err := json.Unmarshal(rec.Body.Bytes(), &h); err != nil {
			t.Fatal(err)
		}
		if len(h.Points) == 0 || len(h.Points) > 240 || h.ToTime != i64s(t0) || pointTime(h.Points[len(h.Points)-1]) != i64s(t0) {
			t.Fatalf("%s: %d points, to %s", rng, len(h.Points), h.ToTime)
		}
		if rng == "?range=7d" || rng == "" {
			if h.Range != "7d" || h.FromTime != i64s(t0-7*day) || len(h.Points) != 240 {
				t.Fatalf("7d: %s from %s, %d points", h.Range, h.FromTime, len(h.Points))
			}
			// Between t0 − 9d + 25h and t0 − 2d the vault holds WBTC with no fresh round: stale points.
			stale := 0
			for _, p := range h.Points {
				if p.Partial && p.VaultValueUsdE6 == nil && slices.Equal(p.StaleTokens, []string{strings.ToLower(tWBTC.Hex())}) {
					stale++
				}
			}
			if stale == 0 || stale == len(h.Points) {
				t.Fatalf("stale points %d of %d", stale, len(h.Points))
			}
		}
		if rng == "?range=all" {
			kinds := []string{}
			for _, m := range h.Markers {
				kinds = append(kinds, m.Kind)
			}
			if !slices.Equal(kinds, []string{"deposit", "hire", "buy", "buy", "sell"}) {
				t.Fatalf("markers %v", kinds)
			}
			sell := h.Markers[4]
			if sell.GrantID != "2" || sell.AmountIn != "150000" || sell.AmountOut != "90000000" || sell.PriceE8 != "6000000000000" ||
				sell.RoundID != "18446744073709562403" || deref(sell.Farmhand) != "trench-digger" || sell.VaultValueUsdE6 == nil {
				t.Fatalf("sell marker %+v", sell)
			}
			if len(h.Feeds) != 2 || h.Feeds[1].MaxStaleness != 90000 {
				t.Fatalf("feeds %+v", h.Feeds)
			}
		}
	}
	for path, code := range map[string]string{
		"/v1/vaults/" + vTD.Hex() + "/history?range=1y":                 "bad-range",
		"/v1/vaults/" + vTD.Hex() + "/history?range=7d&range=24h":       "bad-range",
		"/v1/vaults/0x12/summary":                                       "bad-address",
		"/v1/vaults/0x00000000000000000000000000000000000000ff/summary": "unknown-vault",
		"/v1/vaults/0x00000000000000000000000000000000000000ff/history": "unknown-vault",
	} {
		rec := f.get(t, path)
		var e map[string]string
		json.Unmarshal(rec.Body.Bytes(), &e)
		if e["error"] != code {
			t.Errorf("%s: HTTP %d %v, want %s", path, rec.Code, e, code)
		}
	}
}

// TestSummaryNoFreeText: every string in the summary and history is a code, an address, a hash, or a number.
func TestSummaryNoFreeText(t *testing.T) {
	f := newMoneyFixture(t)
	for _, v := range []common.Address{vTD, vOver, vStack} {
		for _, path := range []string{"/summary", "/history?range=all"} {
			rec := f.get(t, "/v1/vaults/"+v.Hex()+path)
			var doc any
			if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
				t.Fatal(err)
			}
			walkStrings(doc, func(s string) {
				if strings.ContainsAny(s, " ,:;!?") {
					t.Errorf("%s %s: free text %q", v.Hex(), path, s)
				}
			})
		}
	}
}

func walkStrings(v any, fn func(string)) {
	switch x := v.(type) {
	case string:
		fn(x)
	case []any:
		for _, e := range x {
			walkStrings(e, fn)
		}
	case map[string]any:
		for _, e := range x {
			walkStrings(e, fn)
		}
	}
}

// TestSummaryConsistency applies the rules of schemas' TestIndexerFixtureConsistency to served summaries: money
// adds up, plan kind and nullability agree, a starting plan has no latest report, the take-profit line echoes the
// exit, and a book that is not oversold has units = bought − sold = vaultHoldsRaw (these vaults hold only their
// plan's asset), valueE8 = units × price, avgCostE8 = basis / units, and upBps = (value − basis) × 10000 / basis.
func TestSummaryConsistency(t *testing.T) {
	f := newMoneyFixture(t)
	n := func(s *string) *big.Int {
		if s == nil {
			return nil
		}
		v, _ := new(big.Int).SetString(*s, 10)
		return v
	}
	eqs := func(a *big.Int, b *string) bool {
		if a == nil || b == nil {
			return a == nil && b == nil
		}
		return a.Cmp(n(b)) == 0
	}
	pow := func(d uint8) *big.Int { return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(d)), nil) }
	for _, v := range []common.Address{vTD, vOver, vStack} {
		s, _ := f.summaryOf(t, v)
		m := s.Money
		sum := new(big.Int)
		for _, tk := range m.ByToken {
			if tk.PriceE8 == nil {
				if tk.WorthTodayUsdE6 != nil || tk.PriceStatus != "missing" {
					t.Errorf("%s: unpriced %s with a worth", v.Hex(), tk.Token)
				}
				continue
			}
			w := new(big.Int).Div(new(big.Int).Mul(n(&tk.BalanceNowRaw), n(tk.PriceE8)), pow(tk.Decimals+2))
			if !eqs(w, tk.WorthTodayUsdE6) {
				t.Errorf("%s: %s worth %s, want %s", v.Hex(), tk.Token, deref(tk.WorthTodayUsdE6), w)
			}
			sum.Add(sum, w)
		}
		net := new(big.Int).Sub(n(&m.TotalDepositedUsdE6), n(&m.TotalWithdrawnUsdE6))
		gain := new(big.Int).Sub(sum, net)
		if !eqs(sum, &m.WorthTodayUsdE6) || !eqs(net, &m.NetDepositedUsdE6) || !eqs(gain, &m.GainLossUsdE6) ||
			m.Pricing.Partial != (len(m.Pricing.PartialReasons) > 0) {
			t.Errorf("%s: money does not add up %+v", v.Hex(), m)
		}
		if hold := n(m.HoldDepositsNowUsdE6); hold != nil && (!eqs(new(big.Int).Sub(hold, net), m.MarketMoveUsdE6) ||
			!eqs(new(big.Int).Sub(sum, hold), m.PlanTradesEffectUsdE6)) {
			t.Errorf("%s: comparison does not add up", v.Hex())
		}
		p := s.Plan
		if (p.Kind == store.PlanBYO) != (p.Farmhand == nil) || (p.Kind == store.PlanBYO) != (p.Settings == nil) {
			t.Errorf("%s: kind %s with farmhand or settings set inconsistently", v.Hex(), p.Kind)
		}
		if p.State == store.StateStarting && (p.Latest != nil || p.Liveness.Status != store.LivenessFirstCheckPending) {
			t.Errorf("%s: starting with a latest report", v.Hex())
		}
		for _, a := range p.Assets {
			tp := p.Settings != nil && p.Settings.Exit != nil && p.Settings.Exit.Mode == "takeProfit"
			if (a.TakeProfit != nil) != tp || (tp && (a.TakeProfit.UpPct != *p.Settings.Exit.UpPct ||
				a.TakeProfit.TargetBps != i64s(*p.Settings.Exit.UpPct*100))) {
				t.Errorf("%s: takeProfit %+v does not echo the exit", v.Hex(), a.TakeProfit)
			}
			bk := a.Book
			if bk == nil || bk.Oversell || a.Price == nil {
				continue
			}
			units := n(&bk.Units)
			value := new(big.Int).Div(new(big.Int).Mul(units, n(&a.Price.AssetE8)), pow(a.Asset.Decimals))
			basis := n(bk.BasisE8)
			if !eqs(new(big.Int).Sub(n(&bk.Bought), n(&bk.Sold)), &bk.Units) || !eqs(units, &bk.VaultHoldsRaw) ||
				!eqs(value, bk.ValueE8) ||
				!eqs(new(big.Int).Div(new(big.Int).Mul(basis, pow(a.Asset.Decimals)), units), bk.AvgCostE8) ||
				!eqs(new(big.Int).Quo(new(big.Int).Mul(new(big.Int).Sub(value, basis), big.NewInt(10000)), basis), bk.UpBps) {
				t.Errorf("%s: book arithmetic %+v", v.Hex(), bk)
			}
		}
	}
}

// TestSummaryOnVectorVault: the read API fixture's vault, with no money configuration, still serves schema-valid
// summary and history.
func TestSummaryOnVectorVault(t *testing.T) {
	f := newFixture(t)
	for _, c := range []struct{ path, schema string }{
		{vaultPath + "/summary", "indexer/summary.v1.schema.json"},
		{vaultPath + "/history", "indexer/history.v1.schema.json"},
	} {
		rec := f.get(t, c.path)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: HTTP %d %s", c.path, rec.Code, rec.Body)
		}
		validate(t, compileByID(t, c.schema), rec.Body.Bytes())
	}
}

func pointTime(p money.Point) string { return big.NewInt(int64(p.T)).String() }

// TestSummaryWindow: a grant's window opened by its last fill is reported until it ends.
func TestSummaryWindow(t *testing.T) {
	f := newMoneyFixture(t)
	f.now = time.Unix(t0-day+60, 0)
	s, _ := f.summaryOf(t, vTD)
	if w := s.Plan.Grants[1].Window; w.UsedNow != 1 || deref(w.ResetsAt) != i64s(t0-day+21600) {
		t.Fatalf("open window %+v", w)
	}
	f.now = time.Unix(t0-day+21600, 0)
	s, _ = f.summaryOf(t, vTD)
	if w := s.Plan.Grants[1].Window; w.UsedNow != 0 || w.ResetsAt != nil {
		t.Fatalf("ended window %+v", w)
	}
}

// TestSummaryLaterInvalidSettings: a settings-only update after the hire that fails its checks makes the plan's
// settings unverified, as the runner's newer-invalid rule does: settingsStatus invalid with the record's code, and
// no Farmhand, settings, or take-profit line. The heartbeat agrees and validates.
func TestSummaryLaterInvalidSettings(t *testing.T) {
	f := newMoneyFixture(t)
	doc := strings.Replace(tdDoc, `"assets":["0x9a65000000000000000000000000000000000002"]`,
		`"assets":["0x5f6f000000000000000000000000000000000003"]`, 1)
	canonical, err := settings.Canonical([]byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	suffix, err := settings.EncodeSuffix(canonical)
	if err != nil {
		t.Fatal(err)
	}
	upd := at(111, t0-600, 60, 0)
	adapterSet, _ := vault.ABI.Events["AdapterSet"].Inputs.NonIndexed().Pack(true)
	to := vTD
	if err := f.st.CommitChain(store.ChainBatch{From: 111, To: 111, ToHash: it.BlockHash(111),
		CoversTokens: []common.Address{tUSDC, tWBTC}, CoversWithdrawn: true,
		Logs: []store.RawLog{rawLog(vTD, upd, []common.Hash{vault.ABI.Events["AdapterSet"].ID, common.BytesToHash(adapter.Bytes())}, adapterSet)},
		Txs:  []store.TxFact{{Vault: vTD, Hash: tx(60), Block: 111, From: owner, To: &to, Status: 1, Suffix: suffix}}}, true); err != nil {
		t.Fatal(err)
	}
	vs, _ := f.st.Settings(vTD, store.Page{Limit: 10})
	if len(vs.History) != 2 || vs.History[1].Status != settings.StatusInvalid || vs.History[1].Error == "" {
		t.Fatalf("settings history %+v", vs.History)
	}
	s, _ := f.summaryOf(t, vTD)
	p := s.Plan
	if deref(p.SettingsStatus) != store.SettingsInvalid || deref(p.SettingsInvalidCode) != vs.History[1].Error ||
		p.Farmhand != nil || p.Settings != nil || len(p.Assets) != 1 || p.Assets[0].TakeProfit != nil || p.Assets[0].Book == nil {
		t.Fatalf("plan %+v", p)
	}
	rec := f.get(t, "/v1/vaults/"+vTD.Hex()+"/heartbeat")
	validate(t, compileByID(t, "indexer/heartbeat.v1.schema.json"), rec.Body.Bytes())
	var hb struct {
		SettingsStatus      *string `json:"settingsStatus"`
		SettingsInvalidCode *string `json:"settingsInvalidCode"`
	}
	json.Unmarshal(rec.Body.Bytes(), &hb)
	if deref(hb.SettingsStatus) != store.SettingsInvalid || deref(hb.SettingsInvalidCode) != vs.History[1].Error {
		t.Fatalf("heartbeat %s", rec.Body)
	}
}

// TestSummaryUnderConcurrentCommits: summaries and histories served while chain batches commit (new stacked hires
// and fills on every block) always validate, so no answer mixes two heads.
func TestSummaryUnderConcurrentCommits(t *testing.T) {
	f := newMoneyFixture(t)
	usdc := big.NewInt(1_000_000)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 30; i++ {
			b := uint64(111 + i)
			id := int64(100 + i)
			when := uint64(t0 - 3600 + 60*i)
			logs := []store.RawLog{
				grantLog(t, vStack, id, byoOp2, tUSDC, tWBTC, new(big.Int).Mul(big.NewInt(100), usdc), new(big.Int).Mul(big.NewInt(500), usdc), at(b, when, int64(1000+i), 0)),
				rateLog(t, vStack, id, at(b, when, int64(1000+i), 1)),
			}
			logs = append(logs, fill(t, vStack, id, byoOp2, tUSDC, tWBTC, 1_000_000, 2_000, at(b, when, int64(2000+i), 2))...)
			logs = append(logs, fill(t, vTD, 1, house, tUSDC, tWBTC, 1_000_000, 2_000, at(b, when, int64(3000+i), 5))...)
			if err := f.st.CommitChain(store.ChainBatch{From: b, To: b, ToHash: it.BlockHash(b), Logs: logs,
				CoversTokens: []common.Address{tUSDC, tWBTC}, CoversWithdrawn: true}, true); err != nil {
				t.Error(err)
				return
			}
		}
	}()
	var wg sync.WaitGroup
	for r := 0; r < 4; r++ {
		wg.Add(1)
		go func(r int) {
			defer wg.Done()
			summary := compileByID(t, "indexer/summary.v1.schema.json")
			history := compileByID(t, "indexer/history.v1.schema.json")
			paths := []struct {
				path   string
				schema *jsonschema.Schema
			}{
				{"/v1/vaults/" + vStack.Hex() + "/summary", summary},
				{"/v1/vaults/" + vTD.Hex() + "/summary", summary},
				{"/v1/vaults/" + vStack.Hex() + "/history?range=24h", history},
			}
			for n := 0; ; n++ {
				select {
				case <-done:
					if n > 0 {
						return
					}
				default:
				}
				c := paths[(n+r)%len(paths)]
				rec := (&fixture{read: f.read}).get(t, c.path)
				if rec.Code != http.StatusOK {
					t.Errorf("%s: HTTP %d", c.path, rec.Code)
					return
				}
				inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(rec.Body.Bytes()))
				if err != nil {
					t.Error(err)
					return
				}
				if err := c.schema.Validate(inst); err != nil {
					t.Errorf("%s does not validate mid-commit: %v", c.path, err)
					return
				}
			}
		}(r)
	}
	wg.Wait()
	<-done
	s, _ := f.summaryOf(t, vStack)
	if len(s.PreviousPlans) != 31 || s.Overlap == nil || len(s.Overlap.Plans) != 16 || s.AsOf.Block != 140 {
		t.Fatalf("after the commits: %d previous, overlap %v, block %d", len(s.PreviousPlans), s.Overlap != nil, s.AsOf.Block)
	}
}

// TestHistoryStopAfterTradeSameBlock: a revocation that follows a trade in the same block is marked after it.
func TestHistoryStopAfterTradeSameBlock(t *testing.T) {
	f := newMoneyFixture(t)
	logs := fill(t, vOver, 3, byoOp, tUSDC, tWBTC, 10_000_000, 20_000, at(111, t0-600, 61, 0))
	for i, id := range []int64{3, 4, 7} {
		logs = append(logs, it.GrantRevoked(vOver, id, at(111, t0-600, 62, uint(3+i))))
	}
	if err := f.st.CommitChain(store.ChainBatch{From: 111, To: 111, ToHash: it.BlockHash(111), Logs: logs,
		CoversTokens: []common.Address{tUSDC, tWBTC}, CoversWithdrawn: true}, true); err != nil {
		t.Fatal(err)
	}
	rec := f.get(t, "/v1/vaults/"+vOver.Hex()+"/history?range=all")
	validate(t, compileByID(t, "indexer/history.v1.schema.json"), rec.Body.Bytes())
	var h store.History
	json.Unmarshal(rec.Body.Bytes(), &h)
	n := len(h.Markers)
	if n < 2 || h.Markers[n-2].Kind != store.MarkerBuy || h.Markers[n-1].Kind != store.MarkerStop ||
		h.Markers[n-1].TxHash != strings.ToLower(tx(62).Hex()) || h.Markers[n-1].Block != 111 {
		t.Fatalf("markers %+v", h.Markers[max(0, n-3):])
	}
}

// TestSummaryTokenCap: a vault with 42 tokens lists 32 in byToken, the plan's stable and asset among them, reads
// balanceOf for those 32 only, and says it is partial with tokens-truncated; every served number still adds up.
func TestSummaryTokenCap(t *testing.T) {
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: 296, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	v := common.HexToAddress("0xc27ee903d5dba3bb844a3aa15f303231ed9a00aa")
	logs := []store.RawLog{it.VaultCreated(it.Factory, owner, v, at(100, t0-10*day, 10, 0))}
	var dust []common.Address
	for i := 0; i < 40; i++ {
		dust = append(dust, common.BigToAddress(big.NewInt(int64(0xd000+i))))
	}
	tokens := append(append([]common.Address{}, dust...), tUSDC, tWBTC)
	for i, tk := range tokens {
		logs = append(logs, it.TokenSet(t, v, tk, common.Address{}, at(101, t0-10*day, int64(100+i), uint(i))))
	}
	for i, tk := range tokens {
		logs = append(logs, transfer(tk, owner, v, 1_000_000, at(102, t0-10*day+100, int64(200+i), uint(i))))
	}
	logs = append(logs, grantLog(t, v, 1, byoOp, tUSDC, tWBTC, big.NewInt(100_000_000), big.NewInt(500_000_000), at(103, t0-9*day, 300, 0)),
		rateLog(t, v, 1, at(103, t0-9*day, 300, 1)))
	logs = append(logs, fill(t, v, 1, byoOp, tUSDC, tWBTC, 500_000, 1_000, at(104, t0-8*day, 301, 0))...)
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 110, ToHash: it.BlockHash(110), Logs: logs,
		CoversTokens: tokens, CoversWithdrawn: true}, true); err != nil {
		t.Fatal(err)
	}
	for i, tk := range tokens {
		sym := fmt.Sprintf("D%d", i)
		switch tk {
		case tUSDC:
			sym = "tUSDC"
		case tWBTC:
			sym = "tWBTC"
		}
		if err := st.CommitTokenMeta(store.TokenMeta{Token: tk, Symbol: sym, Decimals: 6, Status: store.MetaOK}); err != nil {
			t.Fatal(err)
		}
	}
	st.SetPlanConfig(store.PlanConfig{Stables: []store.Stable{{Address: tUSDC, Decimals: 6}}})
	var asked atomic.Int64
	cfg := store.SummaryConfig{Testnet: true,
		BlockTime: func(context.Context, uint64) (uint64, error) { return t0, nil },
		Balances: func(_ context.Context, _ common.Address, toks []common.Address, _ uint64) (map[common.Address]*big.Int, *big.Int, error) {
			asked.Store(int64(len(toks)))
			out := map[common.Address]*big.Int{}
			for _, tk := range toks {
				out[tk] = big.NewInt(1_000_000)
			}
			out[tUSDC], out[tWBTC] = big.NewInt(999_500_000/1000), big.NewInt(1_001_000)
			return out, big.NewInt(0), nil
		}}
	sum, found, err := st.Summary(context.Background(), v, t0, cfg)
	if !found || err != nil {
		t.Fatal(found, err)
	}
	body, _ := json.Marshal(sum)
	validate(t, compileByID(t, "indexer/summary.v1.schema.json"), body)
	listed := map[string]bool{}
	for _, r := range sum.Money.ByToken {
		listed[r.Token] = true
	}
	if len(sum.Money.ByToken) != 32 || asked.Load() != 32 || !listed[strings.ToLower(tUSDC.Hex())] || !listed[strings.ToLower(tWBTC.Hex())] ||
		!slices.Contains(sum.Money.Pricing.PartialReasons, store.ReasonTokensTruncated) || !sum.Money.Pricing.Partial ||
		sum.Money.HoldDepositsNowUsdE6 != nil || sum.Money.WorthTodayUsdE6 != "0" {
		t.Fatalf("byToken %d, asked %d, pricing %+v, worth %s", len(sum.Money.ByToken), asked.Load(), sum.Money.Pricing, sum.Money.WorthTodayUsdE6)
	}
}

func TestSummaryWeathervaneExpiryChoice(t *testing.T) {
	off, on := false, true
	for _, tc := range []struct {
		name    string
		version string
		field   string
		want    *bool
	}{
		{"v2", "2", "", nil},
		{"v3 disabled", "3", "", &off},
		{"v3 enabled", "3", `,"exitBeforeExpiry":true`, &on},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc := fmt.Sprintf(`{"schemaVersion":"%s","farmhand":"weathervane","rulebook":"regime-switch-2.0.0",`+
				`"chainId":296,"stable":"%s","asset":"%s","maDays":50,"hysteresisPct":3,"riskOnSharePct":60,`+
				`"rebalanceBandPct":10,"lossParkPct":12,"onPark":"hold","resumeNonce":0,"decisionModel":"off","newsGate":"on"%s}`,
				tc.version, strings.ToLower(tUSDC.Hex()), strings.ToLower(tWBTC.Hex()), tc.field)
			summary, _ := newMoneyFixtureWithSettings(t, doc).summaryOf(t, vTD)
			if summary.Plan == nil || summary.Plan.Settings == nil || summary.Plan.Settings.Schema != "weathervane.v"+tc.version {
				t.Fatalf("expected verified Weathervane settings, got %+v", summary.Plan)
			}
			if got := summary.Plan.Settings.ExitBeforeExpiry; !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("expiry choice %+v, want %+v", got, tc.want)
			}
		})
	}
}
