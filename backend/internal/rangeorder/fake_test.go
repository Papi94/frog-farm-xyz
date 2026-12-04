package rangeorder

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// fakeChain is an in-memory vault v2 position module, pool, and sender. It applies the specification's open rules
// that matter to the runner (one-sided placement, caps, window) and its exit rules (closeCrossed only when crossed,
// unwind only when eligible), and records every call.
type fakeChain struct {
	mu      sync.Mutex
	vault   common.Address
	binding *VaultBinding // calldata encoding only
	now     time.Time
	block   uint64
	down    bool // every RPC fails

	grants     map[string]*PositionGrant
	oracleTick map[string]int32
	poolTick   map[common.Address]int32
	positions  map[string]*fakePos
	nextPos    int64
	events     Events
	byTx       map[common.Hash]Events
	nonce      int
	calls      []string // method names sent, with the sender
	simReverts map[string]error
	feeAccrual *big.Int // fees per close, in each token

	grantPool map[string]common.Address // grant id → v3 pool, for positionGrantPoolId
	nextNonce map[common.Address]uint64 // next nonce to assign, pending included
	mined     map[common.Address]uint64 // confirmed nonce: transactions mined (or replaced)
	reverted  map[common.Hash]bool      // mined and reverted
	pending   map[common.Hash]pendingTx // signed and sent, not mined
}

type pendingTx struct {
	from  common.Address
	data  []byte
	pools map[string]common.Address
	nonce uint64
}

type fakePos struct {
	pos     Position
	pool    common.Address
	closed  bool
	removed bool
}

func newFakeChain(now time.Time) *fakeChain {
	v := common.HexToAddress("0x5FbDB2315678afecb367f032d93F642f64180aa3")
	return &fakeChain{vault: v, binding: NewVaultBinding(nil, v), now: now, block: 1000,
		grants: map[string]*PositionGrant{}, oracleTick: map[string]int32{}, poolTick: map[common.Address]int32{},
		positions: map[string]*fakePos{}, nextPos: 1, byTx: map[common.Hash]Events{}, simReverts: map[string]error{},
		feeAccrual: big.NewInt(1000), grantPool: map[string]common.Address{}, nextNonce: map[common.Address]uint64{},
		mined: map[common.Address]uint64{}, reverted: map[common.Hash]bool{}, pending: map[common.Hash]pendingTx{}}
}

func (c *fakeChain) advance(d time.Duration, blocks uint64) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.block += blocks
	c.mu.Unlock()
}

func (c *fakeChain) setPoolTick(pool common.Address, t int32) {
	c.mu.Lock()
	c.poolTick[pool] = t
	c.mu.Unlock()
}

func (c *fakeChain) clock() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

var errDown = errors.New("rpc unreachable")

// PositionVault.

func (c *fakeChain) Address() common.Address { return c.vault }

func (c *fakeChain) GrantKind(_ context.Context, id *big.Int) (GrantKind, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.down {
		return 0, errDown
	}
	if _, ok := c.grants[id.String()]; ok {
		return GrantKindPosition, nil
	}
	return GrantKindNone, nil
}

func (c *fakeChain) PositionGrant(_ context.Context, id *big.Int) (PositionGrant, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.down {
		return PositionGrant{}, errDown
	}
	g, ok := c.grants[id.String()]
	if !ok {
		return PositionGrant{}, nil
	}
	cp := *g
	cp.SpentUsdE6, cp.OpenUsdE6 = new(big.Int).Set(g.SpentUsdE6), new(big.Int).Set(g.OpenUsdE6)
	return cp, nil
}

func (c *fakeChain) Position(_ context.Context, id *big.Int) (Position, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.down {
		return Position{}, errDown
	}
	p, ok := c.positions[id.String()]
	if !ok {
		return Position{}, nil
	}
	return p.pos, nil
}

