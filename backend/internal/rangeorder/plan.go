package rangeorder

import (
	"math"
	"math/big"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// Intent is a strategy's sized decision to buy or trim, as Weathervane produces it after its own rules, almanac,
// model, tier, and caps (S0–S9). AmountIn is in raw units of the deposit token: the quote for a buy, the asset for a
// sell. The planner may shrink it to fit the grant and the runner's limits; it never grows it.
type Intent struct {
	Side             Side
	AmountIn         *big.Int
	DecisionSequence uint64
	// Episode names the lean episode, so re-posts after a TTL cancel can be counted (R33 note).
	Episode    string
	ParamsHash common.Hash
}

// Market is the tick's price snapshot. Prices are USD scaled by 1e8 from Chainlink, and REF in quote per asset
// scaled by 1e8.
type Market struct {
	Now             time.Time
	AssetUsdE8      *big.Int
	QuoteUsdE8      *big.Int
	OracleFeed      common.Address
	OracleRoundID   *big.Int
	OracleUpdatedAt time.Time
	RefPriceE8      *big.Int
	RefAge          time.Duration
	// GasTokenUsdE8 prices the chain's gas token (ETH on Base) for the gas budget.
	GasTokenUsdE8 *big.Int
}

// BlockKind says what blocks a side now (R34).
type BlockKind string

const (
	BlockRule       BlockKind = "rule"        // a pre-rule such as R2, R3, R5, R7, or R18–R25
	BlockPaused     BlockKind = "paused"      // guard PAUSED
	BlockBuysPaused BlockKind = "buys-paused" // guard BUYS PAUSED
	BlockParked     BlockKind = "parked"      // guard PARKED
	BlockGuard      BlockKind = "guard"       // another guard, such as G4
	BlockWaiting    BlockKind = "waiting"     // WAITING: the indexer or chain book is unreadable
)

// Block is one side's block, with the rule or guard id that decided it.
type Block struct {
	Kind BlockKind
	By   string
}

// Blocks maps a side to its current block, if any. The strategy supplies it every tick, including share-if-filled
// blocks (R35) computed with ExposureIfFilled.
type Blocks map[Side]Block

func (b Block) holdReason() HoldReason {
	switch b.Kind {
	case BlockPaused:
		return HoldGuardPaused
	case BlockBuysPaused:
		return HoldBuysPaused
	case BlockParked:
		return HoldGuardParked
	case BlockWaiting:
		return HoldWaitingForIndexer
	}
	return HoldRuleBlock
}

// Session gates stock orders to market hours (R37). Crypto pairs use no session.
type Session interface {
	// CanPlace reports whether a new order may be placed now.
	CanPlace(now time.Time) bool
	// MustClose reports whether resting orders must be closed now, for example near the close or during a halt.
	MustClose(now time.Time) bool
}

// PlanInput is everything one placement decision reads. The Manager fills it from fresh chain reads.
type PlanInput struct {
	Intent   Intent
	Market   Market
	Grant    PositionGrant
	GrantCfg GrantConfig
	Operator common.Address
	// GrantPoolID is the vault's positionGrantPoolId for the grant: the v3 pool address as a bytes32, or the v4
	// PoolId. It must name the pool the runner reads ticks from.
	GrantPoolID common.Hash
	// PoolTick is the pool's current tick; OracleTick is the vault's oracleTick for the grant. Both are pool ticks.
	PoolTick   int32
	OracleTick int32
	Fee        FeeQuote
	// GasSpentTodayE6 is today's gas spend from receipts.
	GasSpentTodayE6 *big.Int
	// Open lists this Farmhand's open orders on every grant.
	Open []*Order
	// KeeperAge is the keeper heartbeat's age, or a negative value when none could be read.
	KeeperAge    time.Duration
	Synced       bool
	MonitorFresh bool
	Blocks       Blocks
	Session      Session
	// EpisodePlacements is the number of orders this lean episode already placed on this side. Every one after the
	// first is a re-post, and an episode allows at most MaxRepostsPerEpisode of them.
	EpisodePlacements int
	// LastCancelAt is when an order on this side was last cancelled by R33; a re-post needs a later tick.
	LastCancelAt time.Time
}

// Anchor is the price the band is measured from (R30).
type Anchor struct {
	Src     string // chainlink, ref, or pool
	PriceE8 *big.Int
}

// Plan is a placement the final gate may simulate and submit.
type Plan struct {
	GrantID          *big.Int
	Side             Side
	Venue            Venue
	PoolID           common.Hash
	FeePips          uint32
	TickSpacing      int32
	TickLower        int32
	TickUpper        int32
	NearAssetTick    int32
	FarAssetTick     int32
	BandLowE8        *big.Int
	BandHighE8       *big.Int
	Anchor           Anchor
	OraclePriceE8    *big.Int
	OracleFeed       common.Address
	OracleRoundID    *big.Int
	RefPriceE8       *big.Int
	RefAgeS          int64
	PoolGapBps       int64
	NearOffsetBps    int64
	WidthBps         int64
	AmountIn         *big.Int
	NotionalE6       *big.Int
	TTL              time.Duration
	CancelAt         time.Time
	GasEstE6         *big.Int
	ParamsHash       common.Hash
	DecisionSequence uint64
	Episode          string
	Rules            []RuleCheck
}

// PlanOrder applies R30–R37 and the grant's bounds to one intent. It reads nothing; the first failing rule returns
// a typed hold. A plan is only a proposal: the Manager re-reads the grant and simulates openPosition before sending.
func PlanOrder(p Params, in PlanInput) (Plan, *Hold) {
	side := in.Intent.Side
	hold := func(r HoldReason, by string) *Hold { return &Hold{Reason: r, DecidedBy: by, Side: side} }
	now := in.Market.Now

	// S2: the order book must have been rebuilt from chain, and the monitor must be watching.
	if !in.Synced || !in.MonitorFresh {
		return Plan{}, hold(HoldWaitingForChain, StageSafety)
	}
	// R34 and R35: the strategy's current blocks for this side.
	if b, ok := in.Blocks[side]; ok {
		return Plan{}, hold(b.holdReason(), b.By)
	}
	// R36: never post while nobody could collect the order.
	if in.KeeperAge < 0 || in.KeeperAge > p.KeeperStaleAfter() {
		h := hold(HoldKeeperDown, RuleKeeper)
		h.HeartbeatAgeS = -1
		if in.KeeperAge >= 0 {
			h.HeartbeatAgeS = int64(in.KeeperAge / time.Second)
		}
		return Plan{}, h
	}
	// R37: stock sessions.
	if in.Session != nil && (!in.Session.CanPlace(now) || in.Session.MustClose(now)) {
		return Plan{}, hold(HoldMarketClosed, RuleSession)
	}

	// The grant: live, ours, the configured pool and side.
	g, gc := in.Grant, in.GrantCfg
	if !side.Valid() || in.Intent.AmountIn == nil || in.Intent.AmountIn.Sign() <= 0 {
		return Plan{}, hold(HoldConfigError, StageSafety)
	}
	cfgSide, err1 := gc.SideValue()
	cfgVenue, err2 := gc.VenueValue()
	if err1 != nil || err2 != nil || !g.Exists() || g.Operator != in.Operator || g.Side != side || cfgSide != side ||
		g.Pool.Venue != cfgVenue || (g.Asset != g.Pool.Token0 && g.Asset != g.Pool.Token1) || g.Pool.TickSpacing <= 0 {
		return Plan{}, hold(HoldConfigError, StageSafety)
	}
	// The configured pool must be the grant's pool, or R31 and the anchor would read another pool's tick.
	wantPool := gc.PoolID
	if cfgVenue == VenueUniswapV3 {
		wantPool = V3PoolID(gc.Pool)
	}
	if in.GrantPoolID != wantPool || wantPool == (common.Hash{}) {
		return Plan{}, hold(HoldConfigError, StageSafety)
	}
	if g.Revoked || uint64(now.Unix()) >= g.Expiry {
		return Plan{}, hold(HoldPermitExpired, StageSafety)
	}
	// The runner's pool gate must be tighter than the vault's, and the vault must require minOffset >= Y.
	if p.MaxPoolGapBps >= int64(g.MaxPoolDeviationBps) || g.MinOffsetBps < g.MaxPoolDeviationBps ||
		g.MinOffsetBps >= g.MaxOffsetBps {
		return Plan{}, hold(HoldConfigError, StageSafety)
	}
	// Fresh prices.
	m := in.Market
	if m.AssetUsdE8 == nil || m.AssetUsdE8.Sign() <= 0 || m.QuoteUsdE8 == nil || m.QuoteUsdE8.Sign() <= 0 ||
		m.RefPriceE8 == nil || m.RefPriceE8.Sign() <= 0 || m.GasTokenUsdE8 == nil || m.GasTokenUsdE8.Sign() <= 0 ||
		now.Sub(m.OracleUpdatedAt) > p.MaxOracleAge.D() || m.RefAge < 0 || m.RefAge > p.MaxRefAge.D() {
		return Plan{}, hold(HoldPriceStale, StageSafety)
	}

	// One resting order per side, and the grant's own count.
	for _, o := range in.Open {
		if o.Side == side && !o.State.Terminal() {
			return Plan{}, hold(HoldOrderResting, RuleTTL)
		}
	}
	if g.OpenCount >= g.MaxOpenPositions {
		return Plan{}, hold(HoldOrderResting, StageSafety)
	}
	// R33 note: no chasing. A re-post needs a later tick than the cancel and stays within the episode's limit.
	if !in.LastCancelAt.IsZero() && !now.After(in.LastCancelAt) {
		return Plan{}, hold(HoldRepostLimit, RuleTTL)
	}
	if in.EpisodePlacements > p.MaxRepostsPerEpisode {
		return Plan{}, hold(HoldRepostLimit, RuleTTL)
	}
	if g.OpensLeft(uint64(now.Unix())) == 0 {
		return Plan{}, hold(HoldWindow, StageSafety)
	}

	// Sizing: shrink to the grant's open cap and remaining budget, and to the unwatched-exposure limit.
	depDec, depUsd := gc.QuoteDecimals, m.QuoteUsdE8
	if side == SideSell {
		depDec, depUsd = gc.AssetDecimals, m.AssetUsdE8
	}
	amount := new(big.Int).Set(in.Intent.AmountIn)
	notional := UsdE6(amount, depDec, depUsd)
	openTotal := new(big.Int)
	for _, o := range in.Open {
		if !o.State.Terminal() && o.NotionalE6 != nil {
			openTotal.Add(openTotal, o.NotionalE6)
		}
	}
	unwatched := subFloor0(big.NewInt(p.MaxUnwatchedUsdE6), openTotal)
	caps := []struct {
		v *big.Int
		r HoldReason
	}{
		{g.RemainingBudgetUsdE6(), HoldBudgetSpent},
		{g.OpenHeadroomUsdE6(), HoldOrderResting},
		{unwatched, HoldUnwatchedLimit},
	}
	minOrder := big.NewInt(p.MinOrderUsdE6)
	for _, c := range caps {
		if notional.Cmp(c.v) <= 0 {
			continue
		}
		if c.v.Cmp(minOrder) < 0 {
			h := hold(c.r, StageSafety)
			if c.r == HoldUnwatchedLimit {
				h.NotionalE6, h.MinimumE6 = new(big.Int).Add(openTotal, notional), big.NewInt(p.MaxUnwatchedUsdE6)
			}
			return Plan{}, h
		}
		amount = AmountForUsdE6(c.v, depDec, depUsd)
		notional = UsdE6(amount, depDec, depUsd)
	}

	// Tick space. Everything below is in asset ticks, rising with the asset price.
	a0 := g.AssetIsToken0()
	s := g.Pool.TickSpacing
	// The vault's oracle tick is a floor tick: the true price lies in [oracleTick, oracleTick+1] in pool ticks. In
	// asset ticks that interval is [oLo, oHi]. Every bound uses the end that is conservative for it, as the vault
	// does: a near edge clears minOffset from both ends, a far edge stays within maxOffset of both.
	oLo, oHi := in.OracleTick, in.OracleTick+1
	if !a0 {
		oLo, oHi = -in.OracleTick-1, -in.OracleTick
	}
	oracleT := oLo
	if side == SideSell {
		oracleT = oHi
	}
	poolT := AssetTick(in.PoolTick, a0)
	refF, err := AssetTickOfPrice(m.RefPriceE8, gc.AssetDecimals, gc.QuoteDecimals)
	if err != nil {
		return Plan{}, hold(HoldPriceStale, StageSafety)
	}
	refT := int32(math.Round(refF))

	// R31: the pool must be in line with both Chainlink and REF.
	gap := max(absDiff(poolT, oLo), absDiff(poolT, oHi), absDiff(poolT, refT))
	if gap > p.MaxPoolGapBps {
		h := hold(HoldPoolOffOracle, RulePoolSanity)
		h.GapBps, h.LimitBps = gap, p.MaxPoolGapBps
		return Plan{}, h
	}

	// R30: the anchor is the least favourable of Chainlink, REF, and the pool for this side.
	anchorT, src := oracleT, "chainlink"
	if side == SideBuy {
		if refT < anchorT {
			anchorT, src = refT, "ref"
		}
		if poolT < anchorT {
			anchorT, src = poolT, "pool"
		}
	} else {
		if refT > anchorT {
			anchorT, src = refT, "ref"
		}
		if poolT > anchorT {
			anchorT, src = poolT, "pool"
		}
	}
	minOff, maxOff := int32(g.MinOffsetBps), int32(g.MaxOffsetBps)
	maxW := floorTo(min(p.WidthBps, int32(g.MaxWidthBps)), s)
	if maxW < s {
		return Plan{}, hold(HoldConfigError, RulePlace)
	}
	var near, far int32
	if side == SideBuy {
		near = min(anchorT-p.NearOffsetBps, oLo-minOff, poolT-1)
		near = floorTo(near, s)
		far = floorTo(near-p.WidthBps, s)
		if near-far > maxW {
			far = near - maxW
		}
		if lim := oHi - maxOff; far < lim {
			far = ceilTo(lim, s)
		}
		if far >= near {
			return Plan{}, hold(HoldConfigError, RulePlace)
		}
	} else {
		near = max(anchorT+p.NearOffsetBps, oHi+minOff, poolT+1)
		near = ceilTo(near, s)
		far = ceilTo(near+p.WidthBps, s)
		if far-near > maxW {
			far = near + maxW
		}
		if lim := oLo + maxOff; far > lim {
			far = floorTo(lim, s)
		}
		if far <= near {
			return Plan{}, hold(HoldConfigError, RulePlace)
		}
	}
	loA, hiA := min(near, far), max(near, far)
	tl, tu := loA, hiA
	if !a0 {
		tl, tu = -hiA, -loA
	}
	if tl < MinTick || tu > MaxTick {
		return Plan{}, hold(HoldConfigError, RulePlace)
	}

	// R32: gas for open plus close must be small next to the notional, and the order must reach the minimum.
	gasOpenE6, gasCloseE6 := gasUsd(p.OpenGasUnits, in.Fee, m.GasTokenUsdE8), gasUsd(p.CloseGasUnits, in.Fee, m.GasTokenUsdE8)
	gasE6 := new(big.Int).Add(gasOpenE6, gasCloseE6)
	if notional.Cmp(minOrder) < 0 ||
		new(big.Int).Mul(gasE6, big.NewInt(10_000)).Cmp(new(big.Int).Mul(notional, big.NewInt(p.GasCapBps))) > 0 {
		h := hold(HoldOrderTooSmall, RuleGas)
		h.NotionalE6, h.MinimumE6, h.GasE6 = notional, minOrder, gasE6
		return Plan{}, h
	}
	// Daily gas budget, with every open order's close reserved first.
	need := new(big.Int).Set(gasOpenE6)
	need.Add(need, new(big.Int).Mul(gasCloseE6, big.NewInt(int64(countOpen(in.Open)+1))))
	spent := in.GasSpentTodayE6
	if spent == nil {
		spent = new(big.Int)
	}
	if new(big.Int).Add(spent, need).Cmp(big.NewInt(p.DailyGasBudgetUsdE6)) > 0 {
		h := hold(HoldOperatorGasLow, RuleGas)
		h.GasE6 = need
		return Plan{}, h
	}

	ttl := p.TTL.D()
	if age := time.Duration(g.MaxPositionAge) * time.Second; age < ttl {
		ttl = age
	}
	var anchorPrice *big.Int
	switch src {
	case "chainlink":
		anchorPrice = QuotePerAssetE8(m.AssetUsdE8, m.QuoteUsdE8)
	case "ref":
		anchorPrice = new(big.Int).Set(m.RefPriceE8)
	default:
		anchorPrice = PriceE8OfAssetTick(poolT, gc.AssetDecimals, gc.QuoteDecimals)
	}
	poolID := gc.PoolID
	if cfgVenue == VenueUniswapV3 {
		poolID = V3PoolID(gc.Pool)
	}
	rules := make([]RuleCheck, 0, 8)
	for _, id := range []string{RulePlace, RulePoolSanity, RuleGas, RuleTTL, RuleSideBlocked, RuleShareFilled, RuleKeeper, RuleSession} {
		rules = append(rules, RuleCheck{ID: id, OK: true})
	}
	return Plan{
		GrantID: new(big.Int).Set(gc.GrantID), Side: side, Venue: cfgVenue, PoolID: poolID, FeePips: g.Pool.Fee,
		TickSpacing: s, TickLower: tl, TickUpper: tu, NearAssetTick: near, FarAssetTick: far,
		BandLowE8:     PriceE8OfAssetTick(loA, gc.AssetDecimals, gc.QuoteDecimals),
		BandHighE8:    PriceE8OfAssetTick(hiA, gc.AssetDecimals, gc.QuoteDecimals),
		Anchor:        Anchor{Src: src, PriceE8: anchorPrice},
		OraclePriceE8: QuotePerAssetE8(m.AssetUsdE8, m.QuoteUsdE8), OracleFeed: m.OracleFeed,
		OracleRoundID: m.OracleRoundID, RefPriceE8: new(big.Int).Set(m.RefPriceE8), RefAgeS: int64(m.RefAge / time.Second),
		PoolGapBps: gap, NearOffsetBps: absDiff(near, oracleT), WidthBps: absDiff(far, near),
		AmountIn: amount, NotionalE6: notional, TTL: ttl, CancelAt: now.Add(ttl), GasEstE6: gasE6,
		ParamsHash: in.Intent.ParamsHash, DecisionSequence: in.Intent.DecisionSequence, Episode: in.Intent.Episode,
		Rules: rules,
	}, nil
}

func absDiff(a, b int32) int64 {
	d := int64(a) - int64(b)
	if d < 0 {
		return -d
	}
	return d
}

func countOpen(orders []*Order) int {
	n := 0
	for _, o := range orders {
		if !o.State.Terminal() {
			n++
		}
	}
	return n
}

// gasUsd is units × fee per gas plus one L1 data fee, valued at the gas token's USD price.
func gasUsd(units uint64, f FeeQuote, gasTokenUsdE8 *big.Int) *big.Int {
	wei := new(big.Int)
	if f.FeePerGasWei != nil {
		wei.Mul(new(big.Int).SetUint64(units), f.FeePerGasWei)
	}
	if f.L1FeeWei != nil {
		wei.Add(wei, f.L1FeeWei)
	}
	return UsdE6(wei, 18, gasTokenUsdE8)
}

// GasCostUsdE6 values a receipt's gas cost in wei at the gas token's USD price.
func GasCostUsdE6(costWei, gasTokenUsdE8 *big.Int) *big.Int { return UsdE6(costWei, 18, gasTokenUsdE8) }

// Exposure is what a Farmhand's resting orders would do to its book if they all filled (R35). Strategies size and
// apply their exposure band with these figures, counting resting orders as filled.
type Exposure struct {
	// AssetIfFilled is the asset that resting buy orders would buy, at their band midpoints.
	AssetIfFilled *big.Int
	// QuoteReserved is the quote locked in resting buy orders.
	QuoteReserved *big.Int
	// AssetReserved is the asset locked in resting sell orders.
	AssetReserved *big.Int
	// QuoteIfFilled is the quote resting sell orders would return, at their band midpoints.
	QuoteIfFilled *big.Int
}

// ExposureIfFilled sums resting orders as if filled at the middle of their bands.
func ExposureIfFilled(orders []*Order, assetDecimals, quoteDecimals uint8) Exposure {
	e := Exposure{AssetIfFilled: new(big.Int), QuoteReserved: new(big.Int), AssetReserved: new(big.Int), QuoteIfFilled: new(big.Int)}
	for _, o := range orders {
		if o.State.Terminal() || o.AmountIn == nil || o.BandLowE8 == nil || o.BandHighE8 == nil {
			continue
		}
		mid := new(big.Int).Add(o.BandLowE8, o.BandHighE8)
		mid.Rsh(mid, 1)
		if mid.Sign() <= 0 {
			continue
		}
		scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(assetDecimals)), nil)
		qscale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(quoteDecimals)), nil)
		if o.Side == SideBuy {
			e.QuoteReserved.Add(e.QuoteReserved, o.AmountIn)
			// asset = quote / price, in raw units.
			v := new(big.Int).Mul(o.AmountIn, scale)
			v.Mul(v, big.NewInt(E8))
			v.Quo(v, new(big.Int).Mul(mid, qscale))
			e.AssetIfFilled.Add(e.AssetIfFilled, v)
		} else {
			e.AssetReserved.Add(e.AssetReserved, o.AmountIn)
			v := new(big.Int).Mul(o.AmountIn, mid)
			v.Mul(v, qscale)
			v.Quo(v, new(big.Int).Mul(scale, big.NewInt(E8)))
			e.QuoteIfFilled.Add(e.QuoteIfFilled, v)
		}
	}
	return e
}
