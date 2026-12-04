package strategy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"time"

	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/book"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/news"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/signals"
)

// Weathervane, the rules-led, model-checked BTC accumulator. Its pieces are separate and reusable: the safety gate
// (wxSafety), the safeguards (EvaluateGuards), the almanac (Score), the guide rules (GuideRules), the model's
// situation labels (SituationOf), the post-model rules (PostRules), and sizing (SizeTrade). Decide runs them in the
// specification's precedence order; the first "no" wins and hold always wins.

const (
	// NameWeathervane is the registry key.
	NameWeathervane = "rules.weathervane"
	// WxRulebook and WxVersion name the rulebook; the model's mandate and rubric are keyed by WxRulebook.
	WxRulebook = "weathervane-btc"
	WxVersion  = "1.1.0"
	// WxModelID identifies the rulebook in reports, as model {name: "rules", id: WxModelID}.
	WxModelID = "weathervane-btc-1.1.0"
)

// WxParams are Weathervane's settings. Amounts are quote base units; the defaults are the Hedera testnet profile.
type WxParams struct {
	Phase   Phase
	Network Network
	Guards  WxGuardParams
	// QuoteDecimals and BaseDecimals are tUSDC (6) and tWBTC (8).
	QuoteDecimals uint8
	BaseDecimals  uint8
	// MinTradeQuote is the smallest trade ($5).
	MinTradeQuote *big.Int
	// BuyCeilingBps and SellFloorBps bound the share after a trade.
	BuyCeilingBps int64
	SellFloorBps  int64
	// WindowSeconds and WindowLimit are the runner's own rolling execution check across both grants.
	WindowSeconds int64
	WindowLimit   int
	// MaxFeedAgeSeconds bounds X1; MaxPegGapBps bounds X2; MinGasTrades is the operator's gas floor.
	MaxFeedAgeSeconds int64
	MaxPegGapBps      int64
	MinGasTrades      int64
	// CostBps is the per-side cost (X10) and CostLimitBps R28's limit.
	CostBps      int64
	CostLimitBps int64
	// Notes are the owner's notes for the model (at most 280 characters).
	Notes string
	// Rubric is the model's question set. Phase C needs RubricScore for R10.
	Rubric provider.Rubric
}

// DefaultWxParams is the Hedera testnet profile (tUSDC/tWBTC through the OracleSwapAdapter on chain 296), Phase A.
func DefaultWxParams() WxParams {
	return WxParams{
		Phase: PhaseA, Network: NetworkTestnet, Guards: DefaultWxGuardParams(), QuoteDecimals: 6, BaseDecimals: 8,
		MinTradeQuote: big.NewInt(5_000_000), BuyCeilingBps: 6000, SellFloorBps: 3500,
		WindowSeconds: 21600, WindowLimit: 2, MaxFeedAgeSeconds: 90000, MaxPegGapBps: 100, MinGasTrades: 5,
		CostBps: 50, CostLimitBps: 100, Rubric: provider.RubricChecks,
	}
}

// Validate checks the settings. Mainnet is refused until the Base profile (R28 against REF, G8 live) exists.
func (p WxParams) Validate() error {
	if !p.Phase.Valid() {
		return fmt.Errorf("unknown phase %q", p.Phase)
	}
	if p.Network != NetworkTestnet {
		return errors.New("rules.weathervane has only the Hedera testnet profile")
	}
	if err := p.Guards.Validate(); err != nil {
		return err
	}
	if p.MinTradeQuote == nil || p.MinTradeQuote.Sign() <= 0 || p.QuoteDecimals > 36 || p.BaseDecimals > 36 {
		return errors.New("invalid amounts or decimals")
	}
	if p.BuyCeilingBps <= p.SellFloorBps || p.BuyCeilingBps > 10_000 || p.SellFloorBps < 0 {
		return errors.New("invalid share band")
	}
	if p.WindowSeconds <= 0 || p.WindowLimit < 1 || p.MaxFeedAgeSeconds <= 0 || p.MaxPegGapBps <= 0 || p.MinGasTrades < 0 ||
		p.CostBps < 0 || p.CostLimitBps <= 0 {
		return errors.New("invalid safety gate settings")
	}
	if !p.Rubric.Valid() {
		return fmt.Errorf("unknown rubric %q", p.Rubric)
	}
	if p.Phase == PhaseC && p.Rubric != provider.RubricScore {
		return errors.New("phase C needs the score rubric for R10")
	}
	return provider.CheckModelNotes(p.Notes)
}

