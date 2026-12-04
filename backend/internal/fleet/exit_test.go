package fleet

import (
	"context"
	"math/big"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/trenchdigger"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/fills"
)

// tdExitDoc is a trench-digger.v2 document for one asset with a 12-hour cooldown and the given exit.
func tdExitDoc(asset common.Address, exit string) string {
	return `{"schemaVersion":"2","farmhand":"trench-digger","rulebook":"trench-digger-2.0.0","chainId":296,` +
		`"stable":"` + lower(tUSDC) + `","assets":["` + lower(asset) + `"],"triggers":[{"kind":"drop24hPct","pct":5}],` +
		`"buySize":"10","cooldownHours":12,"maxBuysPerDay":2,"priceSource":"coinbase","maxSourceGapPct":2` + exit + `}`
}

// noLogs is a chain log reader that counts calls; the happy path must never need it.
type noLogs struct{ calls int }

func (n *noLogs) HeaderByNumber(context.Context, *big.Int) (*types.Header, error) {
	n.calls++
	return &types.Header{Number: big.NewInt(1)}, nil
}
func (n *noLogs) FilterLogs(context.Context, ethereum.FilterQuery) ([]types.Log, error) {
	n.calls++
	return nil, nil
}

// exitWorld hires Trench Digger with a take-profit exit on tWBTC: a buy grant of 20 tUSDC per trade and 200 in total,
// and the sell grant the hire sizes for it, 110% of what the buy budget buys at the hire-time price, as both the
// per-trade cap and the budget.
func exitWorld(t *testing.T, exit string) (*world, *Fleet, *time.Time, *noLogs, common.Address) {
	w := newWorld(t)
	w.indexFills = true
	v := vaultAddr(1)
	size, err := costbasis.SellGrantSize(usdc(200), costbasis.Prices{AssetE8: btcE8, StableE8: 1e8, AssetDecimals: 8, StableDecimals: 6})
	if err != nil || size.Int64() != 440000 {
		t.Fatalf("sell grant size %v %v", size, err)
	}
	w.hire(v, tdExitDoc(tWBTC, exit), buyGrant(1, tWBTC), grant{id: 2, in: tWBTC, out: tUSDC, maxPer: size, budget: size})
	clock := now
	logs := &noLogs{}
	cfg := w.fleetConfig()
	cfg.Now = func() time.Time { return clock }
	cfg.Fills = fills.IndexerClient{BaseURL: w.srv.URL}
	cfg.Logs = logs
	return w, w.fleet(cfg), &clock, logs, v
}

// at moves the clock and the market: the BTC feed and Coinbase to priceE8 with a 24-hour drop of dropPct.
func (w *world) market(clock *time.Time, at time.Time, priceE8, dropPct int64) {
	*clock = at
	w.setPrice(tWBTC, priceE8)
	w.signalsAt(at, "BTC-USD", priceE8, dropPct)
}

func tickUnit(t *testing.T, f *Fleet, v common.Address) JournalEntry {
	t.Helper()
	rep := f.Tick(context.Background())
	got := unitsByKey(rep)
	e, ok := got[key(v, "trench-digger", tWBTC)]
	if !ok {
		t.Fatalf("no unit result; have %v", keys(got))
	}
	return e
}

func reason(e JournalEntry, code sdk.Code) (sdk.Reason, bool) {
	for _, r := range e.Reasons {
		if r.Code == code {
			return r, true
		}
	}
	return sdk.Reason{}, false
}

