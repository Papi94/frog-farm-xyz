package rangeorder

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// EventKind names a lifecycle event the Manager emits for the journal and signed reports.
type EventKind string

const (
	EventPlaced      EventKind = "placed"
	EventInBand      EventKind = "in-band"
	EventCrossed     EventKind = "crossed"
	EventFilled      EventKind = "filled"
	EventCancelled   EventKind = "cancelled" // includes partial fills closed by TTL or a rule
	EventReversed    EventKind = "reversed"
	EventUnwound     EventKind = "unwound"
	EventOwnerClosed EventKind = "owner-closed"
	EventFailed      EventKind = "failed"
	EventFees        EventKind = "fees-collected"
	EventSLABreach   EventKind = "sla-breach"
	EventHold        EventKind = "hold"
)

// Event is one thing that happened to an order, or a refusal to place one. Order is a copy.
type Event struct {
	Kind   EventKind
	Order  Order
	Plan   *Plan
	Hold   *Hold
	TxHash common.Hash
	// During is close or collect for fee events, and AssetFees and QuoteFees are that one transaction's fees.
	During               string
	AssetFees, QuoteFees *big.Int
	DryRun               bool
}

// Sink receives events. It must not block; the reporter and the journal read from it.
type Sink interface {
	Emit(Event)
}

// SinkFunc adapts a function.
type SinkFunc func(Event)

// Emit calls f.
func (f SinkFunc) Emit(e Event) { f(e) }

// Manager places and manages one Farmhand's range orders.
type Manager struct {
	Params  Params
	ChainID uint64
	Vault   PositionVault
	Pools   PoolReader
	// Sender submits as the operator. In a dry run it is only used for simulation.
	Sender TxSender
	Grants []GrantConfig
	// Keeper is the keeper's address: its heartbeat is verified against it, and closes it sends are journalled as
	// collected by the keeper.
	Keeper     common.Address
	Heartbeat  HeartbeatSource
	Store      Store
	Session    Session
	StartBlock uint64
	Sink       Sink
	Now        func() time.Time
	DryRun     bool

	mu       sync.Mutex
	loaded   bool
	data     StoreData
	synced   bool
	lastPoll time.Time
	grants   map[string]GrantConfig
}

func (m *Manager) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

func (m *Manager) emit(e Event) {
	e.DryRun = e.DryRun || m.DryRun
	if m.Sink != nil {
		m.Sink.Emit(e)
	}
}

func (m *Manager) init() error {
	if m.loaded {
		return nil
	}
	if err := m.Params.Validate(); err != nil {
		return err
	}
	if m.Vault == nil || m.Pools == nil || m.Sender == nil || m.Store == nil {
		return errors.New("range-order manager needs a vault, pools, sender, and store")
	}
	if m.Keeper != (common.Address{}) && m.Keeper == m.Sender.From() {
		return errors.New("the keeper must use its own gas-only key, not the operator's: its heartbeat stands for an independent collector")
	}
	m.grants = map[string]GrantConfig{}
	for _, g := range m.Grants {
		if err := g.Validate(); err != nil {
			return err
		}
		m.grants[g.GrantID.String()] = g
	}
	d, err := m.Store.Load()
	if err != nil {
		return err
	}
	d.normalize()
	m.data, m.loaded = d, true
	return nil
}

func (m *Manager) save() error { return m.Store.Save(m.data) }

func (m *Manager) grantIDs() []*big.Int {
	out := make([]*big.Int, 0, len(m.Grants))
	for _, g := range m.Grants {
		out = append(out, g.GrantID)
	}
	return out
}

// Synced reports whether the order book was rebuilt from chain since the last failure.
func (m *Manager) Synced() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.synced
}

// Orders returns copies of the tracked orders, open ones first, by grant and position.
func (m *Manager) Orders() []Order {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Order, 0, len(m.data.Orders))
	for _, o := range m.data.Orders {
		out = append(out, *o)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].State.Terminal() != out[j].State.Terminal() {
			return !out[i].State.Terminal()
		}
		return out[i].Key() < out[j].Key()
	})
	return out
}

// UnwatchedExposureUsdE6 is the mint-time notional of open orders when the monitor's last good poll is older than
// MonitorStaleAfter, and zero otherwise.
func (m *Manager) UnwatchedExposureUsdE6() *big.Int {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.lastPoll.IsZero() && m.now().Sub(m.lastPoll) <= m.Params.MonitorStaleAfter.D() {
		return new(big.Int)
	}
	return m.openNotional()
}

func (m *Manager) openNotional() *big.Int {
	sum := new(big.Int)
	for _, o := range m.data.Orders {
		if !o.State.Terminal() && o.NotionalE6 != nil {
			sum.Add(sum, o.NotionalE6)
		}
	}
	return sum
}