func (c *fakeChain) statusLocked(p *fakePos) PositionStatus {
	g := c.grants[p.pos.GrantID.String()]
	switch {
	case p.removed:
		return PositionStatus{State: StatusRemovedByOwner}
	case p.closed:
		return PositionStatus{State: StatusClosed}
	}
	dep0 := DepositIsToken0(p.pos.Side, g.AssetIsToken0())
	cls := Classify(c.poolTick[p.pool], p.pos.TickLower, p.pos.TickUpper, dep0)
	left := new(big.Int)
	switch cls {
	case StateResting:
		left.Set(p.pos.AmountIn)
	case StateInBand:
		left.Div(p.pos.AmountIn, big.NewInt(2))
	}
	st := PositionStatus{Principal0: new(big.Int), Principal1: new(big.Int), Fees0: new(big.Int).Set(c.feeAccrual),
		Fees1: new(big.Int).Set(c.feeAccrual)}
	if dep0 {
		st.Principal0 = left
	} else {
		st.Principal1 = left
	}
	st.State = map[State]StatusState{StateResting: StatusResting, StateInBand: StatusInBand, StateCrossed: StatusCrossed}[cls]
	return st
}

func (c *fakeChain) PositionStatus(_ context.Context, id *big.Int) (PositionStatus, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.down {
		return PositionStatus{}, errDown
	}
	p, ok := c.positions[id.String()]
	if !ok {
		return PositionStatus{State: StatusNone}, nil
	}
	return c.statusLocked(p), nil
}

func (c *fakeChain) OracleTick(_ context.Context, id *big.Int) (int32, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.down {
		return 0, errDown
	}
	return c.oracleTick[id.String()], nil
}

func (c *fakeChain) PositionGrantPoolID(_ context.Context, id *big.Int) (common.Hash, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.down {
		return common.Hash{}, errDown
	}
	return V3PoolID(c.grantPool[id.String()]), nil
}

func (c *fakeChain) LatestBlock(context.Context) (uint64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.down {
		return 0, errDown
	}
	return c.block, nil
}

func (c *fakeChain) Events(_ context.Context, from, to uint64, grants []*big.Int) (Events, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.down {
		return Events{}, errDown
	}
	want := func(g *big.Int, b uint64) bool {
		if b < from || b > to {
			return false
		}
		if grants == nil {
			return true
		}
		for _, x := range grants {
			if x.Cmp(g) == 0 {
				return true
			}
		}
		return false
	}
	out := Events{FromBlock: from, ToBlock: to}
	for _, e := range c.events.Opened {
		if want(e.GrantID, e.Block) {
			out.Opened = append(out.Opened, e)
		}
	}
	for _, e := range c.events.Fees {
		if want(e.GrantID, e.Block) {
			out.Fees = append(out.Fees, e)
		}
	}
	for _, e := range c.events.Closed {
		if want(e.GrantID, e.Block) {
			out.Closed = append(out.Closed, e)
		}
	}
	return out, nil
}

func (c *fakeChain) ParseReceipt(logs []Log) (Events, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out Events
	for _, l := range logs {
		ev := c.byTx[l.TxHash]
		out.Opened = append(out.Opened, ev.Opened...)
		out.Fees = append(out.Fees, ev.Fees...)
		out.Closed = append(out.Closed, ev.Closed...)
	}
	return out, nil
}

func (c *fakeChain) OpenPositionCall(g *big.Int, lo, hi int32, amt, dl *big.Int) ([]byte, error) {
	return c.binding.OpenPositionCall(g, lo, hi, amt, dl)
}
func (c *fakeChain) ClosePositionCall(p, dl *big.Int) ([]byte, error) {
	return c.binding.ClosePositionCall(p, dl)
}
func (c *fakeChain) CollectFeesCall(p *big.Int) ([]byte, error) { return c.binding.CollectFeesCall(p) }
func (c *fakeChain) CloseCrossedCall(p *big.Int) ([]byte, error) {
	return c.binding.CloseCrossedCall(p)
}
func (c *fakeChain) UnwindCall(p *big.Int) ([]byte, error) { return c.binding.UnwindCall(p) }

// PoolReader.

func (c *fakeChain) Slot0(_ context.Context, p Pool) (Slot0, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.down {
		return Slot0{}, errDown
	}
	return Slot0{SqrtPriceX96: big.NewInt(1), Tick: c.poolTick[p.Address]}, nil
}