// Trench Digger buys a dip, waits while the position is below the line, takes profit with one sale through policy,
// the oracle floor, simulation, and signing once it is up 10%, and with after stop is then finished: it never buys
// again. The reconciliation before the sale matches the indexer with no chain log reads.
func TestFleetTakeProfitStop(t *testing.T) {
	w, f, clock, logs, v := exitWorld(t, `,"exit":{"mode":"takeProfit","upPct":10,"sellSharePct":50,"after":"stop"}`)

	// 1. A 6% dip at 50,000 buys 10 tUSDC: 0.0002 tWBTC at the oracle less the 0.5% adapter cost, 19900 raw.
	w.market(clock, now, btcE8, 6)
	e := tickUnit(t, f, v)
	if e.Status != StatusTraded || e.BuyGrant != "1" || e.SellGrant != "2" {
		t.Fatalf("buy: %+v", e)
	}

	// 2. At 52,000 it is up 3.48%: it waits, and says how far it is from the line.
	w.market(clock, now.Add(time.Hour), 52_000e8, 0)
	e = tickUnit(t, f, v)
	r, ok := reason(e, trenchdigger.CodeTPWaiting)
	if e.Status != StatusHeld || e.Reason != string(trenchdigger.CodeTPWaiting) || !ok {
		t.Fatalf("waiting: %+v", e)
	}
	up, _ := r.Field("upNowPct")
	target, _ := r.Field("targetPct")
	if up.Int != 348 || target.Int != 1000 || e.Journal != "Up 3.48% on tWBTC. Selling 50% at +10%." {
		t.Fatalf("waiting numbers: up %d target %d journal %q", up.Int, target.Int, e.Journal)
	}
	if e.Position == nil || e.Position.Fills != 1 || len(e.Position.List) != 1 || e.Position.List[0].TxHash != w.c.Sent[0].Hash().Hex() {
		t.Fatalf("position: %+v", e.Position)
	}

	// 3. At 56,000 it is up 11.44%: one sale of half the position, 9950 raw, on the sell grant.
	w.market(clock, now.Add(2*time.Hour), 56_000e8, 0)
	e = tickUnit(t, f, v)
	if e.Status != StatusTraded || e.Reason != "" || len(w.c.Sent) != 2 {
		t.Fatalf("sale: %+v, %d sent", e, len(w.c.Sent))
	}
	if e.Basis == nil || e.Basis.Outcome != fills.OutcomeMatch || e.Basis.Trigger != "pre-sell" || logs.calls != 0 {
		t.Fatalf("reconciliation: %+v, %d chain log calls", e.Basis, logs.calls)
	}
	recs := auditRecords(t, filepath.Join(UnitDir(f.cfg.StateDir, 296, v, "trench-digger", tWBTC), "audit.jsonl"))
	sale := recs[len(recs)-1]
	d, err := decision.Decode(sale.Decision, *clock)
	if err != nil {
		t.Fatal(err)
	}
	if d.GrantID.Int64() != 2 || d.AmountIn.Int64() != 9950 || d.MinAmountOut.Cmp(sale.Policy.Floor) != 0 ||
		sale.Execution.Status != exec.StatusConfirmed || sale.Execution.Simulation == nil || !sale.Execution.Simulation.OK ||
		sale.SDK.Outcome.Reasons[0].Code != trenchdigger.CodeTPSold {
		t.Fatalf("sale decision %+v execution %+v", d, sale.Execution)
	}

	// 4. Finished: even a fresh dip buys nothing.
	w.market(clock, now.Add(15*time.Hour), btcE8, 8)
	e = tickUnit(t, f, v)
	if e.Status != StatusHeld || e.Reason != string(trenchdigger.CodeFinished) || len(w.c.Sent) != 2 ||
		!strings.HasPrefix(e.Journal, "Finished: took profit on tWBTC.") {
		t.Fatalf("finished: %+v", e)
	}
	if logs.calls != 0 {
		t.Fatalf("%d chain log calls", logs.calls)
	}
}

// With after repeat, the sale re-arms after a new dip buy, and the next sale sells half of the larger position.
func TestFleetTakeProfitRepeat(t *testing.T) {
	w, f, clock, logs, v := exitWorld(t, `,"exit":{"mode":"takeProfit","upPct":10,"sellSharePct":50,"after":"repeat"}`)
	w.market(clock, now, btcE8, 6)
	if e := tickUnit(t, f, v); e.Status != StatusTraded {
		t.Fatalf("buy: %+v", e)
	}
	w.market(clock, now.Add(time.Hour), 56_000e8, 0)
	if e := tickUnit(t, f, v); e.Status != StatusTraded {
		t.Fatalf("sale: %+v", e)
	}
	// Still up, but no buy since the sale: it waits for a dip buy.
	w.market(clock, now.Add(2*time.Hour), 56_000e8, 0)
	if e := tickUnit(t, f, v); e.Status != StatusHeld || e.Reason != string(trenchdigger.CodeTPRearm) {
		t.Fatalf("rearm: %+v", e)
	}
	// After the cooldown a dip buys again with the remaining budget.
	w.market(clock, now.Add(13*time.Hour), btcE8, 6)
	if e := tickUnit(t, f, v); e.Status != StatusTraded || e.BuyGrant != "1" {
		t.Fatalf("second buy: %+v", e)
	}
	// 9950 left plus 19900 bought, at a cost of 5 + 10 tUSDC; at 60,000 it is up 19.4%: half, 14925, sells.
	w.market(clock, now.Add(14*time.Hour), 60_000e8, 0)
	e := tickUnit(t, f, v)
	if e.Status != StatusTraded || len(w.c.Sent) != 4 {
		t.Fatalf("second sale: %+v", e)
	}
	recs := auditRecords(t, filepath.Join(UnitDir(f.cfg.StateDir, 296, v, "trench-digger", tWBTC), "audit.jsonl"))
	d, err := decision.Decode(recs[len(recs)-1].Decision, *clock)
	if err != nil || d.GrantID.Int64() != 2 || d.AmountIn.Int64() != 14925 {
		t.Fatalf("second sale decision %+v %v", d, err)
	}
	if logs.calls != 0 {
		t.Fatalf("%d chain log calls", logs.calls)
	}
}