func (m *Manager) openOrders() []*Order {
	var out []*Order
	for _, o := range m.data.Orders {
		if !o.State.Terminal() {
			out = append(out, o)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key() < out[j].Key() })
	return out
}

// grantInfo caches one poll's grant reads.
type grantInfo struct {
	cfg   GrantConfig
	grant PositionGrant
}

func (m *Manager) readGrant(ctx context.Context, cache map[string]*grantInfo, id *big.Int) (*grantInfo, error) {
	if gi, ok := cache[id.String()]; ok {
		return gi, nil
	}
	cfg, ok := m.grants[id.String()]
	if !ok {
		return nil, fmt.Errorf("grant %s is not configured", id)
	}
	g, err := m.Vault.PositionGrant(ctx, id)
	if err != nil {
		return nil, err
	}
	gi := &grantInfo{cfg: cfg, grant: g}
	cache[id.String()] = gi
	return gi, nil
}

// Rebuild re-derives every order from chain: PositionOpened minus PositionClosed for the configured grants since
// StartBlock, each open position's status, and the pool tick. Local state only adds what the chain lacks. An order
// that local state calls open but the chain shows closed is finalized from its PositionClosed event; a position
// the chain shows open without a local record is adopted. Until Rebuild succeeds, Place holds with
// waiting-for-chain.
func (m *Manager) Rebuild(ctx context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.init(); err != nil {
		return err
	}
	m.synced = false
	now := m.now()
	latest, err := m.Vault.LatestBlock(ctx)
	if err != nil {
		return fmt.Errorf("rebuild: head: %w", err)
	}
	ev, err := m.Vault.Events(ctx, m.StartBlock, latest, m.grantIDs())
	if err != nil {
		return fmt.Errorf("rebuild: events: %w", err)
	}
	closed := map[string]PositionClosed{}
	for _, c := range ev.Closed {
		closed[c.PositionID.String()] = c
	}
	fees := feesByPosition(ev.Fees)
	cache := map[string]*grantInfo{}
	seen := map[string]bool{}
	for _, op := range ev.Opened {
		gi, err := m.readGrant(ctx, cache, op.GrantID)
		if err != nil {
			return fmt.Errorf("rebuild: %w", err)
		}
		if op.Operator != m.Sender.From() {
			continue // another operator's position on a shared grant id is not ours to manage
		}
		key := "p" + op.PositionID.String()
		seen[key] = true
		o := m.data.Orders[key]
		if o == nil {
			// A submitted order learns its position id from its opening transaction.
			for k, lo := range m.data.Orders {
				if lo.PositionID == nil && lo.OpenTx == op.TxHash {
					o = lo
					delete(m.data.Orders, k)
					break
				}
			}
		}
		wasSubmitted := o != nil && o.PositionID == nil
		if o == nil {
			o = m.adopt(op, gi)
		} else {
			m.applyOpened(o, op, gi)
		}
		m.data.Orders[key] = o
		if wasSubmitted {
			m.startClock(o, op, gi)
			m.notePlaced(o, op)
		}
		if c, ok := closed[op.PositionID.String()]; ok {
			if !o.State.Terminal() {
				m.finalize(o, c, fees[op.PositionID.String()], gi, !o.Adopted)
			}
			continue
		}
		if o.State.Terminal() {
			// Local state says closed but the chain has no close: the chain wins and the order is open again.
			o.State = StateResting
		}
		if err := m.observe(ctx, o, gi, latest, now); err != nil {
			return fmt.Errorf("rebuild: %w", err)
		}
	}
	// Local orders the scan did not explain. Iterate over a snapshot: resolving a submitted order can re-key it.
	keys := make([]string, 0, len(m.data.Orders))
	for key := range m.data.Orders {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		o := m.data.Orders[key]
		if o == nil || seen[key] || o.State.Terminal() {
			continue
		}
		if o.PositionID != nil {
			return fmt.Errorf("rebuild: position %s is open locally but has no PositionOpened since block %d; check startBlock", o.PositionID, m.StartBlock)
		}
		if err := m.resolveSubmitted(ctx, o, cache, now); err != nil {
			return fmt.Errorf("rebuild: %w", err)
		}
	}
	m.prune(now)
	m.synced = true
	m.lastPoll = now
	return m.save()
}

