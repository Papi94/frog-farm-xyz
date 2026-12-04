package rangeorder

import (
	"math/big"
	"math/rand/v2"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// vaultAccepts re-implements the vault's open checks on ticks (spec §1.3 and the contract's floor-tick rule): the
// near edge clears minOffset from both ends of [oracleTick, oracleTick+1], the far edge stays within maxOffset of
// both, the width is within [spacing, maxWidth], both edges are aligned, the pool is within Y of the oracle, and the
// pool is on the deposit side so the mint is one-sided.
func vaultAccepts(g PositionGrant, lo, hi, oracleTick, poolTick int32) string {
	s := g.Pool.TickSpacing
	switch {
	case lo >= hi:
		return "InvalidTickRange"
	case lo%s != 0 || hi%s != 0:
		return "TickNotAligned"
	case hi-lo > int32(g.MaxWidthBps) || hi-lo < s:
		return "BandTooWide"
	case absDiff(poolTick, oracleTick) > int64(g.MaxPoolDeviationBps) || absDiff(poolTick, oracleTick+1) > int64(g.MaxPoolDeviationBps):
		return "PoolOracleDeviation"
	}
	minOff, maxOff := int32(g.MinOffsetBps), int32(g.MaxOffsetBps)
	// Pool ticks: for the asset as token0, a buy band is below the price; as token1 it is above in pool ticks.
	below := (g.Side == SideBuy) == g.AssetIsToken0()
	if below {
		if hi > oracleTick-minOff {
			return "BandInsideMinOffset"
		}
		if lo < oracleTick+1-maxOff {
			return "BandBeyondMaxOffset"
		}
	} else {
		if lo < oracleTick+1+minOff {
			return "BandInsideMinOffset"
		}
		if hi > oracleTick+maxOff {
			return "BandBeyondMaxOffset"
		}
	}
	if Classify(poolTick, lo, hi, DepositIsToken0(g.Side, g.AssetIsToken0())) != StateResting {
		return "PoolInRange"
	}
	return ""
}

func baseInput(t *testing.T, side Side) PlanInput {
	g := *testGrant(side)
	tick := ethTick(t, 3000)
	gc := GrantConfig{GrantID: big.NewInt(1), Side: side.String(), Venue: "uniswap-v3", Pool: poolV3, AssetDecimals: 18, QuoteDecimals: 6}
	amt := usd6(50)
	if side == SideSell {
		amt = new(big.Int).Div(new(big.Int).Mul(big.NewInt(50), new(big.Int).Exp(big.NewInt(10), big.NewInt(18), nil)), big.NewInt(3000))
	}
	return PlanInput{
		Intent: Intent{Side: side, AmountIn: amt, DecisionSequence: 1, Episode: "e"},
		Market: Market{Now: t0, AssetUsdE8: e8(3000), QuoteUsdE8: e8(1), OracleRoundID: big.NewInt(1), OracleUpdatedAt: t0,
			RefPriceE8: e8(3000), RefAge: time.Second, GasTokenUsdE8: e8(3000)},
		Grant: g, GrantCfg: gc, Operator: operator, GrantPoolID: V3PoolID(poolV3), PoolTick: tick, OracleTick: tick,
		Fee:       FeeQuote{FeePerGasWei: big.NewInt(10_000_000), L1FeeWei: big.NewInt(1_000_000_000)},
		KeeperAge: 10 * time.Second, Synced: true, MonitorFresh: true,
	}
}

func TestPlanBuyBelowSellAbove(t *testing.T) {
	for _, side := range []Side{SideBuy, SideSell} {
		in := baseInput(t, side)
		p, h := PlanOrder(DefaultParams(), in)
		if h != nil {
			t.Fatalf("%s: hold %+v", side, h)
		}
		if r := vaultAccepts(in.Grant, p.TickLower, p.TickUpper, in.OracleTick, in.PoolTick); r != "" {
			t.Fatalf("%s: vault would revert %s for [%d, %d] oracle %d", side, r, p.TickLower, p.TickUpper, in.OracleTick)
		}
		oracle := e8(3000)
		if side == SideBuy && p.BandHighE8.Cmp(oracle) >= 0 || side == SideSell && p.BandLowE8.Cmp(oracle) <= 0 {
			t.Errorf("%s band %s..%s on the wrong side of %s", side, p.BandLowE8, p.BandHighE8, oracle)
		}
		if p.WidthBps != 50 || p.TickSpacing != 10 || p.Anchor.Src != "chainlink" {
			t.Errorf("%s: width %d spacing %d anchor %s", side, p.WidthBps, p.TickSpacing, p.Anchor.Src)
		}
		if p.NearOffsetBps < 50 {
			t.Errorf("%s: near offset %d inside the grant's minimum", side, p.NearOffsetBps)
		}
		if p.TTL != 24*time.Hour || !p.CancelAt.Equal(t0.Add(24*time.Hour)) || len(p.Rules) != 8 {
			t.Errorf("%s: ttl %v cancelAt %v rules %d", side, p.TTL, p.CancelAt, len(p.Rules))
		}
	}
}

// TestPlanAnchorIsLeastFavourable checks R30: a buy anchors on the lowest of Chainlink, REF, and the pool.
func TestPlanAnchorIsLeastFavourable(t *testing.T) {
	in := baseInput(t, SideBuy)
	in.Market.RefPriceE8 = e8(2995) // REF 17 bps below Chainlink, within Y_runner
	p, h := PlanOrder(DefaultParams(), in)
	if h != nil {
		t.Fatal(h)
	}
	if p.Anchor.Src != "ref" || p.Anchor.PriceE8.Cmp(e8(2995)) != 0 {
		t.Fatalf("anchor %+v", p.Anchor)
	}
	in = baseInput(t, SideSell)
	in.PoolTick += 10 // pool 10 bps above Chainlink
	p, h = PlanOrder(DefaultParams(), in)
	if h != nil {
		t.Fatal(h)
	}
	if p.Anchor.Src != "pool" {
		t.Fatalf("sell anchor %+v", p.Anchor)
	}
}

// TestPlanTokenOneOrientation covers cbBTC/USDC, where the asset is token1 and its price falls as the tick rises.
func TestPlanTokenOneOrientation(t *testing.T) {
	cbbtc := common.HexToAddress("0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf")
	for _, side := range []Side{SideBuy, SideSell} {
		in := baseInput(t, side)
		in.Grant.Pool.Token0, in.Grant.Pool.Token1, in.Grant.Asset = usdc, cbbtc, cbbtc
		in.GrantCfg.AssetDecimals, in.GrantCfg.QuoteDecimals = 8, 6
		at, _ := AssetTickOfPrice(e8(95000), 8, 6)
		poolTick := -int32(at) // asset is token1
		in.PoolTick, in.OracleTick = poolTick, poolTick
		in.Market.AssetUsdE8, in.Market.RefPriceE8 = e8(95000), e8(95000)
		if side == SideSell {
			in.Intent.AmountIn = big.NewInt(60_000) // 0.0006 cbBTC, about $57
		}
		p, h := PlanOrder(DefaultParams(), in)
		if h != nil {
			t.Fatalf("%s: %+v", side, h)
		}
		if r := vaultAccepts(in.Grant, p.TickLower, p.TickUpper, in.OracleTick, in.PoolTick); r != "" {
			t.Fatalf("%s: vault would revert %s", side, r)
		}
		if side == SideBuy && p.BandHighE8.Cmp(e8(95000)) >= 0 || side == SideSell && p.BandLowE8.Cmp(e8(95000)) <= 0 {
			t.Errorf("%s band %s..%s", side, p.BandLowE8, p.BandHighE8)
		}
	}
}

// TestPlanAlwaysPassesVaultRules fuzzes oracle ticks, pool gaps, offsets, widths, spacings, orientation, and side:
// whatever PlanOrder returns, the vault's band rules accept.
func TestPlanAlwaysPassesVaultRules(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	plans := 0
	for i := 0; i < 20000; i++ {
		side := Side(r.IntN(2))
		in := baseInput(t, side)
		a0 := r.IntN(2) == 0
		if !a0 {
			in.Grant.Pool.Token0, in.Grant.Pool.Token1 = usdc, weth
		}
		spacings := []int32{1, 10, 60, 200}
		in.Grant.Pool.TickSpacing = spacings[r.IntN(len(spacings))]
		in.Grant.MaxPoolDeviationBps = uint16(31 + r.IntN(100))
		in.Grant.MinOffsetBps = in.Grant.MaxPoolDeviationBps + uint16(r.IntN(100))
		in.Grant.MaxOffsetBps = in.Grant.MinOffsetBps + uint16(1+r.IntN(1000))
		in.Grant.MaxWidthBps = uint16(1 + r.IntN(1000))
		ot := int32(r.IntN(400000) - 200000)
		in.OracleTick = ot
		in.PoolTick = ot + int32(r.IntN(61)-30)
		// REF in line with the oracle within 25 bps, in asset terms.
		assetT := AssetTick(ot, a0) + int32(r.IntN(51)-25)
		in.Market.RefPriceE8 = PriceE8OfAssetTick(assetT, 18, 6)
		p := DefaultParams()
		p.NearOffsetBps = int32(1 + r.IntN(300))
		p.WidthBps = int32(1 + r.IntN(500))
		plan, h := PlanOrder(p, in)
		if h != nil {
			if h.Reason != HoldConfigError && h.Reason != HoldPoolOffOracle {
				t.Fatalf("unexpected hold %+v", h)
			}
			continue
		}
		plans++
		if why := vaultAccepts(in.Grant, plan.TickLower, plan.TickUpper, in.OracleTick, in.PoolTick); why != "" {
			t.Fatalf("case %d: %s side=%s a0=%v s=%d [%d,%d] oracle %d pool %d grant %+v", i, why, side, a0,
				in.Grant.Pool.TickSpacing, plan.TickLower, plan.TickUpper, in.OracleTick, in.PoolTick, in.Grant)
		}
	}
	if plans < 5000 {
		t.Fatalf("only %d plans; the fuzz is not exercising placement", plans)
	}
}

func TestPlanHolds(t *testing.T) {
	type mod func(*PlanInput, *Params)
	cases := []struct {
		name string
		mod  mod
		want HoldReason
		by   string
	}{
		{"not synced", func(in *PlanInput, _ *Params) { in.Synced = false }, HoldWaitingForChain, StageSafety},
		{"monitor stale", func(in *PlanInput, _ *Params) { in.MonitorFresh = false }, HoldWaitingForChain, StageSafety},
		{"side blocked by R2", func(in *PlanInput, _ *Params) { in.Blocks = Blocks{SideBuy: {Kind: BlockRule, By: "R2"}} }, HoldRuleBlock, "R2"},
		{"share if filled R35", func(in *PlanInput, _ *Params) { in.Blocks = Blocks{SideBuy: {Kind: BlockRule, By: RuleShareFilled}} }, HoldRuleBlock, RuleShareFilled},
		{"parked", func(in *PlanInput, _ *Params) { in.Blocks = Blocks{SideBuy: {Kind: BlockParked, By: "PARKED"}} }, HoldGuardParked, "PARKED"},
		{"keeper stale R36", func(in *PlanInput, _ *Params) { in.KeeperAge = 61 * time.Second }, HoldKeeperDown, RuleKeeper},
		{"keeper missing R36", func(in *PlanInput, _ *Params) { in.KeeperAge = -1 }, HoldKeeperDown, RuleKeeper},
		{"session closed R37", func(in *PlanInput, _ *Params) { in.Session = closedSession{} }, HoldMarketClosed, RuleSession},
		{"revoked", func(in *PlanInput, _ *Params) { in.Grant.Revoked = true }, HoldPermitExpired, StageSafety},
		{"expired", func(in *PlanInput, _ *Params) { in.Grant.Expiry = uint64(t0.Unix()) }, HoldPermitExpired, StageSafety},
		{"wrong operator", func(in *PlanInput, _ *Params) { in.Operator = stranger }, HoldConfigError, StageSafety},
		{"pool is not the grant's", func(in *PlanInput, _ *Params) { in.GrantPoolID = V3PoolID(stranger) }, HoldConfigError, StageSafety},
		{"v4 pool id mismatch", func(in *PlanInput, _ *Params) {
			in.Grant.Pool.Venue, in.GrantCfg.Venue, in.GrantCfg.PoolID = VenueUniswapV4, "uniswap-v4", common.Hash{1}
			in.GrantPoolID = common.Hash{2}
		}, HoldConfigError, StageSafety},
		{"runner Y not tighter", func(_ *PlanInput, p *Params) { p.MaxPoolGapBps = 50 }, HoldConfigError, StageSafety},
		{"oracle stale", func(in *PlanInput, _ *Params) { in.Market.OracleUpdatedAt = t0.Add(-2 * time.Hour) }, HoldPriceStale, StageSafety},
		{"ref stale", func(in *PlanInput, _ *Params) { in.Market.RefAge = time.Hour }, HoldPriceStale, StageSafety},
		{"order resting", func(in *PlanInput, _ *Params) { in.Open = []*Order{{Side: SideBuy, State: StateInBand}} }, HoldOrderResting, RuleTTL},
		{"grant count", func(in *PlanInput, _ *Params) { in.Grant.OpenCount = 1 }, HoldOrderResting, StageSafety},
		{"repost same tick", func(in *PlanInput, _ *Params) { in.LastCancelAt = t0 }, HoldRepostLimit, RuleTTL},
		{"repost limit", func(in *PlanInput, _ *Params) { in.EpisodePlacements = 3 }, HoldRepostLimit, RuleTTL},
		{"window", func(in *PlanInput, _ *Params) {
			in.Grant.WindowStart, in.Grant.OpensInWindow = uint64(t0.Unix())-10, 4
		}, HoldWindow, StageSafety},
		{"budget spent", func(in *PlanInput, _ *Params) { in.Grant.SpentUsdE6 = usd6(495) }, HoldBudgetSpent, StageSafety},
		{"unwatched limit", func(in *PlanInput, p *Params) {
			p.MaxUnwatchedUsdE6 = 60_000_000
			in.Open = []*Order{{Side: SideSell, State: StateResting, NotionalE6: usd6(55)}}
		}, HoldUnwatchedLimit, StageSafety},
		{"pool off oracle R31", func(in *PlanInput, _ *Params) { in.PoolTick = in.OracleTick + 40 }, HoldPoolOffOracle, RulePoolSanity},
		{"pool off REF R31", func(in *PlanInput, _ *Params) { in.Market.RefPriceE8 = e8(3015) }, HoldPoolOffOracle, RulePoolSanity},
		{"too small R32", func(in *PlanInput, _ *Params) { in.Intent.AmountIn = usd6(5) }, HoldOrderTooSmall, RuleGas},
		{"gas eats it R32", func(in *PlanInput, _ *Params) { in.Fee.FeePerGasWei = big.NewInt(5_000_000_000) }, HoldOrderTooSmall, RuleGas},
		{"daily gas budget", func(in *PlanInput, _ *Params) { in.GasSpentTodayE6 = usd6(1.99) }, HoldOperatorGasLow, RuleGas},
		{"band cannot fit", func(in *PlanInput, _ *Params) { in.Grant.MaxWidthBps = 5 }, HoldConfigError, RulePlace},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in, p := baseInput(t, SideBuy), DefaultParams()
			c.mod(&in, &p)
			plan, h := PlanOrder(p, in)
			if h == nil {
				t.Fatalf("placed [%d,%d], want hold %s", plan.TickLower, plan.TickUpper, c.want)
			}
			if h.Reason != c.want || h.DecidedBy != c.by {
				t.Fatalf("hold %s by %s, want %s by %s", h.Reason, h.DecidedBy, c.want, c.by)
			}
			if !h.Reason.Valid() {
				t.Fatalf("hold reason %s is not in the catalog", h.Reason)
			}
			if plan.AmountIn != nil {
				t.Fatal("a hold must not return a plan")
			}
		})
	}
}