// ParamsHash is keccak256 of the rulebook settings, the rubric, and the news hashes. Any change (including the
// phase) is a new rulebook.
func (p WxParams) ParamsHash() string {
	doc := struct {
		Rulebook, Version   string
		Params              WxParams
		Rubric              []provider.Criterion
		Taxonomy, Sources   string
		FOMCTable, ModelPin string
	}{WxRulebook, WxVersion, p, provider.Rubrics[WxRulebook], news.TaxonomyHash, news.SourceListHash, news.FOMCTableHash, provider.OpenRouterModel}
	b, err := json.Marshal(doc)
	if err != nil {
		return ""
	}
	return crypto.Keccak256Hash(b).Hex()
}

// EvidenceGate decides whether Phase C may start. All four conditions must hold.
type EvidenceGate interface {
	PhaseCEvidence() Evidence
}

// Evidence is the Phase C gate's input.
type Evidence struct {
	// StabilityPassed: about 200 states x 15 asks x both orders, no criterion flipping more than 10% near its
	// cut-points (StabilityTest).
	StabilityPassed bool
	// AnchorsFrozen: the 20 anchor states are frozen and re-asked daily without drift (AnchorDrift).
	AnchorsFrozen bool
	// OrderProbePassed: the order probe shows the option order reaches the model (OrderProbe).
	OrderProbePassed bool
	// Confirmed and Vetoed count firm-lean ticks the model confirmed or vetoed in shadow; ConfirmedEdgeBps is the
	// mean 48-hour forward REF return in the lean direction of confirmed ticks minus that of vetoed ticks.
	Confirmed, Vetoed int
	ConfirmedEdgeBps  int64
}

// Missing lists the unmet conditions.
func (e Evidence) Missing() []string {
	var m []string
	if !e.StabilityPassed {
		m = append(m, "stability-test")
	}
	if !e.AnchorsFrozen {
		m = append(m, "anchor-states")
	}
	if !e.OrderProbePassed {
		m = append(m, "order-probe")
	}
	if e.Confirmed < 30 || e.Vetoed < 30 || e.ConfirmedEdgeBps < 100 {
		m = append(m, "shadow-forward-returns")
	}
	return m
}

// NoEvidence is the gate until the evidence pipeline exists: Phase C is refused.
//
// TODO(weathervane): build the evidence from recorded Phase B shadow ticks: run StabilityTest and OrderProbe on
// recorded borderline states, freeze the anchor states and run AnchorDrift daily, join each confirmed or vetoed
// firm-lean tick with the REF 48 hours later, and only then return real Evidence. The historical replay is extra
// evidence, never a substitute for live shadow data.
type NoEvidence struct{}

func (NoEvidence) PhaseCEvidence() Evidence { return Evidence{} }

// WxGrant is one grant's state at the snapshot block. Remaining and PerTradeCap are in the grant's input token.
type WxGrant struct {
	Live        bool
	ExpiresAt   time.Time
	Remaining   *big.Int
	PerTradeCap *big.Int
}

// WxTick is everything Weathervane reads on one tick. Chain facts come from the snapshot block; market signals and
// news are typed readings; nothing is free text.
type WxTick struct {
	Block                 uint64
	BuyGrant, SellGrant   WxGrant
	VaultQuote, VaultBase *big.Int
	AdapterQuote          *big.Int
	AdapterBase           *big.Int
	OperatorGasTrades     int64
	FeedPriceE8           int64
	FeedUpdatedAt         time.Time
	PegPriceE8            int64
	Book                  *book.Book
	BookThrough           uint64
	PriceBaselineE8       int64
	PriceDayAgoE8         int64
	FieldSamples          []FieldSample
	Market                signals.Market
	News                  news.Facts
}