// resolveSubmitted settles an order whose open was sent but whose position is not known yet. Time alone never ends
// it: while its transaction is pending the order keeps its side occupied and counts toward open notional. Only the
// chain settles it: a successful receipt adopts the position from its PositionOpened, a reverted receipt fails it,
// and a nonce that another transaction used (a drop or a replacement, confirmed by a second receipt read) fails it.
func (m *Manager) resolveSubmitted(ctx context.Context, o *Order, cache map[string]*grantInfo, now time.Time) error {
	if o.OpenTx == (common.Hash{}) {
		o.State = StateFailed // never broadcast
		return nil
	}
	r, found, err := m.Sender.Receipt(ctx, o.OpenTx)
	if err != nil {
		return err
	}
	if !found {
		if o.OpenNonce == nil {
			return nil // without the nonce a drop cannot be proven; keep waiting
		}
		n, err := m.Sender.ConfirmedNonce(ctx)
		if err != nil {
			return err
		}
		if n <= *o.OpenNonce {
			return nil // still pending
		}
		// The nonce is used. Read the receipt again in case the open itself mined between the two reads.
		if r, found, err = m.Sender.Receipt(ctx, o.OpenTx); err != nil {
			return err
		}
		if !found {
			o.State, o.FailReason = StateFailed, "replaced"
			m.emit(Event{Kind: EventFailed, Order: *o, TxHash: o.OpenTx})
			return nil
		}
	}
	if !r.Success {
		o.State, o.FailReason = StateFailed, "reverted"
		m.emit(Event{Kind: EventFailed, Order: *o, TxHash: o.OpenTx})
		return nil
	}
	return m.adoptFromReceipt(ctx, o, r, cache, now)
}

// adoptFromReceipt turns a submitted order into an open one from its mined receipt's PositionOpened.
func (m *Manager) adoptFromReceipt(ctx context.Context, o *Order, r Receipt, cache map[string]*grantInfo, now time.Time) error {
	ev, err := m.Vault.ParseReceipt(r.Logs)
	if err != nil {
		return err
	}
	var op *PositionOpened
	for i := range ev.Opened {
		if ev.Opened[i].GrantID.Cmp(o.GrantID) == 0 && ev.Opened[i].Operator == m.Sender.From() {
			op = &ev.Opened[i]
		}
	}
	if op == nil {
		// A successful openPosition always emits PositionOpened, so this transaction opened nothing.
		o.State, o.FailReason = StateFailed, "no-position"
		m.emit(Event{Kind: EventFailed, Order: *o, TxHash: o.OpenTx})
		return nil
	}
	gi, err := m.readGrant(ctx, cache, o.GrantID)
	if err != nil {
		return err
	}
	if op.Block == 0 {
		op.Block = r.Block
	}
	if op.BlockTime == 0 {
		op.BlockTime = uint64(now.Unix())
	}
	oldKey := o.Key()
	m.applyOpened(o, *op, gi)
	m.startClock(o, *op, gi)
	delete(m.data.Orders, oldKey)
	m.data.Orders[o.Key()] = o
	m.notePlaced(o, *op)
	return m.observe(ctx, o, gi, r.Block, now)
}

// startClock counts a submitted order's time limit from the open that mined, which can be much later than the
// submission.
func (m *Manager) startClock(o *Order, op PositionOpened, gi *grantInfo) {
	if op.BlockTime > 0 {
		o.OpenedAt = time.Unix(int64(op.BlockTime), 0)
	}
	ttl := m.ttlFor(gi)
	if o.Plan != nil && o.Plan.TTL > 0 && o.Plan.TTL < ttl {
		ttl = o.Plan.TTL
	}
	o.CancelAt = o.OpenedAt.Add(ttl)
}

// notePlaced records a placement that the chain confirmed: it counts the lean episode's placements and emits the
// placed event with the plan saved at submission.
func (m *Manager) notePlaced(o *Order, op PositionOpened) {
	if o.Episode != "" {
		m.data.Reposts[repostKey(o.Side, o.Episode)]++
	}
	m.emit(Event{Kind: EventPlaced, Order: *o, Plan: o.Plan, TxHash: op.TxHash})
	o.Plan = nil
}

// ttlFor is the order time limit for a grant: the TTL parameter, capped by the grant's maxPositionAge.
func (m *Manager) ttlFor(gi *grantInfo) time.Duration {
	ttl := m.Params.TTL.D()
	if age := time.Duration(gi.grant.MaxPositionAge) * time.Second; age > 0 && age < ttl {
		ttl = age
	}
	return ttl
}

// adopt builds an order for a position found on chain without a local record.
func (m *Manager) adopt(op PositionOpened, gi *grantInfo) *Order {
	o := &Order{GrantID: op.GrantID, State: StateResting, Adopted: true}
	m.applyOpened(o, op, gi)
	opened := time.Unix(int64(op.BlockTime), 0)
	o.OpenedAt, o.CancelAt = opened, opened.Add(m.ttlFor(gi))
	return o
}

