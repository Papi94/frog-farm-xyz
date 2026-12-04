package rangeorder

import (
	"bytes"
	"context"
	"math"
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

// abiChain answers eth_call with ABI-encoded outputs and eth_getLogs with fixed logs.
type abiChain struct {
	outs  map[[4]byte][]byte
	logs  []types.Log
	query ethereum.FilterQuery
}

func (c *abiChain) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	return c.outs[[4]byte(msg.Data[:4])], nil
}

func (c *abiChain) FilterLogs(_ context.Context, q ethereum.FilterQuery) ([]types.Log, error) {
	c.query = q
	return c.logs, nil
}

func (c *abiChain) HeaderByNumber(_ context.Context, n *big.Int) (*types.Header, error) {
	if n == nil {
		n = big.NewInt(500)
	}
	return &types.Header{Number: n, Time: 1_800_000_000 + n.Uint64()*2}, nil
}

func TestBindingViews(t *testing.T) {
	c := &abiChain{outs: map[[4]byte][]byte{}}
	pack := func(method string, v ...any) {
		m := VaultABI.Methods[method]
		b, err := m.Outputs.Pack(v...)
		if err != nil {
			t.Fatalf("%s: %v", method, err)
		}
		c.outs[[4]byte(m.ID)] = b
	}
	rg := rawPositionGrant{Operator: operator, Pool: rawPoolRef{Venue: 1, Token0: common.Address{}, Token1: usdc,
		Fee: big.NewInt(500), TickSpacing: big.NewInt(10), Hooks: common.Address{}}, Asset: common.Address{}, Side: 1,
		MaxOpenUsdE6: usd6(100), TotalBudgetUsdE6: usd6(500), Expiry: 99, MaxOpensPerWindow: 4, WindowSeconds: 21600,
		MaxOpenPositions: 1, MinOffsetBps: 50, MaxOffsetBps: 300, MaxWidthBps: 100, MaxPoolDeviationBps: 40,
		MaxPositionAge: 86400, SpentUsdE6: usd6(10), OpenUsdE6: usd6(10), OpenCount: 1, Revoked: false, WindowStart: 7,
		OpensInWindow: 1}
	pack("getPositionGrant", rg)
	pack("getPosition", rawPosition{GrantId: big.NewInt(3), Venue: 0, TokenId: big.NewInt(9), TickLower: big.NewInt(-197310),
		TickUpper: big.NewInt(-197260), Liquidity: big.NewInt(5), Side: 0, AmountIn: usd6(50), ValueUsdE6: usd6(50), OpenedAt: 1, State: 1})
	pack("positionStatus", uint8(3), big.NewInt(1), big.NewInt(2), big.NewInt(3), big.NewInt(4))
	pack("oracleTick", big.NewInt(-197000))
	pack("grantKind", uint8(2))

	b := NewVaultBinding(c, common.Address{1})
	ctx := context.Background()
	g, err := b.PositionGrant(ctx, big.NewInt(3))
	if err != nil {
		t.Fatal(err)
	}
	if g.Pool.Venue != VenueUniswapV4 || g.Pool.Fee != 500 || g.Pool.TickSpacing != 10 || g.Side != SideSell ||
		g.MaxPoolDeviationBps != 40 || g.OpensInWindow != 1 || g.SpentUsdE6.Cmp(usd6(10)) != 0 || !g.AssetIsToken0() {
		t.Fatalf("grant %+v", g)
	}
	p, err := b.Position(ctx, big.NewInt(9))
	if err != nil || p.TickLower != -197310 || p.TickUpper != -197260 || p.State != PosStateOpen {
		t.Fatalf("position %+v %v", p, err)
	}
	st, err := b.PositionStatus(ctx, big.NewInt(9))
	if err != nil || st.State != StatusCrossed || st.Fees1.Int64() != 4 {
		t.Fatalf("status %+v %v", st, err)
	}
	if ot, err := b.OracleTick(ctx, big.NewInt(3)); err != nil || ot != -197000 {
		t.Fatalf("oracle tick %d %v", ot, err)
	}
	if k, err := b.GrantKind(ctx, big.NewInt(3)); err != nil || k != GrantKindPosition {
		t.Fatalf("kind %d %v", k, err)
	}
}