// WxModelTrace is the model step of a trace. It carries probabilities and hashes only.
type WxModelTrace struct {
	Asked       bool                `json:"asked"`
	Shadow      bool                `json:"shadow"`
	Cached      bool                `json:"cached"`
	RequestHash string              `json:"requestHash,omitempty"`
	Choice      decision.Choice     `json:"choice,omitempty"`
	PBps        int64               `json:"pBps"`
	PRevBps     int64               `json:"pRevBps"`
	Post        *PostResult         `json:"post,omitempty"`
	Hold        HoldReason          `json:"hold,omitempty"`
	Situation   *provider.Situation `json:"situation,omitempty"`
	HealthBad   int                 `json:"healthBad"`
}

// WxInputs are the derived signal values, for the journal.
type WxInputs struct {
	ShareBps    int64    `json:"shareBps"`
	TrendBps    int64    `json:"trendBps"`
	StretchBps  int64    `json:"stretchBps"`
	DayMoveBps  int64    `json:"dayMoveBps"`
	FeedRefGap  int64    `json:"feedRefGapBps"`
	TypicalBps  int64    `json:"typicalMoveBps"`
	FundingE2   *int64   `json:"fundingE2,omitempty"`
	Weather     Weather  `json:"weather"`
	Missing     []string `json:"missing,omitempty"`
	PairValueE6 int64    `json:"pairValueE6"`
}

// WxTrace is one tick's full decision trace: every stage's result, whether or not it decided.
type WxTrace struct {
	Rulebook   string        `json:"rulebook"`
	Version    string        `json:"version"`
	Phase      Phase         `json:"phase"`
	ParamsHash string        `json:"paramsHash"`
	At         time.Time     `json:"at"`
	Block      uint64        `json:"block"`
	Safety     []RuleResult  `json:"safety"`
	Guards     *GuardOutcome `json:"guards,omitempty"`
	Inputs     *WxInputs     `json:"inputs,omitempty"`
	Almanac    *Almanac      `json:"almanac,omitempty"`
	Allowed    *Allowed      `json:"allowed,omitempty"`
	News       news.Facts    `json:"news"`
	Model      *WxModelTrace `json:"model,omitempty"`
	Sizing     *WxSize       `json:"sizing,omitempty"`
	Verdict    Verdict       `json:"verdict"`
	Stage      string        `json:"stage"`
}

// Weathervane is the registered strategy. It keeps the guard state and model health between ticks; one instance
// serves one Farmhand and is not safe for concurrent ticks.
type Weathervane struct {
	p        WxParams
	hash     string
	model    provider.Provider
	log      GuardLog
	resume   ResumeVerifier
	health   *ModelHealth
	guard    WxGuardState
	restored bool
	last     WxTrace
}

// NewWeathervane validates the settings. Phases B and C need a decision provider; Phase C also needs the evidence
// gate to pass.
func NewWeathervane(p WxParams, model provider.Provider, log GuardLog, gate EvidenceGate) (*Weathervane, error) {
	if err := p.Validate(); err != nil {
		return nil, err
	}
	if log == nil {
		return nil, errors.New("rules.weathervane needs a guard log")
	}
	switch p.Phase {
	case PhaseB, PhaseC:
		if model == nil {
			return nil, fmt.Errorf("phase %s needs a decision provider", p.Phase)
		}
	}
	if p.Phase == PhaseC {
		if gate == nil {
			gate = NoEvidence{}
		}
		if missing := gate.PhaseCEvidence().Missing(); len(missing) > 0 {
			return nil, fmt.Errorf("phase C is gated: missing %v", missing)
		}
	}
	if p.Phase == PhaseA {
		model = nil
	}
	return &Weathervane{p: p, hash: p.ParamsHash(), model: model, log: log, resume: NoResumeVerifier{},
		health: NewModelHealth(p.Guards.G7Asks, p.Guards.G7MaxBad)}, nil
}

func (w *Weathervane) Name() string  { return NameWeathervane }
func (w *Weathervane) Model() string { return WxModelID }
func (w *Weathervane) Kind() Kind    { return KindRules }

// LastTrace returns the trace of the latest Decide.
func (w *Weathervane) LastTrace() WxTrace { return w.last }