func (m *Manager) applyOpened(o *Order, op PositionOpened, gi *grantInfo) {
	o.PositionID, o.GrantID, o.Side = op.PositionID, op.GrantID, op.Side
	o.OpenTx, o.OpenedBlock = op.TxHash, op.Block
	o.TickLower, o.TickUpper, o.AmountIn, o.NotionalE6 = op.TickLower, op.TickUpper, op.AmountIn, op.ValueUsdE6
	a0 := gi.grant.AssetIsToken0()
	o.DepositIsToken0 = DepositIsToken0(op.Side, a0)
	lo, hi := AssetTick(op.TickLower, a0), AssetTick(op.TickUpper, a0)
	if lo > hi {
		lo, hi = hi, lo
	}
	o.BandLowE8 = PriceE8OfAssetTick(lo, gi.cfg.AssetDecimals, gi.cfg.QuoteDecimals)
	o.BandHighE8 = PriceE8OfAssetTick(hi, gi.cfg.AssetDecimals, gi.cfg.QuoteDecimals)
	if o.State == StatePlanned || o.State == StateSubmitted {
		o.State = StateResting
	}
	if o.OpenedAt.IsZero() && op.BlockTime > 0 {
		o.OpenedAt = time.Unix(int64(op.BlockTime), 0)
	}
}

// observe reads an open order's status and pool tick and moves it between resting, in-band, and crossed.
func (m *Manager) observe(ctx context.Context, o *Order, gi *grantInfo, block uint64, now time.Time) error {
	st, err := m.Vault.PositionStatus(ctx, o.PositionID)
	if err != nil {
		return err
	}
	pool, err := gi.cfg.PoolRead()
	if err != nil {
		return err
	}
	s0, err := m.Pools.Slot0(ctx, pool)
	if err != nil {
		return err
	}
	if o.AmountIn != nil && o.AmountIn.Sign() > 0 {
		left := st.Principal1
		if o.DepositIsToken0 {
			left = st.Principal0
		}
		if left != nil {
			used := new(big.Int).Sub(o.AmountIn, left)
			if used.Sign() < 0 {
				used.SetInt64(0)
			}
			bps := used.Mul(used, big.NewInt(10_000))
			bps.Quo(bps, o.AmountIn)
			if bps.Cmp(big.NewInt(10_000)) > 0 {
				bps.SetInt64(10_000)
			}
			o.FillBps = uint16(bps.Int64())
		}
	}
	cls := Classify(s0.Tick, o.TickLower, o.TickUpper, o.DepositIsToken0)
	if cls != StateCrossed && !o.SeenCrossed {
		o.LastUncrossedBlock = block
	}
	prev := o.State
	if prev == StateExpired {
		// The TTL close is pending; only a cross changes how it is reported.
		if cls == StateCrossed && !o.SeenCrossed {
			o.SeenCrossed, o.CrossedAt, o.CrossedAtBlock = true, now, block
		}
		return nil
	}
	if cls == prev {
		return nil
	}
	if err := o.to(cls); err != nil {
		return err
	}
	if prev == StateClosing {
		// An earlier close did not land. Re-classify so this pass decides again, and retry with a higher fee.
		if cls == StateCrossed && !o.SeenCrossed {
			o.SeenCrossed, o.CrossedAt, o.CrossedAtBlock = true, now, block
		}
		return nil
	}
	switch cls {
	case StateInBand:
		m.emit(Event{Kind: EventInBand, Order: *o})
	case StateCrossed:
		if !o.SeenCrossed {
			o.SeenCrossed, o.CrossedAt, o.CrossedAtBlock = true, now, block
		}
		m.emit(Event{Kind: EventCrossed, Order: *o})
	}
	return nil
}

// finalize records a PositionClosed (and its fees) and emits the matching events when emit is set.
func (m *Manager) finalize(o *Order, c PositionClosed, f []FeesCollected, gi *grantInfo, emit bool) {
	state, by := terminalFromClose(o, c, m.Sender.From(), m.Keeper)
	o.State, o.ClosedBy = state, by
	o.CloseTx, o.ClosedBlock, o.FillBps = c.TxHash, c.Block, c.FillBps
	o.AssetOut, o.QuoteOut = c.AssetOut, c.QuoteOut
	if c.BlockTime > 0 {
		o.ClosedAt = time.Unix(int64(c.BlockTime), 0)
	} else {
		o.ClosedAt = m.now()
	}
	if c.Reason == CloseCrossed && !o.SeenCrossed {
		o.SeenCrossed, o.CrossedAtBlock, o.CrossedAt = true, c.Block, o.ClosedAt
	}
	for _, fe := range f {
		// Fees already counted, from a separate collectFees, are not added again when a restart rescans them.
		o.countFees(fe)
	}
	if o.CloseReason == "ttl" || (o.CloseReason == "" && (c.Reason == CloseAged || c.Reason == CloseExpired)) {
		m.data.LastCancel[o.Side.String()] = o.ClosedAt
	}
	if !emit {
		return
	}
	for _, fe := range f {
		if fe.TxHash == c.TxHash {
			m.emit(Event{Kind: EventFees, Order: *o, TxHash: fe.TxHash, During: "close", AssetFees: fe.AssetFees, QuoteFees: fe.QuoteFees})
		}
	}
	kind := map[State]EventKind{StateFilled: EventFilled, StatePartial: EventCancelled, StateCancelled: EventCancelled,
		StateReversed: EventReversed, StateUnwound: EventUnwound, StateOwnerClosed: EventOwnerClosed}[state]
	m.emit(Event{Kind: kind, Order: *o, TxHash: c.TxHash})
}

