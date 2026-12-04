package fleet

import (
	"context"
	"math/big"
	"os"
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
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/fills"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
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
// and the sell grant the hire sizes for it (costbasis.SellGrantLimits): a per-trade cap of 110% and a total budget of
// 200% of what the buy budget buys at the hire-time price.
func exitWorld(t *testing.T, exit string) (*world, *Fleet, *time.Time, *noLogs, common.Address) {
	per, total, err := costbasis.SellGrantLimits(usdc(200), costbasis.Prices{AssetE8: btcE8, StableE8: 1e8, AssetDecimals: 8, StableDecimals: 6})
	if err != nil || per.Int64() != 440000 || total.Int64() != 800000 {
		t.Fatalf("sell grant limits %v %v %v", per, total, err)
	}
	return exitWorldWith(t, exit, per, total)
}

// exitWorldWith is exitWorld with the sell grant's per-trade cap and total budget.
func exitWorldWith(t *testing.T, exit string, per, total *big.Int) (*world, *Fleet, *time.Time, *noLogs, common.Address) {
	w := newWorld(t)
	w.indexFills = true
	w.chain.Execution.ReceiptTimeoutSeconds = 1
	v := vaultAddr(1)
	w.hire(v, tdExitDoc(tWBTC, exit), buyGrant(1, tWBTC), grant{id: 2, in: tWBTC, out: tUSDC, maxPer: per, budget: total})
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

// A 100% take-profit that the sell grant's per-trade cap clamps is not finished while part of the position is unsold:
// it reports take-profit-partial, keeps selling on later ticks while the line holds, and holds with
// sell-permission-too-small, with its numbers, once the grant's budget cannot cover the rest.
func TestFleetTakeProfitClampedExitCompletes(t *testing.T) {
	w, f, clock, _, v := exitWorldWith(t, `,"exit":{"mode":"takeProfit","upPct":10,"sellSharePct":100,"after":"stop"}`,
		big.NewInt(8000), big.NewInt(1_000_000))
	w.market(clock, now, btcE8, 6)
	if e := tickUnit(t, f, v); e.Status != StatusTraded {
		t.Fatalf("buy: %+v", e)
	}
	sale := func(h time.Duration, price int64) JournalEntry {
		w.market(clock, now.Add(h), price, 0)
		return tickUnit(t, f, v)
	}
	// 19900 to sell, 8000 per trade.
	if e := sale(time.Hour, 56_000e8); e.Status != StatusTraded {
		t.Fatalf("first sale: %+v", e)
	}
	// The price falls below the line: the rest waits, and it is not finished.
	e := sale(2*time.Hour, 52_000e8)
	r, ok := reason(e, trenchdigger.CodeTPPartial)
	if e.Status != StatusHeld || e.Reason != string(trenchdigger.CodeTPPartial) || !ok {
		t.Fatalf("partial: %+v", e)
	}
	if f, _ := r.Field("remaining"); f.Raw.Int64() != 11900 {
		t.Fatalf("remaining = %v", f.Raw)
	}
	if f, _ := r.Field("sold"); f.Raw.Int64() != 8000 {
		t.Fatalf("sold = %v", f.Raw)
	}
	if !strings.HasPrefix(e.Journal, "Took part of the profit on tWBTC. 0.000119 tWBTC is left to sell") {
		t.Fatalf("journal = %q", e.Journal)
	}
	// Back above the line: the next two sales finish the exit.
	if e := sale(3*time.Hour, 56_000e8); e.Status != StatusTraded {
		t.Fatalf("second sale: %+v", e)
	}
	if e := sale(4*time.Hour, 56_000e8); e.Status != StatusTraded {
		t.Fatalf("third sale: %+v", e)
	}
	if e := sale(5*time.Hour, 56_000e8); e.Status != StatusHeld || e.Reason != string(trenchdigger.CodeFinished) || len(w.c.Sent) != 4 {
		t.Fatalf("finished: %+v, %d sent", e, len(w.c.Sent))
	}
	recs := auditRecords(t, filepath.Join(UnitDir(f.cfg.StateDir, 296, v, "trench-digger", tWBTC), "audit.jsonl"))
	var sold int64
	for _, r := range recs {
		for _, x := range execs(r) {
			if x.GrantID.Int64() == 2 {
				sold += x.AmountIn.Int64()
			}
		}
	}
	if sold != 19900 {
		t.Fatalf("sold %d, want the whole 19900", sold)
	}
}

func TestFleetTakeProfitSellPermissionTooSmall(t *testing.T) {
	w, f, clock, _, v := exitWorldWith(t, `,"exit":{"mode":"takeProfit","upPct":10,"sellSharePct":100,"after":"stop"}`,
		big.NewInt(8000), big.NewInt(8000))
	w.market(clock, now, btcE8, 6)
	tickUnit(t, f, v)
	w.market(clock, now.Add(time.Hour), 56_000e8, 0)
	if e := tickUnit(t, f, v); e.Status != StatusTraded {
		t.Fatalf("first sale: %+v", e)
	}
	w.market(clock, now.Add(2*time.Hour), 56_000e8, 0)
	e := tickUnit(t, f, v)
	r, ok := reason(e, trenchdigger.CodeSellTooLow)
	if e.Status != StatusHeld || e.Reason != string(trenchdigger.CodeSellTooLow) || !ok || len(w.c.Sent) != 2 {
		t.Fatalf("too small: %+v", e)
	}
	need, _ := r.Field("need")
	allowed, _ := r.Field("allowed")
	if need.Raw.Int64() != 11900 || allowed.Raw.Sign() != 0 ||
		e.Journal != "Held the take-profit sale. The sell permission for tWBTC has 0 tWBTC left, less than the 0.000119 tWBTC still to sell. Raise the sell limit to finish." {
		t.Fatalf("numbers: need %v allowed %v journal %q", need.Raw, allowed.Raw, e.Journal)
	}
}

// A sale whose receipt did not arrive in time, which then lands while the indexer lags: the runner reads its receipt
// before deciding, adds it to the book, and never sells again on a book that misses it.
func TestFleetPendingSaleNeverSellsTwice(t *testing.T) {
	w, f, clock, _, v := exitWorld(t, `,"exit":{"mode":"takeProfit","upPct":10,"sellSharePct":50,"after":"stop"}`)
	w.market(clock, now, btcE8, 6)
	tickUnit(t, f, v)
	w.pendNext = true
	w.market(clock, now.Add(time.Hour), 56_000e8, 0)
	if e := tickUnit(t, f, v); e.Status != StatusTraded || e.Reason != string(exec.StatusPending) {
		t.Fatalf("pending sale: %+v", e)
	}
	// Its outcome is unknown: hold, whatever the price says, for as long as it takes, and past the usual
	// confirmation time name the transaction and its age.
	w.market(clock, now.Add(time.Hour+5*time.Minute), 56_000e8, 0)
	if e := tickUnit(t, f, v); e.Reason != string(trenchdigger.CodeTPPending) || len(w.c.Sent) != 2 {
		t.Fatalf("unknown outcome: %+v", e)
	}
	w.market(clock, now.Add(5*time.Hour), 56_000e8, 0)
	e := tickUnit(t, f, v)
	r, _ := reason(e, trenchdigger.CodeSalePendingUnknown)
	tx, _ := r.Field("tx")
	if e.Reason != string(trenchdigger.CodeSalePendingUnknown) || "0x"+tx.Text != w.c.Sent[1].Hash().Hex() || len(w.c.Sent) != 2 {
		t.Fatalf("unknown outcome, later: %+v", e)
	}
	// It lands; the indexer has not seen it.
	h := w.land()
	w.market(clock, now.Add(6*time.Hour), 56_000e8, 0)
	e = tickUnit(t, f, v)
	if e.Reason != string(trenchdigger.CodeFinished) || len(w.c.Sent) != 2 {
		t.Fatalf("after landing: %+v, %d sent", e, len(w.c.Sent))
	}
	if e.Basis == nil || e.Basis.Outcome != fills.OutcomeIndexerBehind {
		t.Fatalf("lagging indexer: %+v", e.Basis)
	}
	if e.Position == nil || len(e.Position.List) != 2 || e.Position.List[1].TxHash != h.Hex() {
		t.Fatalf("position: %+v", e.Position)
	}
	// The indexer catches up and agrees.
	w.indexStashed()
	w.market(clock, now.Add(7*time.Hour), 56_000e8, 0)
	if e := tickUnit(t, f, v); e.Basis == nil || e.Basis.Outcome != fills.OutcomeMatch || len(w.c.Sent) != 2 {
		t.Fatalf("after catch-up: %+v", e.Basis)
	}
}

// execs returns a record's Executed events.
func execs(r audit.Record) []vault.Executed {
	if r.Execution == nil {
		return nil
	}
	return r.Execution.Executed
}

// Regression: a take-profit sale lands after an owner settings update, and the runner crashes before the sale's
// audit record. The send log, written before the broadcast, puts the sale back in the book as pending on restart; its
// receipt settles it before anything is decided, so the exit finishes and never sells again. The sale is the first
// tick under the new settings, so the crash also lost every audit record of them: the send log dates their reset.
func TestFleetCrashBetweenSendAndAudit(t *testing.T) {
	exit := `,"exit":{"mode":"takeProfit","upPct":10,"sellSharePct":50,"after":"stop"}`
	w := newWorld(t)
	w.indexFills = true
	v := vaultAddr(1)
	per, total, _ := costbasis.SellGrantLimits(usdc(200), costbasis.Prices{AssetE8: btcE8, StableE8: 1e8, AssetDecimals: 8, StableDecimals: 6})
	w.hire(v, tdExitDoc(tWBTC, exit), buyGrant(1, tWBTC), grant{id: 2, in: tWBTC, out: tUSDC, maxPer: per, budget: total})
	clock := now
	cfg := w.fleetConfig()
	cfg.Now = func() time.Time { return clock }
	cfg.Fills = fills.IndexerClient{BaseURL: w.srv.URL}
	cfg.Logs = &noLogs{}
	f := w.fleet(cfg)

	w.market(&clock, now, btcE8, 6)
	if e := tickUnit(t, f, v); e.Status != StatusTraded {
		t.Fatalf("buy: %+v", e)
	}
	// The owner updates the settings (a shorter cooldown); the first tick under them sells half.
	w.hire(v, strings.Replace(tdExitDoc(tWBTC, exit), `"cooldownHours":12`, `"cooldownHours":6`, 1))
	w.market(&clock, now.Add(time.Hour), 56_000e8, 0)
	if e := tickUnit(t, f, v); e.Status != StatusTraded || len(w.c.Sent) != 2 {
		t.Fatalf("sale: %+v", e)
	}
	f.Close()

	// The crash: the sale's audit record never reached the disk.
	dir := UnitDir(cfg.StateDir, 296, v, "trench-digger", tWBTC)
	auditPath := filepath.Join(dir, "audit.jsonl")
	lines := strings.Split(strings.TrimSpace(readFile(t, auditPath)), "\n")
	if err := os.WriteFile(auditPath, []byte(strings.Join(lines[:len(lines)-1], "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(readFile(t, filepath.Join(dir, "sends.jsonl")), w.c.Sent[1].Hash().Hex()) {
		t.Fatal("the sale is not in the send log")
	}

	// Restart, still above the line for several ticks: the exit is finished and nothing more is sold.
	f2 := w.fleet(cfg)
	for i := range 3 {
		w.market(&clock, now.Add(time.Duration(2+i)*time.Hour), 56_000e8, 0)
		e := tickUnit(t, f2, v)
		if e.Status != StatusHeld || e.Reason != string(trenchdigger.CodeFinished) || len(w.c.Sent) != 2 {
			t.Fatalf("tick %d after restart: %+v, %d sent", i, e, len(w.c.Sent))
		}
	}
}