// A sale whose book cannot be checked holds with basis-unverified; buys go on.
func TestFleetTakeProfitHoldsWhenIndexerDown(t *testing.T) {
	w, f, clock, _, v := exitWorld(t, `,"exit":{"mode":"takeProfit","upPct":10,"sellSharePct":50,"after":"stop"}`)
	w.market(clock, now, btcE8, 6)
	if e := tickUnit(t, f, v); e.Status != StatusTraded {
		t.Fatalf("buy: %+v", e)
	}
	f.cfg.Fills = fills.IndexerClient{BaseURL: "http://127.0.0.1:1"}
	for k, u := range f.units { // rebuild units so they pick up the unreachable indexer
		closeUnits(context.Background(), []*unit{u})
		delete(f.units, k)
	}
	w.market(clock, now.Add(time.Hour), 56_000e8, 0)
	e := tickUnit(t, f, v)
	if e.Status != StatusHeld || e.Reason != string(sdk.CodeBasisUnverified) || len(w.c.Sent) != 1 ||
		e.Basis == nil || e.Basis.Outcome != fills.OutcomeIndexerDown {
		t.Fatalf("sale with indexer down: %+v %+v", e, e.Basis)
	}
}

// With the hold exit, the default, the fleet looks for no sell grant even when the hire created one, and Trench
// Digger never sells.
func TestFleetHoldExitHasNoSellGrant(t *testing.T) {
	w, f, clock, _, v := exitWorld(t, ``)
	w.market(clock, now, btcE8, 6)
	e := tickUnit(t, f, v)
	if e.Status != StatusTraded || e.SellGrant != "" {
		t.Fatalf("hold exit: %+v", e)
	}
	w.market(clock, now.Add(time.Hour), 90_000e8, 0)
	if e := tickUnit(t, f, v); e.Status != StatusHeld || len(w.c.Sent) != 1 {
		t.Fatalf("hold exit sold: %+v", e)
	}
}

// chainLogs serves the fake chain's mined Executed logs and counts the calls.
type chainLogs struct {
	w     *world
	calls int
}

func (c *chainLogs) HeaderByNumber(context.Context, *big.Int) (*types.Header, error) {
	c.calls++
	return &types.Header{Number: new(big.Int).SetUint64(c.w.block)}, nil
}

func (c *chainLogs) FilterLogs(_ context.Context, q ethereum.FilterQuery) ([]types.Log, error) {
	c.calls++
	var out []types.Log
	for _, tx := range c.w.c.Sent {
		rc, err := c.w.c.TransactionReceipt(context.Background(), tx.Hash())
		if err != nil {
			continue
		}
		for _, l := range rc.Logs {
			if l.BlockNumber >= q.FromBlock.Uint64() && l.BlockNumber <= q.ToBlock.Uint64() {
				out = append(out, *l)
			}
		}
	}
	return out, nil
}

// A book tampered by one raw unit holds the sale with basis-unverified, logs both sides, rebuilds from the chain
// after the last agreed checkpoint, and sells on the next tick once runner, indexer, and chain agree.
func TestFleetTakeProfitTamperedBook(t *testing.T) {
	w, f, clock, _, v := exitWorld(t, `,"exit":{"mode":"takeProfit","upPct":10,"sellSharePct":50,"after":"stop"}`)
	logs := &chainLogs{w: w}
	f.cfg.Logs = logs
	w.market(clock, now, btcE8, 6)
	if e := tickUnit(t, f, v); e.Status != StatusTraded {
		t.Fatalf("buy: %+v", e)
	}
	// The tick after the fill reconciles it: a match, with no chain calls.
	w.market(clock, now.Add(time.Hour), 52_000e8, 0)
	if e := tickUnit(t, f, v); e.Basis == nil || e.Basis.Outcome != fills.OutcomeMatch || e.Basis.Trigger != "new-fill" || logs.calls != 0 {
		t.Fatalf("new-fill check: %+v, %d calls", e.Basis, logs.calls)
	}
	u := f.units[unitKey{vault: v, farmhand: "trench-digger", asset: tWBTC}]
	u.fh.SDK.Book[0].Out = new(big.Int).Add(u.fh.SDK.Book[0].Out, big.NewInt(1))

	w.market(clock, now.Add(2*time.Hour), 56_000e8, 0)
	e := tickUnit(t, f, v)
	if e.Status != StatusHeld || e.Reason != string(sdk.CodeBasisUnverified) || len(w.c.Sent) != 1 {
		t.Fatalf("tampered sale: %+v", e)
	}
	b := e.Basis
	if b == nil || b.Outcome != fills.OutcomeRebuilt || b.Indexer == nil || b.Chain == nil || b.Book.Out["1"] == b.Indexer.Out["1"] ||
		b.Chain.Fingerprint != b.Indexer.Fingerprint || b.ScanFrom != b.CheckpointBlock+1 || logs.calls == 0 {
		t.Fatalf("record: %+v", b)
	}
	if !strings.Contains(readFile(t, filepath.Join(UnitDir(f.cfg.StateDir, 296, v, "trench-digger", tWBTC), "audit.jsonl")), "basis rebuilt-from-chain: book 1 fills") {
		t.Fatal("the audit log does not carry both sides of the mismatch")
	}
	calls := logs.calls
	w.market(clock, now.Add(3*time.Hour), 56_000e8, 0)
	if e := tickUnit(t, f, v); e.Status != StatusTraded || e.Basis.Outcome != fills.OutcomeMatch || logs.calls != calls {
		t.Fatalf("after rebuild: %+v %+v, calls %d -> %d", e, e.Basis, calls, logs.calls)
	}
}