// fakeSender is one account on the fake chain.
type fakeSender struct {
	c     *fakeChain
	from  common.Address
	pool  map[string]common.Address // grant id → pool
	fail  bool                      // Send fails before signing: nothing is broadcast
	lost  bool                      // Send mines the transaction but reports a receipt timeout
	stuck bool                      // Send broadcasts, the transaction stays pending, and the wait times out
	// simErr, when set, is a transport failure returned by Simulate.
	simErr error
}

var errReceiptTimeout = errors.New("receipt wait timed out")

func (c *fakeChain) sender(from common.Address, pools map[string]common.Address) *fakeSender {
	return &fakeSender{c: c, from: from, pool: pools}
}

func (s *fakeSender) From() common.Address { return s.from }

func (s *fakeSender) FeeQuote(context.Context) (FeeQuote, error) {
	if s.c.down {
		return FeeQuote{}, errDown
	}
	return FeeQuote{FeePerGasWei: big.NewInt(10_000_000), L1FeeWei: big.NewInt(1_000_000_000)}, nil // 0.01 gwei
}

func (s *fakeSender) ConfirmedNonce(context.Context) (uint64, error) {
	s.c.mu.Lock()
	defer s.c.mu.Unlock()
	if s.c.down {
		return 0, errDown
	}
	return s.c.mined[s.from], nil
}

func (s *fakeSender) Simulate(_ context.Context, _ common.Address, data []byte) error {
	s.c.mu.Lock()
	defer s.c.mu.Unlock()
	if s.c.down {
		return errDown
	}
	if s.simErr != nil {
		return s.simErr
	}
	_, err := s.c.apply(s.from, data, s.pool, false)
	return err
}

func (s *fakeSender) Send(_ context.Context, _ common.Address, data []byte, attempt int) (Receipt, error) {
	s.c.mu.Lock()
	defer s.c.mu.Unlock()
	if s.c.down || s.fail {
		return Receipt{}, errDown
	}
	nonce := s.c.nextNonce[s.from]
	s.c.nextNonce[s.from]++
	s.c.nonce++
	h := crypto.Keccak256Hash([]byte(fmt.Sprintf("tx-%d", s.c.nonce)))
	if s.stuck {
		s.c.pending[h] = pendingTx{from: s.from, data: data, pools: s.pool, nonce: nonce}
		return Receipt{TxHash: h, Attempts: attempt + 1, Nonce: &nonce}, errReceiptTimeout
	}
	r := s.c.mine(s.from, data, s.pool, h)
	r.Attempts, r.Nonce = attempt+1, &nonce
	if s.lost {
		return Receipt{TxHash: h, Attempts: attempt + 1, Nonce: &nonce}, errReceiptTimeout
	}
	return r, nil
}

// mine executes a transaction in a new block. Callers hold c.mu.
func (c *fakeChain) mine(from common.Address, data []byte, pools map[string]common.Address, h common.Hash) Receipt {
	c.block++
	c.mined[from]++
	ev, err := c.applyTx(from, data, pools, h)
	r := Receipt{TxHash: h, Block: c.block, GasUsed: 300_000, CostWei: big.NewInt(4_000_000_000_000), Logs: []Log{{TxHash: h}}}
	if err != nil {
		c.reverted[h] = true
		return r // mined and reverted
	}
	r.Success = true
	c.byTx[h] = ev
	return r
}

// minePending mines every pending transaction.
func (c *fakeChain) minePending() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for h, p := range c.pending {
		c.mine(p.from, p.data, p.pools, h)
		delete(c.pending, h)
	}
}

// replacePending drops every pending transaction and spends its nonce on another transaction.
func (c *fakeChain) replacePending() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for h, p := range c.pending {
		c.mined[p.from]++
		c.block++
		delete(c.pending, h)
	}
}