// GuardState returns the current guard state.
func (w *Weathervane) GuardState() WxGuardState { return w.guard }

// Resume asks the resume verifier to lift a park. With NoResumeVerifier it always fails and the park stays.
func (w *Weathervane) Resume(ctx context.Context, r FarmhandResume, now time.Time) error {
	return w.guard.Resume(ctx, w.resume, r, now)
}

func usable(g WxGrant, now time.Time, min *big.Int) (live, funded bool) {
	live = g.Live && now.Before(g.ExpiresAt)
	funded = g.Remaining != nil && min != nil && g.Remaining.Cmp(min) >= 0
	return
}

// Decide runs one tick. It returns buy, sell, or a typed hold; LastTrace has every stage.
func (w *Weathervane) Decide(ctx context.Context, in Input) (Verdict, error) {
	tr := WxTrace{Rulebook: WxRulebook, Version: WxVersion, Phase: w.p.Phase, ParamsHash: w.hash, At: in.Now}
	v, err := w.decide(ctx, in, &tr)
	if verr := v.Validate(); verr != nil {
		v, err = hold(HoldConfigError, "output"), verr
	}
	tr.Verdict = v
	if tr.Stage == "" {
		tr.Stage = v.DecidedBy
	}
	w.last = tr
	return v, err
}

