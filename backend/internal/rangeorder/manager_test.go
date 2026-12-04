package rangeorder

import (
	"crypto/ecdsa"

	"context"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"math/big"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

func TestPlaceFillCollect(t *testing.T) {
	e := newEnv(t)
	e.start()
	o, h := e.place(SideBuy, usd6(50))
	if h != nil {
		t.Fatalf("hold %+v", h)
	}
	if o.State != StateResting || o.PositionID == nil || o.DecisionSequence != 41 {
		t.Fatalf("order %+v", o)
	}
	placed, _ := e.last(EventPlaced)
	kind, payload, err := ReportPayload(placed, e.m.Grants[0], e.m.Params.CollectWithin.D())
	if err != nil || kind != report.KindOrderPlaced {
		t.Fatalf("placed payload %s %v", kind, err)
	}
	if err := report.ValidatePayload(kind, payload); err != nil {
		t.Fatal(err)
	}

	// The price dips into the band: in-band, nothing closes.
	e.c.advance(time.Minute, 30)
	e.c.setPoolTick(poolV3, (o.TickLower+o.TickUpper)/2)
	e.poll(nil)
	if got := e.m.Orders()[0]; got.State != StateInBand || got.FillBps != 5000 {
		t.Fatalf("in band: %+v", got)
	}
	// Through the band: the next poll collects it as the operator.
	e.c.advance(2*time.Second, 1)
	e.c.setPoolTick(poolV3, o.TickLower-20)
	e.poll(nil)
	got := e.m.Orders()[0]
	if got.State != StateFilled || got.ClosedBy != "operator" || got.FillBps != 10_000 || got.AssetFees == nil {
		t.Fatalf("filled: %+v", got)
	}
	if !slices.Contains(e.c.calls, "closePosition:"+operator.Hex()) {
		t.Fatalf("calls %v", e.c.calls)
	}
	want := []EventKind{EventPlaced, EventInBand, EventCrossed, EventFees, EventFilled}
	if !slices.Equal(e.kinds(), want) {
		t.Fatalf("events %v, want %v", e.kinds(), want)
	}
	filled, _ := e.last(EventFilled)
	kind, payload, err = ReportPayload(filled, e.m.Grants[0], e.m.Params.CollectWithin.D())
	if err != nil || kind != report.KindOrderFilled || !strings.Contains(string(payload), `"slaMet":true`) ||
		!strings.Contains(string(payload), `"closedBy":"operator"`) {
		t.Fatalf("filled payload %s %s %v", kind, payload, err)
	}
	fees, _ := e.last(EventFees)
	if kind, _, err = ReportPayload(fees, e.m.Grants[0], 0); err != nil || kind != report.KindFeesCollected {
		t.Fatalf("fees payload %s %v", kind, err)
	}
	line, err := JournalLine(filled, Tokens{Asset: "ETH", Quote: "USDC", AssetDecimals: 18, QuoteDecimals: 6}, 0)
	if err != nil || !strings.HasPrefix(line, "Filled: bought 0.0168 ETH for 50 USDC at an average of $2,975.") {
		t.Fatalf("journal %q %v", line, err)
	}
}

func TestTTLCancelPartial(t *testing.T) {
	e := newEnv(t)
	e.start()
	o, h := e.place(SideBuy, usd6(50))
	if h != nil {
		t.Fatal(h)
	}
	e.c.setPoolTick(poolV3, (o.TickLower+o.TickUpper)/2)
	e.c.advance(24*time.Hour, 43200)
	e.beat()
	e.poll(nil)
	got := e.m.Orders()[0]
	if got.State != StatePartial || got.CloseReason != "ttl" || got.CloseBy != RuleTTL || got.FillBps != 5000 {
		t.Fatalf("%+v", got)
	}
	ev, _ := e.last(EventCancelled)
	kind, payload, err := ReportPayload(ev, e.m.Grants[0], 0)
	if err != nil || kind != report.KindOrderCancelled || !strings.Contains(string(payload), `"reason":"ttl","decidedBy":"R33","fillBps":5000`) {
		t.Fatalf("%s %s %v", kind, payload, err)
	}
	line, _ := JournalLine(ev, Tokens{Asset: "ETH", Quote: "USDC", AssetDecimals: 18, QuoteDecimals: 6}, 0)
	if line != "Cancelled after 24 hours with 50% filled. The unfilled part is back in your vault." {
		t.Fatalf("journal %q", line)
	}
	// No chasing: the same lean re-posts only on a later tick, and only up to the episode limit.
	_, h, _ = e.m.Place(context.Background(), Intent{Side: SideBuy, AmountIn: usd6(50), DecisionSequence: 42, Episode: "ep1"},
		Market{Now: got.ClosedAt, AssetUsdE8: e8(3000), QuoteUsdE8: e8(1), OracleRoundID: big.NewInt(1),
			OracleUpdatedAt: got.ClosedAt, RefPriceE8: e8(3000), GasTokenUsdE8: e8(3000)}, nil)
	if h == nil || h.Reason != HoldRepostLimit {
		t.Fatalf("same-tick repost: %+v", h)
	}
}

func TestSideBlockCancelsRestingOrder(t *testing.T) {
	e := newEnv(t)
	e.start()
	if _, h := e.place(SideBuy, usd6(50)); h != nil {
		t.Fatal(h)
	}
	e.c.advance(time.Minute, 30)
	e.poll(Blocks{SideBuy: {Kind: BlockRule, By: "R2"}})
	got := e.m.Orders()[0]
	if got.State != StateCancelled || got.CloseReason != "rule-block" || got.CloseBy != "R2" {
		t.Fatalf("%+v", got)
	}
	ev, _ := e.last(EventCancelled)
	line, _ := JournalLine(ev, Tokens{Asset: "ETH", Quote: "USDC", AssetDecimals: 18, QuoteDecimals: 6}, 0)
	if line != "Cancelled the resting buy order because rule R2 now blocks it. 0% had filled, and the rest is back in your vault." {
		t.Fatalf("%q", line)
	}
	// A parked Farmhand closes orders but never sells what it holds.
	e2 := newEnv(t)
	e2.start()
	e2.place(SideSell, big.NewInt(2e16))
	e2.c.advance(time.Minute, 30)
	e2.poll(Blocks{SideSell: {Kind: BlockParked, By: "PARKED"}})
	if got := e2.m.Orders()[0]; got.State != StateCancelled || got.CloseReason != "parked" {
		t.Fatalf("%+v", got)
	}
	for _, c := range e2.c.calls {
		if !strings.HasPrefix(c, "openPosition") && !strings.HasPrefix(c, "closePosition") {
			t.Fatalf("unexpected call %s", c)
		}
	}
}

func TestKeeperHeartbeatGatesPlacement(t *testing.T) {
	e := newEnv(t)
	e.start()
	e.c.advance(61*time.Second, 30) // heartbeat now older than 2K = 60 s
	e.poll(nil)
	_, h := e.place(SideBuy, usd6(50))
	if h == nil || h.Reason != HoldKeeperDown || h.HeartbeatAgeS != 61 {
		t.Fatalf("stale heartbeat: %+v", h)
	}
	// A heartbeat signed by another key does not count.
	other, _ := SignHeartbeat(Heartbeat{ChainID: 8453, Keeper: operatorKeyAddr(t), IssuedAt: e.c.clock().Unix()}, operatorKey(t))
	e.hb.set(other)
	if _, h = e.place(SideBuy, usd6(50)); h == nil || h.Reason != HoldKeeperDown || h.HeartbeatAgeS != -1 {
		t.Fatalf("foreign heartbeat: %+v", h)
	}
	// A dry-run keeper collects nothing, so it counts as down.
	dry, _ := SignHeartbeat(Heartbeat{ChainID: 8453, Keeper: e.m.Keeper, IssuedAt: e.c.clock().Unix(), DryRun: true}, e.keeperKey)
	e.hb.set(dry)
	if _, h = e.place(SideBuy, usd6(50)); h == nil || h.Reason != HoldKeeperDown {
		t.Fatalf("dry-run keeper: %+v", h)
	}
	e.beat()
	if _, h = e.place(SideBuy, usd6(50)); h != nil {
		t.Fatalf("fresh heartbeat: %+v", h)
	}
	if n := strings.Count(strings.Join(e.c.calls, ","), "openPosition"); n != 1 {
		t.Fatalf("%d opens sent; holds must send nothing", n)
	}
}

func TestRestartRebuildsFromChain(t *testing.T) {
	e := newEnv(t)
	e.start()
	o, _ := e.place(SideBuy, usd6(50))

	// The state file is lost: a new manager adopts the open order from PositionOpened.
	fresh := &MemStore{}
	m2 := e.manager(fresh)
	if err := m2.Rebuild(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := m2.Orders()
	if len(got) != 1 || !got[0].Adopted || got[0].State != StateResting || got[0].PositionID.Cmp(o.PositionID) != 0 ||
		got[0].CancelAt.Sub(got[0].OpenedAt) != 24*time.Hour {
		t.Fatalf("adopted %+v", got)
	}
	// One resting order per side still holds after the restart.
	e.m = m2
	if _, h := e.place(SideBuy, usd6(50)); h == nil || h.Reason != HoldOrderResting {
		t.Fatalf("after restart: %+v", h)
	}

	// While the runner is down the keeper collects the crossed order; local state still says resting.
	e.c.setPoolTick(poolV3, o.TickLower-20)
	keeper := e.c.sender(e.m.Keeper, e.pools())
	data, _ := e.c.CloseCrossedCall(o.PositionID)
	if r, err := keeper.Send(context.Background(), e.c.vault, data, 0); err != nil || !r.Success {
		t.Fatalf("keeper close %v %+v", err, r)
	}
	m3 := e.manager(e.store) // the original store, which says resting
	if err := m3.Rebuild(context.Background()); err != nil {
		t.Fatal(err)
	}
	got = m3.Orders()
	if got[0].State != StateUnwound || got[0].ClosedBy != "keeper" || got[0].FillBps != 10_000 {
		t.Fatalf("after keeper close %+v", got[0])
	}
	ev, _ := e.last(EventUnwound)
	if kind, payload, err := ReportPayload(ev, e.m.Grants[0], time.Minute); err != nil || kind != report.KindOrderFilled ||
		!strings.Contains(string(payload), `"closedBy":"keeper"`) {
		t.Fatalf("%s %s %v", kind, payload, err)
	}
}

func TestRPCDownHoldsPlacement(t *testing.T) {
	e := newEnv(t)
	e.c.down = true
	if err := e.m.Rebuild(context.Background()); err == nil {
		t.Fatal("rebuild succeeded with the RPC down")
	}
	e.c.down = false
	if _, h := e.place(SideBuy, usd6(50)); h == nil || h.Reason != HoldWaitingForChain {
		t.Fatalf("not rebuilt: %+v", h)
	}
	e.start()
	if _, h := e.place(SideBuy, usd6(50)); h != nil {
		t.Fatal(h)
	}
	// A failed poll leaves the monitor stale, so new placements wait.
	e.c.down = true
	if err := e.m.Poll(context.Background(), PollInput{}); err == nil {
		t.Fatal("poll succeeded with the RPC down")
	}
	e.c.down = false
	e.c.advance(2*time.Minute, 60)
	e.beat()
	if _, h := e.place(SideSell, big.NewInt(2e16)); h == nil || h.Reason != HoldWaitingForChain {
		t.Fatalf("stale monitor: %+v", h)
	}
	if u := e.m.UnwatchedExposureUsdE6(); u.Cmp(usd6(50)) != 0 {
		t.Fatalf("unwatched exposure %s", u)
	}
}

func TestSimulationFailureHolds(t *testing.T) {
	e := newEnv(t)
	e.start()
	e.c.simReverts["openPosition"] = errDown
	if _, h := e.place(SideBuy, usd6(50)); h == nil || h.Reason != HoldSimulationFailed || h.DecidedBy != StageFinal {
		t.Fatalf("%+v", h)
	}
	if len(e.c.calls) != 0 {
		t.Fatalf("sent %v after a failed simulation", e.c.calls)
	}
}

func TestDailyGasBudgetReservesExits(t *testing.T) {
	e := newEnv(t)
	e.m.Params.DailyGasBudgetUsdE6 = 40_000 // $0.04: one open plus one close fits, a second open with two closes does not
	e.start()
	if _, h := e.place(SideBuy, usd6(50)); h != nil {
		t.Fatal(h)
	}
	if sp := e.m.data.Gas.SpentToday(e.c.clock()); sp.Sign() <= 0 {
		t.Fatal("open gas not recorded")
	}
	if _, h := e.place(SideSell, big.NewInt(2e16)); h == nil || h.Reason != HoldOperatorGasLow {
		t.Fatalf("%+v", h)
	}
	var l GasLedger
	l.Add(t0, usd6(1))
	if l.SpentToday(t0.Add(24*time.Hour)).Sign() != 0 {
		t.Fatal("gas ledger did not reset on a new UTC day")
	}
}

func TestDryRunNeverSends(t *testing.T) {
	e := newEnv(t)
	e.m.DryRun = true
	e.start()
	o, h := e.place(SideBuy, usd6(50))
	if h != nil || o.State != StatePlanned {
		t.Fatalf("%+v %+v", o, h)
	}
	if len(e.c.calls) != 0 {
		t.Fatalf("dry run sent %v", e.c.calls)
	}
	ev, _ := e.last(EventPlaced)
	if _, _, err := ReportPayload(ev, e.m.Grants[0], 0); err != ErrNoReport {
		t.Fatalf("dry run produced a report: %v", err)
	}
}

func TestFileStoreRoundTrip(t *testing.T) {
	path := t.TempDir() + "/ro.json"
	fs := FileStore{Path: path}
	d, err := fs.Load()
	if err != nil || len(d.Orders) != 0 {
		t.Fatal(err)
	}
	d.Orders["p1"] = &Order{PositionID: big.NewInt(1), GrantID: big.NewInt(1), State: StateResting, AmountIn: big.NewInt(5)}
	d.Gas.Add(t0, usd6(1))
	if err := fs.Save(d); err != nil {
		t.Fatal(err)
	}
	back, err := fs.Load()
	if err != nil || back.Orders["p1"].State != StateResting || back.Gas.SpentToday(t0).Cmp(usd6(1)) != 0 {
		t.Fatalf("%+v %v", back, err)
	}
}

func TestLifecycleTransitions(t *testing.T) {
	ok := [][2]State{{StatePlanned, StateSubmitted}, {StateSubmitted, StateResting}, {StateResting, StateInBand},
		{StateInBand, StateCrossed}, {StateCrossed, StateClosing}, {StateResting, StateExpired}, {StateExpired, StateClosing},
		{StateClosing, StateFilled}, {StateInBand, StateResting}, {StateCrossed, StateResting}, {StateResting, StateUnwound}}
	for _, p := range ok {
		if !CanTransition(p[0], p[1]) {
			t.Errorf("%s → %s refused", p[0], p[1])
		}
	}
	bad := [][2]State{{StateFilled, StateResting}, {StatePlanned, StateFilled}, {StateExpired, StateResting},
		{StateCancelled, StateClosing}, {StatePlanned, StateResting}}
	for _, p := range bad {
		if CanTransition(p[0], p[1]) {
			t.Errorf("%s → %s allowed", p[0], p[1])
		}
	}
}

// operatorKey is anvil's public development account 1. It protects nothing.
func operatorKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	k, err := crypto.HexToECDSA("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d")
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func operatorKeyAddr(t *testing.T) common.Address {
	return crypto.PubkeyToAddress(operatorKey(t).PublicKey)
}

// TestCloseRetriedAfterFailure checks the collect-on-cross loop: a failed close is retried on the next pass with a
// higher attempt count, and the SLA breach is counted once.
func TestCloseRetriedAfterFailure(t *testing.T) {
	e := newEnv(t)
	e.start()
	o, _ := e.place(SideBuy, usd6(50))
	e.c.setPoolTick(poolV3, o.TickLower-20)
	snd := e.m.Sender.(*fakeSender)
	snd.fail = true
	if err := e.m.Poll(context.Background(), PollInput{}); err == nil {
		t.Fatal("failed close not reported")
	}
	got := e.m.Orders()[0]
	if got.State != StateClosing || got.CloseAttempts != 1 || !got.SeenCrossed {
		t.Fatalf("after failure %+v", got)
	}
	snd.fail = false
	e.c.advance(11*time.Minute, 330) // past the 10-minute collect target
	e.poll(nil)
	got = e.m.Orders()[0]
	if got.State != StateFilled || got.CloseAttempts != 2 || !got.SLABreached || e.m.data.SLABreaches != 1 {
		t.Fatalf("after retry %+v", got)
	}
	if !slices.Contains(e.kinds(), EventSLABreach) {
		t.Fatalf("events %v", e.kinds())
	}
	ev, _ := e.last(EventFilled)
	if _, payload, err := ReportPayload(ev, e.m.Grants[0], e.m.Params.CollectWithin.D()); err != nil ||
		!strings.Contains(string(payload), `"slaMet":false`) {
		t.Fatalf("%s %v", payload, err)
	}
}