func (s *fakeSender) Receipt(_ context.Context, h common.Hash) (Receipt, bool, error) {
	s.c.mu.Lock()
	defer s.c.mu.Unlock()
	if s.c.down {
		return Receipt{}, false, errDown
	}
	if _, ok := s.c.byTx[h]; ok {
		return Receipt{TxHash: h, Success: true, Block: s.c.block, Logs: []Log{{TxHash: h}}}, true, nil
	}
	if s.c.reverted[h] {
		return Receipt{TxHash: h, Block: s.c.block}, true, nil
	}
	return Receipt{}, false, nil
}

func (c *fakeChain) applyTx(from common.Address, data []byte, pools map[string]common.Address, h common.Hash) (Events, error) {
	ev, err := c.apply(from, data, pools, true)
	if err != nil {
		return Events{}, err
	}
	for i := range ev.Opened {
		ev.Opened[i].EventLoc = EventLoc{Block: c.block, BlockTime: uint64(c.now.Unix()), TxHash: h}
	}
	for i := range ev.Fees {
		ev.Fees[i].EventLoc = EventLoc{Block: c.block, BlockTime: uint64(c.now.Unix()), TxHash: h}
	}
	for i := range ev.Closed {
		ev.Closed[i].EventLoc = EventLoc{Block: c.block, BlockTime: uint64(c.now.Unix()), TxHash: h}
	}
	c.events.Opened = append(c.events.Opened, ev.Opened...)
	c.events.Fees = append(c.events.Fees, ev.Fees...)
	c.events.Closed = append(c.events.Closed, ev.Closed...)
	return ev, nil
}

// apply validates (and, with commit, executes) one vault call from `from`. Every rejection is a contract revert.
func (c *fakeChain) apply(from common.Address, data []byte, pools map[string]common.Address, commit bool) (Events, error) {
	ev, err := c.applyInner(from, data, pools, commit)
	if err != nil && !IsRevert(err) {
		err = &RevertError{Reason: err.Error(), Err: err}
	}
	return ev, err
}

