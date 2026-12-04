package rangeorder

import (
	"context"
	"errors"
	"math/big"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// placeErr places through the manager and returns its error, for sends that do not confirm.
func (e *env) placeErr(side Side, amount *big.Int) (*Order, *Hold, error) {
	return e.m.Place(context.Background(), Intent{Side: side, AmountIn: amount, DecisionSequence: 41, Episode: "ep1"},
		e.market(), nil)
}

// TestOpenTimeoutThenMined: the open mined but the receipt wait timed out. The order is tracked as submitted, the
// next poll adopts the position from the receipt, the monitor stays current, and the placed report is signed.
func TestOpenTimeoutThenMined(t *testing.T) {
	e := newEnv(t)
	e.start()
	snd := e.m.Sender.(*fakeSender)
	snd.lost = true
	o, h, err := e.placeErr(SideBuy, usd6(50))
	if err == nil || h != nil || o.State != StateSubmitted || o.OpenNonce == nil || o.Plan == nil {
		t.Fatalf("lost receipt: %+v %+v %v", o, h, err)
	}
	snd.lost = false
	e.c.advance(5*time.Second, 2)
	e.poll(nil) // must not fail: the open is resolved from its receipt
	got := e.m.Orders()
	if len(got) != 1 || got[0].State != StateResting || got[0].PositionID == nil || got[0].Plan != nil {
		t.Fatalf("after poll %+v", got)
	}
	placed, ok := e.last(EventPlaced)
	if !ok || placed.Plan == nil {
		t.Fatal("placed event without its plan")
	}
	if kind, _, err := ReportPayload(placed, e.m.Grants[0], 0); err != nil || kind != report.KindOrderPlaced {
		t.Fatalf("placed report %s %v", kind, err)
	}
	// The monitor is current, so the other side can place, and this side holds.
	if _, h := e.place(SideBuy, usd6(50)); h == nil || h.Reason != HoldOrderResting {
		t.Fatalf("same side: %+v", h)
	}
	if _, h := e.place(SideSell, big.NewInt(2e16)); h != nil {
		t.Fatalf("other side: %+v", h)
	}
	if n := e.m.data.Reposts["buy|ep1"]; n != 1 {
		t.Fatalf("episode placements %d", n)
	}
}

// TestOpenStuckThenMined: the open stays pending far longer than any timeout. It is never failed for its age: it
// keeps its side occupied and its notional counted, and it is adopted once it mines, with the time limit counted
// from the mined open. A restart while it is pending finds it through the event scan.
func TestOpenStuckThenMined(t *testing.T) {
	e := newEnv(t)
	e.start()
	snd := e.m.Sender.(*fakeSender)
	snd.stuck = true
	if _, _, err := e.placeErr(SideBuy, usd6(50)); err == nil {
		t.Fatal("stuck send reported success")
	}
	snd.stuck = false
	for i := 0; i < 4; i++ {
		e.c.advance(time.Hour, 1800)
		e.beat()
		e.poll(nil)
		if got := e.m.Orders()[0]; got.State != StateSubmitted {
			t.Fatalf("after %d h: %s", i+1, got.State)
		}
		if _, h := e.place(SideBuy, usd6(50)); h == nil || h.Reason != HoldOrderResting {
			t.Fatalf("pending open must keep its side: %+v", h)
		}
	}
	if u := e.m.openNotional(); u.Cmp(usd6(50)) != 0 {
		t.Fatalf("pending notional %s", u)
	}
	e.c.minePending()
	minedAt := e.c.clock()
	// A restart sees it through PositionOpened and matches it by transaction hash.
	m2 := e.manager(e.store)
	if err := m2.Rebuild(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := m2.Orders()[0]
	if got.State != StateResting || got.Adopted || got.DecisionSequence != 41 || !got.CancelAt.Equal(minedAt.Add(24*time.Hour)) {
		t.Fatalf("after mining %+v", got)
	}
	if placed, ok := e.last(EventPlaced); !ok || placed.Plan == nil || placed.Order.PositionID == nil {
		t.Fatal("no placed event with plan after the pending open mined")
	}
}

// TestOpenStuckThenPolledAfterMining covers the same pending open settled by Poll instead of a restart.
func TestOpenStuckThenPolledAfterMining(t *testing.T) {
	e := newEnv(t)
	e.start()
	snd := e.m.Sender.(*fakeSender)
	snd.stuck = true
	e.placeErr(SideBuy, usd6(50))
	snd.stuck = false
	e.c.advance(3*time.Hour, 5400)
	e.beat()
	e.poll(nil)
	e.c.minePending()
	e.poll(nil)
	if got := e.m.Orders()[0]; got.State != StateResting || got.PositionID == nil {
		t.Fatalf("%+v", got)
	}
}

// TestOpenReplacedOrReverted: only the chain fails a pending open. A nonce spent by another transaction fails it as
// replaced; a mined revert fails it as reverted. Either frees the side.
func TestOpenReplacedOrReverted(t *testing.T) {
	e := newEnv(t)
	e.start()
	snd := e.m.Sender.(*fakeSender)
	snd.stuck = true
	e.placeErr(SideBuy, usd6(50))
	snd.stuck = false
	e.c.replacePending()
	e.poll(nil)
	if got := e.m.Orders()[0]; got.State != StateFailed || got.FailReason != "replaced" {
		t.Fatalf("replaced: %+v", got)
	}
	if !slices.Contains(e.kinds(), EventFailed) {
		t.Fatal("no failed event")
	}

	e2 := newEnv(t)
	e2.start()
	snd2 := e2.m.Sender.(*fakeSender)
	snd2.stuck = true
	e2.placeErr(SideBuy, usd6(50))
	snd2.stuck = false
	e2.c.grants["1"].Revoked = true // the open reverts when it finally mines
	e2.c.minePending()
	e2.poll(nil)
	if got := e2.m.Orders()[0]; got.State != StateFailed || got.FailReason != "reverted" {
		t.Fatalf("reverted: %+v", got)
	}
}

// TestKeeperTransportFailureWithholdsHeartbeat: a simulation or send that fails for any reason but a contract revert
// fails the pass, so no heartbeat is published and runners hold new orders (R36).
func TestKeeperTransportFailureWithholdsHeartbeat(t *testing.T) {
	e := newEnv(t)
	e.start()
	buy, _ := e.place(SideBuy, usd6(50))
	k, published := newKeeper(e, false)
	ks := k.Sender.(*fakeSender)
	ks.simErr = errors.New("dial tcp: connection refused")
	if _, err := k.Pass(context.Background()); err == nil || len(*published) != 0 {
		t.Fatalf("transport failure published a heartbeat: %v %d", err, len(*published))
	}
	// A revert (the order is young, so unwind reverts) is "not eligible" and the pass still succeeds.
	ks.simErr = nil
	if res, err := k.Pass(context.Background()); err != nil || len(*published) != 1 || res.Unwound != 0 {
		t.Fatalf("revert path: %+v %v", res, err)
	}
	// A send that gets no answer also withholds the heartbeat.
	e.c.setPoolTick(poolV3, buy.TickLower-20)
	ks.lost = true
	if _, err := k.Pass(context.Background()); err == nil || len(*published) != 1 {
		t.Fatalf("lost send published: %v %d", err, len(*published))
	}
	// The runner then holds: the heartbeat it has is from before the failures and goes stale.
	e.hb.set((*published)[0])
	e.c.advance(61*time.Second, 30)
	e.poll(nil)
	if _, h := e.place(SideSell, big.NewInt(2e16)); h == nil || h.Reason != HoldKeeperDown {
		t.Fatalf("runner: %+v", h)
	}
}

func TestKeeperMustNotBeOperator(t *testing.T) {
	e := newEnv(t)
	e.m.Keeper = operator
	if err := e.m.Rebuild(context.Background()); err == nil || !strings.Contains(err.Error(), "keeper") {
		t.Fatalf("operator as keeper: %v", err)
	}
}

// TestFeesNotDoubleCounted: a separate collectFees, then the keeper closes the order. The close's fee report carries
// only the close's fees, and the order's totals count each FeesCollected once, also after the catch-up rescan.
func TestFeesNotDoubleCounted(t *testing.T) {
	e := newEnv(t)
	e.c.feeAccrual = big.NewInt(1_000_000) // $1 of USDC per collect, above the dust threshold
	e.start()
	o, _ := e.place(SideBuy, usd6(50))
	e.c.advance(13*time.Hour, 23400) // past TTL/2
	e.beat()
	e.poll(nil)
	collect, ok := e.last(EventFees)
	if !ok || collect.During != "collect" || collect.QuoteFees.Cmp(big.NewInt(1_000_000)) != 0 {
		t.Fatalf("collect event %+v", collect)
	}
	// The keeper collects the crossed order while the runner is away; the runner catches up from events.
	e.c.setPoolTick(poolV3, o.TickLower-20)
	k, _ := newKeeper(e, false)
	if res, err := k.Pass(context.Background()); err != nil || res.Collected != 1 {
		t.Fatalf("keeper %+v %v", res, err)
	}
	e.poll(nil)
	got := e.m.Orders()[0]
	if got.State != StateUnwound || got.QuoteFees.Cmp(big.NewInt(2_000_000)) != 0 || len(got.FeeTxs) != 2 {
		t.Fatalf("totals %s over %d txs, want 2000000 over 2: %+v", got.QuoteFees, len(got.FeeTxs), got)
	}
	closeFees, _ := e.last(EventFees)
	if closeFees.During != "close" {
		t.Fatalf("last fees event %+v", closeFees)
	}
	_, payload, err := ReportPayload(closeFees, e.m.Grants[0], 0)
	if err != nil || !strings.Contains(string(payload), `"quoteFees":"1000000"`) || !strings.Contains(string(payload), `"during":"close"`) {
		t.Fatalf("close fee report %s %v", payload, err)
	}
	_, payload, _ = ReportPayload(collect, e.m.Grants[0], 0)
	if !strings.Contains(string(payload), `"quoteFees":"1000000"`) || !strings.Contains(string(payload), `"during":"collect"`) {
		t.Fatalf("collect fee report %s", payload)
	}
	// A full rebuild from a lost state file counts both collects once.
	m2 := e.manager(&MemStore{})
	if err := m2.Rebuild(context.Background()); err != nil {
		t.Fatal(err)
	}
	if fees := m2.Orders()[0].QuoteFees; fees.Cmp(big.NewInt(2_000_000)) != 0 {
		t.Fatalf("rebuilt totals %s", fees)
	}
}