func addBig(a, b *big.Int) *big.Int {
	if a == nil {
		a = new(big.Int)
	}
	if b == nil {
		return a
	}
	return new(big.Int).Add(a, b)
}

func feesByPosition(fs []FeesCollected) map[string][]FeesCollected {
	out := map[string][]FeesCollected{}
	for _, f := range fs {
		out[f.PositionID.String()] = append(out[f.PositionID.String()], f)
	}
	return out
}

// prune drops finished orders older than a week. The chain keeps the history.
func (m *Manager) prune(now time.Time) {
	for k, o := range m.data.Orders {
		if o.State.Terminal() && !o.ClosedAt.IsZero() && now.Sub(o.ClosedAt) > 7*24*time.Hour {
			delete(m.data.Orders, k)
		}
	}
}

// PollInput is what the strategy supplies to each monitoring pass.
type PollInput struct {
	// Blocks are the strategy's current side blocks (R34).
	Blocks Blocks
	// AssetUsdE8, QuoteUsdE8, and GasTokenUsdE8 value fees and gas. When nil, gas is recorded at zero and no
	// separate fee collection runs.
	AssetUsdE8, QuoteUsdE8, GasTokenUsdE8 *big.Int
}

// Poll is one monitoring pass: classify every open order, close crossed orders at once, cancel orders past their
// TTL (R33), whose side is blocked (R34), or that must leave the session (R37), and collect fees from long-resting
// orders. A read failure leaves the monitor stale, so Place holds until a pass succeeds. Close failures are retried
// on the next pass with a higher priority fee.
func (m *Manager) Poll(ctx context.Context, in PollInput) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.init(); err != nil {
		return err
	}
	if !m.synced {
		return errors.New("poll: not rebuilt from chain")
	}
	now := m.now()
	latest, err := m.Vault.LatestBlock(ctx)
	if err != nil {
		return fmt.Errorf("poll: head: %w", err)
	}
	cache := map[string]*grantInfo{}
	var firstErr error
	note := func(err error) {
		if firstErr == nil {
			firstErr = err
		}
	}
	for _, o := range m.openOrders() {
		if o.PositionID == nil {
			if err := m.resolveSubmitted(ctx, o, cache, now); err != nil {
				note(err)
			}
			continue
		}
		gi, err := m.readGrant(ctx, cache, o.GrantID)
		if err != nil {
			note(err)
			continue
		}
		st, err := m.Vault.PositionStatus(ctx, o.PositionID)
		if err != nil {
			note(err)
			continue
		}
		if st.State == StatusClosed || st.State == StatusRemovedByOwner {
			if err := m.catchUpClose(ctx, o, gi, latest); err != nil {
				note(err)
			}
			continue
		}
		if err := m.observe(ctx, o, gi, latest, now); err != nil {
			note(err)
			continue
		}
		reason, by := m.closeDecision(o, gi, in.Blocks, now)
		if reason == "" {
			if err := m.maybeCollectFees(ctx, o, gi, st, in, now); err != nil {
				note(err)
			}
			continue
		}
		if o.State == StateCrossed && !o.SLABreached && now.Sub(o.CrossedAt) > m.Params.CollectWithin.D() {
			o.SLABreached = true
			m.data.SLABreaches++
			m.emit(Event{Kind: EventSLABreach, Order: *o})
		}
		if err := m.close(ctx, o, gi, reason, by, in, now); err != nil {
			note(err)
		}
	}
	if firstErr == nil {
		m.lastPoll = now
	}
	if err := m.save(); err != nil && firstErr == nil {
		firstErr = err
	}
	return firstErr
}

// closeDecision says whether an open order should be closed now, and why.
func (m *Manager) closeDecision(o *Order, gi *grantInfo, blocks Blocks, now time.Time) (reason, by string) {
	switch {
	case o.State == StateCrossed:
		return "filled", ""
	case !o.CancelAt.IsZero() && !now.Before(o.CancelAt):
		return "ttl", RuleTTL
	}
	if b, ok := blocks[o.Side]; ok {
		switch b.Kind {
		case BlockParked:
			return "parked", b.By
		case BlockPaused, BlockBuysPaused, BlockGuard:
			return "guard", b.By
		}
		return "rule-block", b.By
	}
	if m.Session != nil && m.Session.MustClose(now) {
		return "rule-block", RuleSession
	}
	if gi.grant.Revoked {
		return "revoked", StageSafety
	}
	if uint64(now.Unix()) >= gi.grant.Expiry {
		return "expired", StageSafety
	}
	return "", ""
}