func (w *Weathervane) decide(ctx context.Context, in Input, tr *WxTrace) (Verdict, error) {
	t, now, p := in.Wx, in.Now, w.p
	if t == nil || now.IsZero() {
		return hold(HoldConfigError, "input"), errors.New("rules.weathervane needs tick facts and time")
	}
	tr.Block, tr.News = t.Block, t.News
	for _, v := range []*big.Int{t.VaultQuote, t.VaultBase, t.AdapterQuote, t.AdapterBase} {
		if v == nil || v.Sign() < 0 {
			return hold(HoldConfigError, "input"), errors.New("rules.weathervane facts are incomplete")
		}
	}
	safe := func(id string, ok bool) bool {
		res := "pass"
		if !ok {
			res = "hold"
		}
		tr.Safety = append(tr.Safety, RuleResult{ID: id, Result: res})
		return ok
	}

	// S1: the chain book and the guard history.
	if !safe("S1.book", t.Book != nil) {
		return hold(HoldWaitingForIndexer, "S1.book"), nil
	}
	if !w.restored || w.guard.State == GuardWaiting {
		w.guard = Restore(ctx, w.log, t.Book.Hire)
		w.restored = w.guard.State != GuardWaiting
	}
	if !safe("S1.guard", w.guard.State != GuardWaiting) {
		return hold(HoldWaitingForIndexer, "S1.guard"), nil
	}

	// S2: the safety gate.
	buyLive, buyFunded := usable(t.BuyGrant, now, p.MinTradeQuote)
	minBase := big.NewInt(1)
	sellLive, sellFunded := usable(t.SellGrant, now, minBase)
	if !safe("S2.permit", buyLive || sellLive) {
		return hold(HoldPermitExpired, "S2.permit"), nil
	}
	if !safe("S2.budget", (buyLive && buyFunded) || (sellLive && sellFunded)) {
		return hold(HoldBudgetSpent, "S2.budget"), nil
	}
	recent := 0
	for _, f := range t.Book.Fills {
		if !f.Time.After(now) && now.Sub(f.Time) < time.Duration(p.WindowSeconds)*time.Second {
			recent++
		}
	}
	if !safe("S2.window", recent < p.WindowLimit) {
		return hold(HoldWindow, "S2.window"), nil
	}
	if !safe("S2.feed", t.FeedPriceE8 > 0 && age(now, t.FeedUpdatedAt) <= p.MaxFeedAgeSeconds) {
		return hold(HoldPriceStale, "S2.feed"), nil
	}
	if !safe("S2.peg", t.PegPriceE8 > 0 && !gapExceeds(t.PegPriceE8, 100_000_000, p.MaxPegGapBps)) {
		return hold(HoldRuleBlock, "S2.peg"), nil
	}
	if !safe("S2.gas", t.OperatorGasTrades >= p.MinGasTrades) {
		return hold(HoldOperatorGasLow, "S2.gas"), nil
	}

	// S3: safeguards, from the chain book.
	sz := w.sizeInputs(t, TierSmallBps)
	fieldE6 := quoteE6(new(big.Int).Add(t.VaultQuote, sz.baseToQuote(t.VaultBase)), p.QuoteDecimals)
	gout := EvaluateGuards(p.Guards, w.guard, GuardInputs{
		Now: now, Book: *t.Book, PriceNowE8: t.FeedPriceE8, PriceBaselineE8: t.PriceBaselineE8, PriceDayAgoE8: t.PriceDayAgoE8,
		FieldNowE6: fieldE6, FieldSamples: t.FieldSamples, ThroughBlock: t.BookThrough,
	}, w.hash)
	tr.Guards = &gout
	for _, r := range gout.Trips {
		// The state holds even if the report cannot be stored; the next restart then waits or re-derives it.
		_ = w.log.Append(ctx, r)
	}
	w.guard = gout.State
	switch {
	case w.guard.State == GuardParked:
		v := hold(HoldGuardParked, w.guard.By)
		if len(gout.Trips) > 0 && gout.Trips[len(gout.Trips)-1].State == GuardParked {
			v.Trip = &GuardTrip{ID: w.guard.By, State: GuardParked}
		}
		return v, nil
	case gout.WaitBy != "":
		return hold(HoldWaitingForIndexer, gout.WaitBy), nil
	case w.guard.State == GuardPaused && now.Before(w.guard.Until):
		v := hold(HoldGuardPaused, w.guard.By)
		v.NextLookAt = w.guard.Until
		if len(gout.Trips) > 0 {
			v.Trip = &GuardTrip{ID: w.guard.By, State: GuardPaused}
		}
		return v, nil
	}

	// S4: signals and the almanac, always computed.
	facts, almIn, inputs := w.facts(t, now)
	tr.Inputs = &inputs
	alm := Score(almIn)
	if len(facts.Missing) > 0 {
		// Unknown inputs never make a lean, even on the published board.
		alm.Lean = decision.ChoiceHold
	}
	tr.Almanac = &alm

	// S5: guide rules, after the sides the safety gate and safeguards removed.
	allowed := GuideRules(facts, alm.SellTest.Score)
	switch {
	case !buyLive:
		restrictSide(&allowed, true, "S2.buy-permit")
	case !buyFunded:
		restrictSide(&allowed, true, "S2.buy-budget")
	case gout.NoBuyBy != "":
		restrictSide(&allowed, true, gout.NoBuyBy)
	}
	switch {
	case !sellLive:
		restrictSide(&allowed, false, "S2.sell-permit")
	case !sellFunded:
		restrictSide(&allowed, false, "S2.sell-budget")
	case gout.NoSellBy != "":
		restrictSide(&allowed, false, gout.NoSellBy)
	}
	tr.Allowed = &allowed

	// S5b: the almanac gate.
	v := phaseAVerdict(alm, allowed)
	tier := int64(0)
	if v.Choice != decision.ChoiceHold {
		tier = TierSmallBps
	}

	// S6-S8: the decision model.
	ask := false
	switch p.Phase {
	case PhaseB:
		ask = allowed.Buy || allowed.Sell
	case PhaseC:
		ask = v.Choice != decision.ChoiceHold
	}
	if ask && w.model != nil {
		mt, reading := w.askModel(ctx, facts, almIn, allowed)
		tr.Model = mt
		mt.Shadow = p.Phase == PhaseB
		if alm.Lean != decision.ChoiceHold {
			post := PostRules(alm.Lean, reading, facts.Weather)
			mt.Post = &post
		}
		if p.Phase == PhaseC {
			switch {
			case !w.health.Healthy():
				return hold(HoldModelUnavailable, "G7"), nil
			case mt.Post == nil:
				return hold(HoldConfigError, "S8"), errors.New("model asked without a firm lean")
			case !mt.Post.Pass:
				return hold(mt.Post.Hold, mt.Post.By), nil
			}
			tier = mt.Post.TierBps
			v.Confidence = float64(min(mt.Post.PBps, mt.Post.PRevBps)) / 1e4
			v.DecidedBy = "R12"
		}
	}
	if v.Choice == decision.ChoiceHold {
		return v, nil
	}

	// S9: sizing.
	size, err := SizeTrade(v.Choice, w.sizeInputs(t, tier))
	if err != nil {
		return hold(HoldConfigError, "S9"), err
	}
	tr.Sizing = &size
	if size.TooSmall {
		return hold(HoldTooSmall, "S9"), nil
	}
	// The adapter must be able to pay out the trade.
	if v.Choice == decision.ChoiceBuy && t.AdapterBase.Cmp(sz.quoteToBase(size.AmountIn)) < 0 ||
		v.Choice == decision.ChoiceSell && t.AdapterQuote.Cmp(size.QuoteValue) < 0 {
		return hold(HoldAdapterInventory, "S2.inventory"), nil
	}
	return v, nil
}