// TestTooSmallNeverSwaps checks that R32 yields only a hold: PlanOrder has no swap output, and the hold names the
// figures the journal shows.
func TestTooSmallNeverSwaps(t *testing.T) {
	in := baseInput(t, SideBuy)
	in.Intent.AmountIn = usd6(4)
	_, h := PlanOrder(DefaultParams(), in)
	if h == nil || h.Reason != HoldOrderTooSmall || h.NotionalE6.Cmp(usd6(4)) != 0 || h.MinimumE6.Cmp(usd6(10)) != 0 {
		t.Fatalf("%+v", h)
	}
	line, err := HoldLine(*h)
	if err != nil || line != "Held instead of placing an order: at $4.00 the order is too small for its gas, so nothing was placed and no swap was made." {
		t.Fatalf("%q %v", line, err)
	}
}

func TestPlanShrinksToCaps(t *testing.T) {
	in := baseInput(t, SideBuy)
	in.Intent.AmountIn = usd6(150) // open cap is $100
	p, h := PlanOrder(DefaultParams(), in)
	if h != nil {
		t.Fatal(h)
	}
	if p.AmountIn.Cmp(usd6(100)) != 0 || p.NotionalE6.Cmp(usd6(100)) != 0 {
		t.Fatalf("amount %s notional %s", p.AmountIn, p.NotionalE6)
	}
	in.Grant.MaxPositionAge = 3600
	p, _ = PlanOrder(DefaultParams(), in)
	if p.TTL != time.Hour {
		t.Fatalf("ttl %v not capped by maxPositionAge", p.TTL)
	}
}

type closedSession struct{}

func (closedSession) CanPlace(time.Time) bool  { return false }
func (closedSession) MustClose(time.Time) bool { return true }

func TestExposureIfFilled(t *testing.T) {
	orders := []*Order{
		{Side: SideBuy, State: StateResting, AmountIn: usd6(30), BandLowE8: e8(2900), BandHighE8: e8(3100)},
		{Side: SideSell, State: StateInBand, AmountIn: big.NewInt(1e16), BandLowE8: e8(3000), BandHighE8: e8(3200)},
		{Side: SideBuy, State: StateFilled, AmountIn: usd6(99), BandLowE8: e8(1), BandHighE8: e8(2)},
	}
	e := ExposureIfFilled(orders, 18, 6)
	if e.QuoteReserved.Cmp(usd6(30)) != 0 || e.AssetIfFilled.Cmp(big.NewInt(1e16)) != 0 {
		t.Fatalf("buy side %+v", e)
	}
	if e.AssetReserved.Cmp(big.NewInt(1e16)) != 0 || e.QuoteIfFilled.Cmp(usd6(31)) != 0 {
		t.Fatalf("sell side %+v", e)
	}
}