// close sends closePosition as the operator and records the outcome.
func (m *Manager) close(ctx context.Context, o *Order, gi *grantInfo, reason, by string, in PollInput, now time.Time) error {
	if reason == "ttl" && o.State != StateExpired {
		if err := o.to(StateExpired); err != nil {
			return err
		}
	}
	if o.State != StateClosing {
		if err := o.to(StateClosing); err != nil {
			return err
		}
	}
	if reason != "filled" {
		o.CloseReason, o.CloseBy = reason, by
	}
	data, err := m.Vault.ClosePositionCall(o.PositionID, big.NewInt(now.Unix()+m.Params.DeadlineSeconds))
	if err != nil {
		return err
	}
	if err := m.Sender.Simulate(ctx, m.Vault.Address(), data); err != nil {
		return fmt.Errorf("simulate close %s: %w", o.PositionID, err)
	}
	if m.DryRun {
		return nil
	}
	r, err := m.Sender.Send(ctx, m.Vault.Address(), data, o.CloseAttempts)
	o.CloseAttempts++
	m.data.Gas.Add(now, GasCostUsdE6(r.CostWei, in.GasTokenUsdE8))
	if err != nil {
		return fmt.Errorf("close %s: %w", o.PositionID, err)
	}
	if !r.Success {
		return fmt.Errorf("close %s reverted in %s", o.PositionID, r.TxHash.Hex())
	}
	ev, err := m.Vault.ParseReceipt(r.Logs)
	if err != nil {
		return err
	}
	for _, c := range ev.Closed {
		if c.PositionID.Cmp(o.PositionID) == 0 {
			c.BlockTime = uint64(now.Unix())
			m.finalize(o, c, feesByPosition(ev.Fees)[o.PositionID.String()], gi, true)
			return nil
		}
	}
	return fmt.Errorf("close %s: receipt has no PositionClosed", o.PositionID)
}

// catchUpClose finalizes an order someone else closed, from its PositionClosed event.
func (m *Manager) catchUpClose(ctx context.Context, o *Order, gi *grantInfo, latest uint64) error {
	from := o.OpenedBlock
	if from == 0 {
		from = m.StartBlock
	}
	ev, err := m.Vault.Events(ctx, from, latest, []*big.Int{o.GrantID})
	if err != nil {
		return err
	}
	for _, c := range ev.Closed {
		if c.PositionID.Cmp(o.PositionID) == 0 {
			m.finalize(o, c, feesByPosition(ev.Fees)[o.PositionID.String()], gi, true)
			return nil
		}
	}
	return fmt.Errorf("position %s is closed but its PositionClosed was not found", o.PositionID)
}

// maybeCollectFees runs collectFees for an order resting longer than TTL/2 with fees above the dust threshold. It
// is rare: fees are normally collected at close.
func (m *Manager) maybeCollectFees(ctx context.Context, o *Order, gi *grantInfo, st PositionStatus, in PollInput, now time.Time) error {
	if in.AssetUsdE8 == nil || in.QuoteUsdE8 == nil || o.OpenedAt.IsZero() || !o.LastFeesAt.IsZero() {
		return nil
	}
	if now.Sub(o.OpenedAt) < m.Params.TTL.D()/2 {
		return nil
	}
	a0 := gi.grant.AssetIsToken0()
	assetFees, quoteFees := st.Fees0, st.Fees1
	if !a0 {
		assetFees, quoteFees = st.Fees1, st.Fees0
	}
	usd := new(big.Int).Add(UsdE6(assetFees, gi.cfg.AssetDecimals, in.AssetUsdE8), UsdE6(quoteFees, gi.cfg.QuoteDecimals, in.QuoteUsdE8))
	if usd.Cmp(big.NewInt(m.Params.FeeCollectDustUsdE6)) <= 0 {
		return nil
	}
	data, err := m.Vault.CollectFeesCall(o.PositionID)
	if err != nil {
		return err
	}
	if err := m.Sender.Simulate(ctx, m.Vault.Address(), data); err != nil {
		return fmt.Errorf("simulate collectFees %s: %w", o.PositionID, err)
	}
	if m.DryRun {
		return nil
	}
	r, err := m.Sender.Send(ctx, m.Vault.Address(), data, 0)
	m.data.Gas.Add(now, GasCostUsdE6(r.CostWei, in.GasTokenUsdE8))
	if err != nil || !r.Success {
		return fmt.Errorf("collectFees %s failed", o.PositionID)
	}
	o.LastFeesAt = now
	ev, err := m.Vault.ParseReceipt(r.Logs)
	if err != nil {
		return err
	}
	for _, f := range ev.Fees {
		if f.PositionID.Cmp(o.PositionID) == 0 {
			if f.TxHash == (common.Hash{}) {
				f.TxHash = r.TxHash
			}
			o.countFees(f)
			m.emit(Event{Kind: EventFees, Order: *o, TxHash: r.TxHash, During: "collect", AssetFees: f.AssetFees, QuoteFees: f.QuoteFees})
		}
	}
	return nil
}