func (c *fakeChain) applyInner(from common.Address, data []byte, pools map[string]common.Address, commit bool) (Events, error) {
	m, err := VaultABI.MethodById(data[:4])
	if err != nil {
		return Events{}, err
	}
	if e := c.simReverts[m.Name]; e != nil {
		return Events{}, e
	}
	args, err := m.Inputs.Unpack(data[4:])
	if err != nil {
		return Events{}, err
	}
	if commit {
		c.calls = append(c.calls, m.Name+":"+from.Hex())
	}
	now := uint64(c.now.Unix())
	switch m.Name {
	case "openPosition":
		gid := args[0].(*big.Int)
		g := c.grants[gid.String()]
		if g == nil || g.Operator != from {
			return Events{}, errors.New("NotOperator")
		}
		if g.Revoked || now >= g.Expiry {
			return Events{}, errors.New("GrantInactive")
		}
		lo, _ := int24(args[1])
		hi, _ := int24(args[2])
		amt := args[3].(*big.Int)
		pool := pools[gid.String()]
		dep0 := DepositIsToken0(g.Side, g.AssetIsToken0())
		if Classify(c.poolTick[pool], lo, hi, dep0) != StateResting {
			return Events{}, errors.New("PoolInRange")
		}
		if g.OpenCount >= g.MaxOpenPositions {
			return Events{}, errors.New("TooManyOpen")
		}
		val := new(big.Int).Set(amt) // the tests use a 6-decimal $1 quote or price the asset in the grant
		if g.Side == SideSell {
			val = new(big.Int).Div(new(big.Int).Mul(amt, big.NewInt(3000)), big.NewInt(1_000_000_000_000))
		}
		if new(big.Int).Add(g.OpenUsdE6, val).Cmp(g.MaxOpenUsdE6) > 0 {
			return Events{}, errors.New("OpenCapExceeded")
		}
		if new(big.Int).Add(g.SpentUsdE6, val).Cmp(g.TotalBudgetUsdE6) > 0 {
			return Events{}, errors.New("PositionBudgetExceeded")
		}
		if !commit {
			return Events{}, nil
		}
		g.OpenCount++
		g.OpenUsdE6 = new(big.Int).Add(g.OpenUsdE6, val)
		g.SpentUsdE6 = new(big.Int).Add(g.SpentUsdE6, val)
		if now >= g.WindowStart+uint64(g.WindowSeconds) {
			g.WindowStart, g.OpensInWindow = now, 0
		}
		g.OpensInWindow++
		id := big.NewInt(c.nextPos)
		c.nextPos++
		p := Position{GrantID: gid, Venue: g.Pool.Venue, TokenID: id, TickLower: lo, TickUpper: hi, Liquidity: big.NewInt(1),
			Side: g.Side, AmountIn: amt, ValueUsdE6: val, OpenedAt: now, State: PosStateOpen}
		c.positions[id.String()] = &fakePos{pos: p, pool: pool}
		tokenIn := g.Quote()
		if g.Side == SideSell {
			tokenIn = g.Asset
		}
		return Events{Opened: []PositionOpened{{GrantID: gid, PositionID: id, Operator: from, TokenID: id, Side: g.Side,
			TickLower: lo, TickUpper: hi, Liquidity: big.NewInt(1), TokenIn: tokenIn, AmountIn: amt, ValueUsdE6: val,
			OracleTick: c.oracleTick[gid.String()], PoolTick: c.poolTick[pool]}}}, nil
	case "closePosition", "closeCrossed", "unwind", "collectFees":
		id := args[0].(*big.Int)
		p := c.positions[id.String()]
		if p == nil || p.closed {
			return Events{}, errors.New("PositionNotOpen")
		}
		g := c.grants[p.pos.GrantID.String()]
		st := c.statusLocked(p)
		reason := CloseOperator
		switch m.Name {
		case "closePosition", "collectFees":
			if from != g.Operator {
				return Events{}, errors.New("NotOperator")
			}
		case "closeCrossed":
			if st.State != StatusCrossed {
				return Events{}, errors.New("NotCrossed")
			}
			reason = CloseCrossed
		case "unwind":
			switch {
			case g.Revoked:
				reason = CloseRevoked
			case now >= g.Expiry:
				reason = CloseExpired
			case now > p.pos.OpenedAt+uint64(g.MaxPositionAge):
				reason = CloseAged
			default:
				return Events{}, errors.New("NotUnwindable")
			}
		}
		if !commit {
			return Events{}, nil
		}
		fees := FeesCollected{GrantID: p.pos.GrantID, PositionID: id, Caller: from, AssetFees: new(big.Int).Set(c.feeAccrual),
			QuoteFees: new(big.Int).Set(c.feeAccrual)}
		if m.Name == "collectFees" {
			return Events{Fees: []FeesCollected{fees}}, nil
		}
		fill := uint16(0)
		left := st.Principal1
		if DepositIsToken0(p.pos.Side, g.AssetIsToken0()) {
			left = st.Principal0
		}
		used := new(big.Int).Sub(p.pos.AmountIn, left)
		fill = uint16(new(big.Int).Div(new(big.Int).Mul(used, big.NewInt(10_000)), p.pos.AmountIn).Int64())
		assetOut, quoteOut := new(big.Int), new(big.Int)
		if p.pos.Side == SideBuy {
			quoteOut.Set(left)
			assetOut.Div(new(big.Int).Mul(used, big.NewInt(1_000_000_000_000)), big.NewInt(2975)) // 6 → 18 decimals at $2,975
		} else {
			assetOut.Set(left)
			quoteOut.Div(new(big.Int).Mul(used, big.NewInt(3025)), big.NewInt(1_000_000_000_000))
		}
		p.closed = true
		g.OpenCount--
		g.OpenUsdE6 = new(big.Int).Sub(g.OpenUsdE6, p.pos.ValueUsdE6)
		return Events{Fees: []FeesCollected{fees}, Closed: []PositionClosed{{GrantID: p.pos.GrantID, PositionID: id,
			Caller: from, Reason: reason, AssetOut: assetOut, QuoteOut: quoteOut, FillBps: fill}}}, nil
	}
	return Events{}, fmt.Errorf("unexpected call %s", m.Name)
}