func TestBindingEvents(t *testing.T) {
	vaultAddr := common.Address{1}
	topics := func(name string, grant, pos int64, who common.Address) []common.Hash {
		return []common.Hash{VaultABI.Events[name].ID, common.BigToHash(big.NewInt(grant)), common.BigToHash(big.NewInt(pos)),
			common.BytesToHash(who.Bytes())}
	}
	data := func(name string, v ...any) []byte {
		b, err := VaultABI.Events[name].Inputs.NonIndexed().Pack(v...)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return b
	}
	tx := common.Hash{7}
	logs := []types.Log{
		{Address: vaultAddr, Topics: topics("PositionOpened", 3, 9, operator), BlockNumber: 10, TxHash: tx,
			Data: data("PositionOpened", big.NewInt(77), uint8(0), big.NewInt(-197310), big.NewInt(-197260), big.NewInt(5),
				usdc, usd6(50), usd6(50), big.NewInt(-197000), big.NewInt(-196990))},
		{Address: vaultAddr, Topics: topics("FeesCollected", 3, 9, stranger), BlockNumber: 20,
			Data: data("FeesCollected", big.NewInt(11), big.NewInt(12))},
		{Address: vaultAddr, Topics: topics("PositionClosed", 3, 9, stranger), BlockNumber: 20,
			Data: data("PositionClosed", uint8(CloseCrossed), big.NewInt(16), big.NewInt(0), uint16(10000), big.NewInt(-197400))},
		{Address: common.Address{2}, Topics: topics("PositionClosed", 3, 9, stranger), BlockNumber: 20,
			Data: data("PositionClosed", uint8(0), big.NewInt(0), big.NewInt(0), uint16(0), big.NewInt(0))},
	}
	c := &abiChain{logs: logs}
	b := NewVaultBinding(c, vaultAddr)
	ev, err := b.Events(context.Background(), 1, 30, []*big.Int{big.NewInt(3)})
	if err != nil {
		t.Fatal(err)
	}
	if len(ev.Opened) != 1 || len(ev.Fees) != 1 || len(ev.Closed) != 1 {
		t.Fatalf("events %+v", ev)
	}
	o := ev.Opened[0]
	if o.GrantID.Int64() != 3 || o.PositionID.Int64() != 9 || o.Operator != operator || o.TickLower != -197310 ||
		o.TickUpper != -197260 || o.ValueUsdE6.Cmp(usd6(50)) != 0 || o.OracleTick != -197000 || o.PoolTick != -196990 ||
		o.TokenIn != usdc || o.BlockTime != 1_800_000_020 || o.TxHash != tx {
		t.Fatalf("opened %+v", o)
	}
	cl := ev.Closed[0]
	if cl.Reason != CloseCrossed || cl.FillBps != 10000 || cl.AssetOut.Int64() != 16 || cl.PoolTick != -197400 || cl.Caller != stranger {
		t.Fatalf("closed %+v", cl)
	}
	if ev.Fees[0].AssetFees.Int64() != 11 || ev.Fees[0].QuoteFees.Int64() != 12 {
		t.Fatalf("fees %+v", ev.Fees[0])
	}
	if len(c.query.Topics) != 2 || len(c.query.Topics[0]) != 3 || c.query.Topics[1][0] != common.BigToHash(big.NewInt(3)) {
		t.Fatalf("filter %+v", c.query.Topics)
	}
	// Calldata round trip.
	cd, _ := b.OpenPositionCall(big.NewInt(3), -197310, -197260, usd6(50), big.NewInt(99))
	args, err := VaultABI.Methods["openPosition"].Inputs.Unpack(cd[4:])
	if err != nil || args[1].(*big.Int).Int64() != -197310 || !bytes.Equal(cd[:4], VaultABI.Methods["openPosition"].ID) {
		t.Fatalf("openPosition calldata %v %v", args, err)
	}
}