// restrictSide removes a side for an earlier-stage reason (safety gate or safeguard). It names that stage even when a
// later rule would also have removed the side, because the earlier stage takes precedence.
func restrictSide(a *Allowed, buy bool, by string) {
	if buy {
		a.Buy, a.BuyBlockedBy = false, by
	} else {
		a.Sell, a.SellBlockedBy = false, by
	}
	if !a.Buy && !a.Sell {
		a.HoldBy, a.HoldReason = by, ruleHoldReason(by)
	}
}

func quoteE6(q *big.Int, dec uint8) int64 {
	r := new(big.Rat).SetFrac(q, pow10i(dec))
	return book.ToE6(r)
}

func (w *Weathervane) sizeInputs(t *WxTick, tier int64) WxSizeInputs {
	z := func(v *big.Int) *big.Int {
		if v == nil {
			return new(big.Int)
		}
		return v
	}
	return WxSizeInputs{
		TierBps: max(tier, 1), CapQuote: z(t.BuyGrant.PerTradeCap), BuyBudgetLeft: z(t.BuyGrant.Remaining),
		SellBudgetLeft: z(t.SellGrant.Remaining), SellCapBase: z(t.SellGrant.PerTradeCap), VaultQuote: t.VaultQuote,
		VaultBase: t.VaultBase, PriceE8: max(t.FeedPriceE8, 1), QuoteDecimals: w.p.QuoteDecimals, BaseDecimals: w.p.BaseDecimals,
		MinQuote: w.p.MinTradeQuote, BuyCeilingBps: w.p.BuyCeilingBps, SellFloorBps: w.p.SellFloorBps,
	}
}

// bpsOf is (a/b - 1) in bps, truncated toward zero.
func bpsOf(a, b int64) int64 {
	if b <= 0 {
		return 0
	}
	d := new(big.Int).Mul(big.NewInt(a-b), big.NewInt(10_000))
	return d.Quo(d, big.NewInt(b)).Int64()
}