// Place plans an order for the intent on the best configured grant for its side, re-reads the grant, simulates
// openPosition from the operator (the final gate, S10), and submits it unless this is a dry run. It returns the order
// or a typed hold; it never falls back to a swap. Every hold is also emitted.
func (m *Manager) Place(ctx context.Context, intent Intent, market Market, blocks Blocks) (*Order, *Hold, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.init(); err != nil {
		return nil, nil, err
	}
	h := func(hd *Hold) (*Order, *Hold, error) {
		m.emit(Event{Kind: EventHold, Hold: hd})
		return nil, hd, nil
	}
	now := market.Now
	if now.IsZero() {
		now = m.now()
		market.Now = now
	}
	monitorFresh := !m.lastPoll.IsZero() && now.Sub(m.lastPoll) <= m.Params.MonitorStaleAfter.D()
	keeperAge := KeeperAge(ctx, m.Heartbeat, m.ChainID, m.Keeper, now)
	cands := m.candidates(intent.Side)
	if len(cands) == 0 {
		return h(&Hold{Reason: HoldConfigError, DecidedBy: StageSafety, Side: intent.Side})
	}
	// Plan on every candidate grant, then take the most preferred plan (Q7: the preferred fee tier, then v3 before
	// v4, then the lowest grant id). With no plan, report the most preferred candidate's hold.
	type cand struct {
		gc   GrantConfig
		plan Plan
		hold *Hold
	}
	results := make([]cand, 0, len(cands))
	for _, gc := range cands {
		plan, hold, err := m.planOn(ctx, gc, intent, market, blocks, monitorFresh, keeperAge)
		if err != nil {
			// A read failed: the chain is not readable enough to place safely.
			hold = &Hold{Reason: HoldWaitingForChain, DecidedBy: StageSafety, Side: intent.Side}
		}
		results = append(results, cand{gc: gc, plan: plan, hold: hold})
	}
	sort.SliceStable(results, func(i, j int) bool {
		a, b := results[i], results[j]
		if (a.hold == nil) != (b.hold == nil) {
			return a.hold == nil
		}
		pa, pb := a.plan.FeePips == m.Params.PreferredFeePips, b.plan.FeePips == m.Params.PreferredFeePips
		if pa != pb {
			return pa
		}
		if a.gc.Venue != b.gc.Venue {
			return a.gc.Venue == "uniswap-v3"
		}
		return a.gc.GrantID.Cmp(b.gc.GrantID) < 0
	})
	if best := results[0]; best.hold == nil {
		return m.submitPlan(ctx, best.plan, now, market)
	}
	return h(results[0].hold)
}

// candidates lists the side's configured grants by grant id.
func (m *Manager) candidates(side Side) []GrantConfig {
	var out []GrantConfig
	for _, g := range m.Grants {
		if s, err := g.SideValue(); err == nil && s == side {
			out = append(out, g)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].GrantID.Cmp(out[j].GrantID) < 0 })
	return out
}

func (m *Manager) planOn(ctx context.Context, gc GrantConfig, intent Intent, market Market, blocks Blocks,
	monitorFresh bool, keeperAge time.Duration) (Plan, *Hold, error) {
	kind, err := m.Vault.GrantKind(ctx, gc.GrantID)
	if err != nil {
		return Plan{}, nil, err
	}
	if kind != GrantKindPosition {
		return Plan{}, &Hold{Reason: HoldConfigError, DecidedBy: StageSafety, Side: intent.Side}, nil
	}
	g, err := m.Vault.PositionGrant(ctx, gc.GrantID)
	if err != nil {
		return Plan{}, nil, err
	}
	pool, err := gc.PoolRead()
	if err != nil {
		return Plan{}, nil, err
	}
	s0, err := m.Pools.Slot0(ctx, pool)
	if err != nil {
		return Plan{}, nil, err
	}
	ot, err := m.Vault.OracleTick(ctx, gc.GrantID)
	if err != nil {
		return Plan{}, nil, err
	}
	poolID, err := m.Vault.PositionGrantPoolID(ctx, gc.GrantID)
	if err != nil {
		return Plan{}, nil, err
	}
	fee, err := m.Sender.FeeQuote(ctx)
	if err != nil {
		return Plan{}, nil, err
	}
	in := PlanInput{
		Intent: intent, Market: market, Grant: g, GrantCfg: gc, Operator: m.Sender.From(),
		GrantPoolID: poolID, PoolTick: s0.Tick, OracleTick: ot, Fee: fee, GasSpentTodayE6: m.data.Gas.SpentToday(market.Now),
		Open: m.openOrders(), KeeperAge: keeperAge, Synced: m.synced, MonitorFresh: monitorFresh,
		Blocks: blocks, Session: m.Session, EpisodePlacements: m.episodePlacements(intent),
		LastCancelAt: m.data.LastCancel[intent.Side.String()],
	}
	plan, hold := PlanOrder(m.Params, in)
	return plan, hold, nil
}

