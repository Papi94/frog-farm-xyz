package rangeorder

import (
	"context"
	"crypto/ecdsa"
	"math"
	"math/big"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

var (
	weth     = common.HexToAddress("0x4200000000000000000000000000000000000006")
	usdc     = common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
	poolV3   = common.HexToAddress("0xd0b53D9277642d899DF5C87A3966A349A798F224")
	operator = common.HexToAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8")
	stranger = common.HexToAddress("0x00000000000000000000000000000000000000aa")
	t0       = time.Unix(1_800_000_000, 0)
)

func e8(v float64) *big.Int   { return big.NewInt(int64(math.Round(v * E8))) }
func usd6(v float64) *big.Int { return big.NewInt(int64(math.Round(v * 1e6))) }

// ethTick is the asset tick of an ETH price on the WETH/USDC pool (WETH is token0, 18 decimals; USDC 6).
func ethTick(t *testing.T, price float64) int32 {
	t.Helper()
	f, err := AssetTickOfPrice(e8(price), 18, 6)
	if err != nil {
		t.Fatal(err)
	}
	return int32(math.Floor(f))
}

func testGrant(side Side) *PositionGrant {
	return &PositionGrant{
		Operator: operator, Pool: PoolRef{Venue: VenueUniswapV3, Token0: weth, Token1: usdc, Fee: 500, TickSpacing: 10},
		Asset: weth, Side: side, MaxOpenUsdE6: usd6(100), TotalBudgetUsdE6: usd6(500), Expiry: uint64(t0.Add(30 * 24 * time.Hour).Unix()),
		MaxOpensPerWindow: 4, WindowSeconds: 21600, MaxOpenPositions: 1, MinOffsetBps: 50, MaxOffsetBps: 300,
		MaxWidthBps: 100, MaxPoolDeviationBps: 50, MaxPositionAge: 86400, SpentUsdE6: new(big.Int), OpenUsdE6: new(big.Int),
	}
}

type memHeartbeat struct {
	mu sync.Mutex
	b  []byte
}

func (m *memHeartbeat) Fetch(context.Context) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.b, nil
}

func (m *memHeartbeat) set(b []byte) {
	m.mu.Lock()
	m.b = b
	m.mu.Unlock()
}

type env struct {
	t         *testing.T
	c         *fakeChain
	m         *Manager
	store     *MemStore
	events    []Event
	evMu      sync.Mutex
	keeperKey *ecdsa.PrivateKey
	hb        *memHeartbeat
	tick      int32
}

const buyGrant, sellGrant = 1, 2

func newEnv(t *testing.T) *env {
	t.Helper()
	c := newFakeChain(t0)
	e := &env{t: t, c: c, store: &MemStore{}, hb: &memHeartbeat{}}
	e.tick = ethTick(t, 3000)
	c.grants["1"], c.grants["2"] = testGrant(SideBuy), testGrant(SideSell)
	c.oracleTick["1"], c.oracleTick["2"] = e.tick, e.tick
	c.poolTick[poolV3] = e.tick
	c.grantPool["1"], c.grantPool["2"] = poolV3, poolV3
	key, err := crypto.HexToECDSA("5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a") // anvil dev account 2, public
	if err != nil {
		t.Fatal(err)
	}
	e.keeperKey = key
	e.beat()
	e.m = e.manager(e.store)
	return e
}

func (e *env) pools() map[string]common.Address {
	return map[string]common.Address{"1": poolV3, "2": poolV3}
}

func (e *env) manager(store Store) *Manager {
	return &Manager{
		Params: DefaultParams(), ChainID: 8453, Vault: e.c, Pools: e.c, Sender: e.c.sender(operator, e.pools()),
		Grants: []GrantConfig{
			{GrantID: big.NewInt(buyGrant), Side: "buy", Venue: "uniswap-v3", Pool: poolV3, AssetDecimals: 18, QuoteDecimals: 6},
			{GrantID: big.NewInt(sellGrant), Side: "sell", Venue: "uniswap-v3", Pool: poolV3, AssetDecimals: 18, QuoteDecimals: 6},
		},
		Keeper: crypto.PubkeyToAddress(e.keeperKey.PublicKey), Heartbeat: e.hb, Store: store, StartBlock: 1,
		Sink: SinkFunc(func(ev Event) { e.evMu.Lock(); e.events = append(e.events, ev); e.evMu.Unlock() }),
		Now:  e.c.clock,
	}
}

// beat publishes a fresh keeper heartbeat at the chain's current time.
func (e *env) beat() {
	b, err := SignHeartbeat(Heartbeat{ChainID: 8453, Keeper: crypto.PubkeyToAddress(e.keeperKey.PublicKey),
		IssuedAt: e.c.clock().Unix(), Block: e.c.block}, e.keeperKey)
	if err != nil {
		e.t.Fatal(err)
	}
	e.hb.set(b)
}

func (e *env) market() Market {
	now := e.c.clock()
	return Market{Now: now, AssetUsdE8: e8(3000), QuoteUsdE8: e8(1), OracleFeed: common.HexToAddress("0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70"),
		OracleRoundID: big.NewInt(77), OracleUpdatedAt: now.Add(-time.Minute), RefPriceE8: e8(3000), RefAge: 30 * time.Second,
		GasTokenUsdE8: e8(3000)}
}

func (e *env) poll(blocks Blocks) {
	e.t.Helper()
	if err := e.m.Poll(context.Background(), PollInput{Blocks: blocks, AssetUsdE8: e8(3000), QuoteUsdE8: e8(1), GasTokenUsdE8: e8(3000)}); err != nil {
		e.t.Fatalf("poll: %v", err)
	}
}

func (e *env) start() {
	e.t.Helper()
	if err := e.m.Start(context.Background(), PollInput{AssetUsdE8: e8(3000), QuoteUsdE8: e8(1), GasTokenUsdE8: e8(3000)}); err != nil {
		e.t.Fatalf("start: %v", err)
	}
}

func (e *env) place(side Side, amount *big.Int) (*Order, *Hold) {
	e.t.Helper()
	o, h, err := e.m.Place(context.Background(), Intent{Side: side, AmountIn: amount, DecisionSequence: 41, Episode: "ep1",
		ParamsHash: crypto.Keccak256Hash([]byte("params"))}, e.market(), nil)
	if err != nil {
		e.t.Fatalf("place: %v", err)
	}
	return o, h
}

func (e *env) kinds() []EventKind {
	e.evMu.Lock()
	defer e.evMu.Unlock()
	out := make([]EventKind, len(e.events))
	for i, ev := range e.events {
		out[i] = ev.Kind
	}
	return out
}

func (e *env) last(kind EventKind) (Event, bool) {
	e.evMu.Lock()
	defer e.evMu.Unlock()
	for i := len(e.events) - 1; i >= 0; i-- {
		if e.events[i].Kind == kind {
			return e.events[i], true
		}
	}
	return Event{}, false
}