// facts derives the guide-rule facts and almanac inputs. Every essential input that is unknown is listed in Missing,
// and R1 then holds.
func (w *Weathervane) facts(t *WxTick, now time.Time) (WxFacts, AlmanacInputs, WxInputs) {
	m := t.Market
	var missing []string
	need := func(name string, ok bool) {
		if !ok {
			missing = append(missing, name)
		}
	}
	feedOK := t.FeedPriceE8 > 0 && age(now, t.FeedUpdatedAt) <= w.p.MaxFeedAgeSeconds
	need("X1", feedOK)
	need("REF", m.RefE8 > 0)
	need("DAILY", m.MA7E8 > 0 && m.MA30E8 > 0)
	need("T4", m.DayAgoE8 > 0)
	need("X9", m.RVKnown)
	need("X11", m.TypicalKnown)
	sz := w.sizeInputs(t, TierSmallBps)
	baseVal := sz.baseToQuote(t.VaultBase)
	pair := new(big.Int).Add(t.VaultQuote, baseVal)
	need("SHARE", pair.Sign() > 0 && feedOK)
	in := WxInputs{Missing: missing, FundingE2: m.FundingE2, TypicalBps: m.TypicalMoveBps, PairValueE6: quoteE6(pair, w.p.QuoteDecimals)}
	if pair.Sign() > 0 {
		in.ShareBps = new(big.Int).Quo(new(big.Int).Mul(baseVal, big.NewInt(10_000)), pair).Int64()
	}
	// A ratio with an unknown side stays 0 (neutral) and is listed in Missing.
	if m.MA7E8 > 0 && m.MA30E8 > 0 {
		in.TrendBps = bpsOf(m.MA7E8, m.MA30E8)
	}
	if m.RefE8 > 0 && m.MA7E8 > 0 {
		in.StretchBps = bpsOf(m.RefE8, m.MA7E8)
	}
	if m.RefE8 > 0 && m.DayAgoE8 > 0 {
		in.DayMoveBps = bpsOf(m.RefE8, m.DayAgoE8)
	}
	if m.RefE8 > 0 && t.FeedPriceE8 > 0 {
		in.FeedRefGap = bpsOf(t.FeedPriceE8, m.RefE8)
		if in.FeedRefGap < 0 {
			in.FeedRefGap = -in.FeedRefGap
		}
	}
	in.Weather = WeatherUnknown
	if m.RVKnown {
		in.Weather = WeatherOf(m.RV, m.RVMedian, m.DVOL)
	}
	f := WxFacts{
		Now: now, Missing: missing, FeedKnown: feedOK, RefAt: m.RefAt, CandlesAt: m.CandlesAt, TrendKnown: m.MA7E8 > 0 && m.MA30E8 > 0,
		Weather: in.Weather, StretchBps: in.StretchBps, ShareBps: in.ShareBps, FeedRefGap: in.FeedRefGap, TypicalMove: in.TypicalBps,
		CostBps: w.p.CostBps, CostLimitBps: w.p.CostLimitBps,
		LastBuyAt: t.Book.LastFill(book.SideBuy, now), LastSellAt: t.Book.LastFill(book.SideSell, now),
		NewsHealthy: t.News.Healthy, SevereNews: t.News.SevereFlag, MacroWindow: t.News.MacroWindow, NewsStorm: t.News.Storm,
	}
	a := AlmanacInputs{TrendBps: in.TrendBps, StretchBps: in.StretchBps, ShareBps: in.ShareBps, DayMoveBps: in.DayMoveBps, FundingE2: m.FundingE2}
	return f, a, in
}

// askModel asks the decision model with the allowed set and records G7 health for live asks.
func (w *Weathervane) askModel(ctx context.Context, f WxFacts, a AlmanacInputs, allowed Allowed) (*WxModelTrace, ShadowReading) {
	mt := &WxModelTrace{Asked: true}
	if f.Weather != WeatherCalm && f.Weather != WeatherNormal && f.Weather != WeatherStormy {
		mt.Hold = HoldConfigError
		return mt, ShadowReading{Unavailable: true}
	}
	sit := SituationOf(f, a)
	mt.Situation = &sit
	opts := []decision.Choice{decision.ChoiceHold}
	if allowed.Buy {
		opts = append(opts, decision.ChoiceBuy)
	}
	if allowed.Sell {
		opts = append(opts, decision.ChoiceSell)
	}
	ans, err := w.model.Decide(ctx, provider.Input{
		Strategy:  provider.Strategy{Name: WxRulebook, Version: WxVersion, Notes: w.p.Notes},
		Situation: &sit, Allowed: opts,
	})
	reading := ReadingFromAnswer(ans, err)
	cached := err == nil && ans.Reading != nil && ans.Reading.Cached
	if !cached {
		w.health.Record(reading.Unavailable || !reading.OrdersAgree)
	}
	mt.HealthBad = w.health.Bad()
	mt.Cached = cached
	if err == nil && ans.Reading != nil {
		mt.RequestHash = ans.Reading.RequestHash
	}
	if reading.Unavailable {
		mt.Hold = HoldModelUnavailable
		if reading.Invalid {
			mt.Hold = HoldInvalidModelAnswer
		}
		return mt, reading
	}
	mt.Choice = reading.Choice
	mt.PBps, mt.PRevBps = int64(math.Round(reading.PFwd*1e4)), int64(math.Round(reading.PRev*1e4))
	return mt, reading
}