func repostKey(s Side, episode string) string { return s.String() + "|" + episode }

// episodePlacements is how many orders this lean episode already placed on the intent's side.
func (m *Manager) episodePlacements(in Intent) int {
	if in.Episode == "" {
		return 0
	}
	return m.data.Reposts[repostKey(in.Side, in.Episode)]
}

// Start rebuilds from chain and runs the first monitoring pass, which closes crossed orders at once and applies
// R33 and R34 before any new placement.
func (m *Manager) Start(ctx context.Context, in PollInput) error {
	if err := m.Rebuild(ctx); err != nil {
		return err
	}
	return m.Poll(ctx, in)
}

func (m *Manager) submitPlan(ctx context.Context, plan Plan, now time.Time, market Market) (*Order, *Hold, error) {
	hold := func(r HoldReason) (*Order, *Hold, error) {
		hd := &Hold{Reason: r, DecidedBy: StageFinal, Side: plan.Side}
		m.emit(Event{Kind: EventHold, Hold: hd, Plan: &plan})
		return nil, hd, nil
	}
	// S10: re-read the grant right before the open and re-check what a parallel caller could have used up.
	g, err := m.Vault.PositionGrant(ctx, plan.GrantID)
	if err != nil {
		return hold(HoldWaitingForChain)
	}
	switch {
	case g.Revoked || uint64(now.Unix()) >= g.Expiry:
		return hold(HoldPermitExpired)
	case g.OpensLeft(uint64(now.Unix())) == 0:
		return hold(HoldWindow)
	case g.OpenCount >= g.MaxOpenPositions || plan.NotionalE6.Cmp(g.OpenHeadroomUsdE6()) > 0:
		return hold(HoldOrderResting)
	case plan.NotionalE6.Cmp(g.RemainingBudgetUsdE6()) > 0:
		return hold(HoldBudgetSpent)
	}
	data, err := m.Vault.OpenPositionCall(plan.GrantID, plan.TickLower, plan.TickUpper, plan.AmountIn,
		big.NewInt(now.Unix()+m.Params.DeadlineSeconds))
	if err != nil {
		return nil, nil, err
	}
	if err := m.Sender.Simulate(ctx, m.Vault.Address(), data); err != nil {
		if IsRevert(err) {
			return hold(HoldSimulationFailed)
		}
		return hold(HoldWaitingForChain)
	}
	o := &Order{
		GrantID: plan.GrantID, Side: plan.Side, State: StatePlanned, TickLower: plan.TickLower, TickUpper: plan.TickUpper,
		BandLowE8: plan.BandLowE8, BandHighE8: plan.BandHighE8, AmountIn: plan.AmountIn, NotionalE6: plan.NotionalE6,
		DepositIsToken0: DepositIsToken0(plan.Side, g.AssetIsToken0()), DecisionSequence: plan.DecisionSequence,
		Episode: plan.Episode, OpenedAt: now, CancelAt: plan.CancelAt,
	}
	if m.DryRun {
		m.emit(Event{Kind: EventPlaced, Order: *o, Plan: &plan, DryRun: true})
		return o, nil, nil
	}
	r, err := m.Sender.Send(ctx, m.Vault.Address(), data, 0)
	m.data.Gas.Add(now, GasCostUsdE6(r.CostWei, market.GasTokenUsdE8))
	if r.TxHash == (common.Hash{}) {
		// Nothing was signed or broadcast.
		_ = o.to(StateFailed)
		o.FailReason = "not-sent"
		m.emit(Event{Kind: EventFailed, Order: *o, Plan: &plan})
		return o, nil, errors.Join(fmt.Errorf("open: %w", err), m.save())
	}
	// From here the transaction may mine at any time. The order is tracked as submitted, with its nonce and plan,
	// until the chain settles it (resolveSubmitted).
	o.OpenTx, o.OpenNonce, o.Plan = r.TxHash, r.Nonce, &plan
	_ = o.to(StateSubmitted)
	m.data.Orders[o.Key()] = o
	if err != nil {
		return o, nil, errors.Join(fmt.Errorf("open sent but not confirmed; tracked as submitted until it mines or is replaced: %w", err), m.save())
	}
	if !r.Success {
		o.State, o.FailReason = StateFailed, "reverted"
		m.emit(Event{Kind: EventFailed, Order: *o, Plan: &plan, TxHash: r.TxHash})
		return o, nil, m.save()
	}
	cache := map[string]*grantInfo{plan.GrantID.String(): {cfg: m.grants[plan.GrantID.String()], grant: g}}
	if err := m.adoptFromReceipt(ctx, o, r, cache, now); err != nil {
		return o, nil, errors.Join(err, m.save())
	}
	return o, nil, m.save()
}