func TestEventsChunking(t *testing.T) {
	c := &countingLogs{}
	b := NewVaultBinding(c, common.Address{1})
	b.MaxLogRange = 100
	if _, err := b.Events(context.Background(), 1, 250, nil); err != nil {
		t.Fatal(err)
	}
	if len(c.ranges) != 3 || c.ranges[0] != [2]uint64{1, 100} || c.ranges[2] != [2]uint64{201, 250} {
		t.Fatalf("ranges %v", c.ranges)
	}
}

type countingLogs struct {
	abiChain
	ranges [][2]uint64
}

func (c *countingLogs) FilterLogs(_ context.Context, q ethereum.FilterQuery) ([]types.Log, error) {
	c.ranges = append(c.ranges, [2]uint64{q.FromBlock.Uint64(), q.ToBlock.Uint64()})
	return nil, nil
}

func TestPoolSlot0(t *testing.T) {
	c := &abiChain{outs: map[[4]byte][]byte{}}
	v3, _ := PoolABI.Methods["slot0"].Outputs.Pack(big.NewInt(1<<40), big.NewInt(-197300), uint16(0), uint16(1), uint16(1), uint8(0), true)
	v4, _ := PoolABI.Methods["getSlot0"].Outputs.Pack(big.NewInt(1<<40), big.NewInt(80100), big.NewInt(0), big.NewInt(500))
	c.outs[[4]byte(PoolABI.Methods["slot0"].ID)] = v3
	c.outs[[4]byte(PoolABI.Methods["getSlot0"].ID)] = v4
	pb := NewPoolBinding(c)
	s, err := pb.Slot0(context.Background(), Pool{Venue: VenueUniswapV3, Address: poolV3})
	if err != nil || s.Tick != -197300 {
		t.Fatalf("v3 %+v %v", s, err)
	}
	s, err = pb.Slot0(context.Background(), Pool{Venue: VenueUniswapV4, Address: common.Address{3}, PoolID: common.Hash{4}})
	if err != nil || s.Tick != 80100 {
		t.Fatalf("v4 %+v %v", s, err)
	}
	if V3PoolID(poolV3) != common.HexToHash("0x000000000000000000000000d0b53d9277642d899df5c87a3966a349a798f224") {
		t.Fatal("v3 pool id")
	}
}

func TestTickMath(t *testing.T) {
	// ETH at $3,000 on WETH/USDC (WETH token0, 18 decimals; USDC 6): log1.0001(3000e-12) ≈ -196,256.
	f, err := AssetTickOfPrice(e8(3000), 18, 6)
	if err != nil || math.Abs(f-(-196256.5)) > 1 {
		t.Fatalf("tick %f %v", f, err)
	}
	for _, p := range []float64{0.5, 1, 3000, 95000, 1e6} {
		for _, d := range [][2]uint8{{18, 6}, {8, 6}, {6, 18}, {18, 18}} {
			ft, _ := AssetTickOfPrice(e8(p), d[0], d[1])
			back := PriceE8OfAssetTick(int32(math.Round(ft)), d[0], d[1])
			if gap := GapBps(back, e8(p)); gap > 1 {
				t.Errorf("price %v decimals %v: round trip gap %d bps", p, d, gap)
			}
		}
	}
	if floorTo(-15, 10) != -20 || floorTo(15, 10) != 10 || ceilTo(-15, 10) != -10 || ceilTo(15, 10) != 20 || floorTo(-20, 10) != -20 {
		t.Fatal("snap")
	}
	if GapBps(e8(3024), e8(3000)) != 80 || GapBps(e8(3000.01), e8(3000)) != 1 {
		t.Fatal("gap")
	}
	// Classify follows v3: below tickLower only token0, at or above tickUpper only token1.
	if Classify(-11, -10, 10, true) != StateResting || Classify(10, -10, 10, true) != StateCrossed ||
		Classify(10, -10, 10, false) != StateResting || Classify(-10, -10, 10, true) != StateInBand {
		t.Fatal("classify")
	}
	if UsdE6(usd6(50), 6, e8(1)).Cmp(usd6(50)) != 0 || AmountForUsdE6(usd6(30), 18, e8(3000)).Cmp(big.NewInt(1e16)) != 0 {
		t.Fatal("usd conversion")
	}
}
