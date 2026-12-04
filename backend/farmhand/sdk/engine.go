package sdk

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"time"
	"unicode/utf8"
)

// Engine evaluates one strategy with its settings. It is the pure part of the runner: it reads only the snapshot it
// is given and returns an Outcome. The runner turns a trade outcome into an on-chain order with the vault's oracle
// floor as minAmountOut, then simulates, signs, reports, and audits it.
//
// Evaluate applies the stages in a fixed order, and the first stage that says no settles the tick:
//
//  1. input: the snapshot names a time and a focus asset;
//  2. permit: the grant for a side the strategy may trade is live, unexpired, has budget, and has a trade left in
//     its rate window;
//  3. oracle: the asset and the stable are oracle-checked, their spreads are at most the ceiling (100 bps, the
//     recommended default, and never more for a default-roster strategy), and their price feeds are usable;
//  4. signals: every required signal is present and fresh;
//  5. guards, pre: each guard may veto or cap;
//  6. strategy: Decide returns hold or a trade with a size request;
//  7. intent: the trade names the focus asset, a positive size, a side the strategy may trade, and a usable grant;
//  8. sizer: may lower the request;
//  9. clamp: the size becomes the smallest of the request, the per-trade cap, the remaining budget, the vault's
//     balance, and every guard cap, or holds with over-cap when the spec asks for that;
//  10. minimum: a trade worth less than the minimum holds with too-small;
//  11. guards, post: each guard may veto or cap the sized order.
//
// No stage after the clamp can raise the size, and nothing a strategy returns can skip a stage.
type Engine struct {
	spec     Spec
	settings Settings
	parts    Parts
	opts     Options
	// signals are the spec's signals followed by the parts' own.
	signals []SignalNeed
	// Names are read once, at construction, so a misbehaving Name never runs on a tick.
	guardNames []string
	sizerName  string
	// reviewer checks sized buys after Evaluate (see ReviewBuy); nil when the spec or its settings ask for none.
	reviewer     Reviewer
	reviewerName string
	// sells is the spec's Sells narrowed by SellsWhen for these settings.
	sells bool
}

// Options tunes the engine.
type Options struct {
	// MinTradeE8 is the smallest trade worth making, in USD with 8 decimals, valued at the vault's oracle price of the
	// token spent. Zero means one dollar.
	MinTradeE8 int64
	// MaxSpreadBps is the highest per-token spread the engine trades through. Zero means RecommendedMaxSpreadBps. A
	// default-roster strategy never gets more than RecommendedMaxSpreadBps, whatever is set here.
	MaxSpreadBps int64
	// FutureSkew is how far after the tick time a signal's time may be and still count as fresh, for clock skew. Zero
	// means FutureSkew (30 seconds), a negative value none, and it is capped at MaxFutureSkew. Signals further ahead
	// are stale.
	FutureSkew time.Duration
	// Model is the decision model the runner lends to the spec's Reviewer, or nil when none is configured. Only
	// Spec.Reviewer sees it, and only ReviewBuy uses what it builds.
	Model DecisionModel
}

// NewEngine decodes the settings with the spec's codec and builds the strategy, guards, and sizer.
func NewEngine(spec Spec, rawSettings []byte, opts Options) (*Engine, error) {
	if err := spec.Validate(); err != nil {
		return nil, err
	}
	set, err := LoadSettings(spec.Settings, rawSettings)
	if err != nil {
		return nil, err
	}
	parts, err := spec.Build(set.Value)
	if err != nil {
		return nil, fmt.Errorf("%s: build: %w", spec.Name, err)
	}
	if parts.Strategy == nil {
		return nil, fmt.Errorf("%s: build returned no strategy", spec.Name)
	}
	sname, err1 := callName(parts.Strategy.Name)
	sver, err2 := callName(parts.Strategy.Version)
	if err1 != nil || err2 != nil || sname != spec.Name || sver != spec.Version {
		return nil, fmt.Errorf("%s: the strategy's name and version must match the spec, %s %s", spec.Name, spec.Name, spec.Version)
	}
	if parts.Sizer == nil {
		parts.Sizer = RequestSizer{}
	}
	if spec.OverCap == "" {
		spec.OverCap = OverCapClamp
	}
	if opts.MinTradeE8 <= 0 {
		opts.MinTradeE8 = 100_000_000
	}
	if opts.MaxSpreadBps <= 0 || (spec.Roster && opts.MaxSpreadBps > RecommendedMaxSpreadBps) {
		opts.MaxSpreadBps = RecommendedMaxSpreadBps
	}
	if opts.MaxSpreadBps > MaxSpreadBpsLimit {
		opts.MaxSpreadBps = MaxSpreadBpsLimit
	}
	signals := append(append([]SignalNeed(nil), spec.Signals...), parts.Signals...)
	if err := checkNeeds(spec.Name, signals); err != nil {
		return nil, err
	}
	e := &Engine{spec: spec, settings: set, parts: parts, opts: opts, signals: signals, sells: spec.SellsWith(set.Value)}
	for i, g := range parts.Guards {
		if g == nil {
			return nil, fmt.Errorf("%s: guard %d is nil", spec.Name, i)
		}
		name, err := callName(g.Name)
		if err != nil || !rolePattern.MatchString(name) && !specNamePattern.MatchString(name) || len(name) > 48 {
			return nil, fmt.Errorf("%s: guard %d needs a short lowercase name", spec.Name, i)
		}
		e.guardNames = append(e.guardNames, name)
	}
	if e.sizerName, err = callName(parts.Sizer.Name); err != nil || len(e.sizerName) > 48 {
		return nil, fmt.Errorf("%s: sizer needs a short name", spec.Name)
	}
	if spec.Reviewer != nil {
		r, err := spec.Reviewer(set.Value, opts.Model)
		if err != nil {
			return nil, fmt.Errorf("%s: reviewer: %w", spec.Name, err)
		}
		if r != nil {
			name, err := callName(r.Name)
			if err != nil || !specNamePattern.MatchString(name) || len(name) > 48 {
				return nil, fmt.Errorf("%s: reviewer needs a short lowercase name", spec.Name)
			}
			e.reviewer, e.reviewerName = r, name
		}
	}
	e.opts.Model = nil // only the reviewer holds it
	return e, nil
}

func callName(f func() string) (name string, err error) {
	defer func() {
		if recover() != nil {
			name, err = "", errPanic
		}
	}()
	return f(), nil
}

// view returns a deep copy of the snapshot with a freshly decoded settings value, so no call can change what the
// next call, or the next tick, reads.
func (e *Engine) view(snap Snapshot) (Snapshot, error) {
	v := snap.Clone()
	val, err := e.spec.Settings.Decode(e.settings.Raw)
	if err != nil {
		return Snapshot{}, err
	}
	v.Settings.Value = val
	return v, nil
}

// maxErrorBytes bounds Outcome.Error.
const maxErrorBytes = 200

func boundError(s string) string {
	if len(s) <= maxErrorBytes {
		return s
	}
	return s[:maxErrorBytes]
}

// signalAge is how old a reading stamped at is at now, in whole seconds, with a reading up to skew ahead of now
// counted as age 0.
func signalAge(now, at time.Time, skew time.Duration) int64 {
	age := now.Sub(at)
	if age < 0 && -age <= skew {
		return 0
	}
	return int64(age / time.Second)
}

// Spec returns the engine's strategy spec.
func (e *Engine) Spec() Spec { return e.spec }

// Sells reports whether the engine may sell under its settings: Spec.SellsWith for the decoded settings.
func (e *Engine) Sells() bool { return e.sells }

// Settings returns the decoded settings. The Raw bytes are a copy.
func (e *Engine) Settings() Settings {
	s := e.settings
	s.Raw = append([]byte(nil), s.Raw...)
	return s
}

// Signals lists the signals this engine reads: the spec's, then those its settings' parts add. The runner fetches
// these.
func (e *Engine) Signals() []SignalNeed { return append([]SignalNeed(nil), e.signals...) }

// SignalKeys lists the signal names the engine needs for an asset market.
func (e *Engine) SignalKeys(market string) []string {
	out := make([]string, 0, len(e.signals))
	for _, n := range e.signals {
		out = append(out, n.Key(market))
	}
	return out
}

// Order is a sized trade the runner may try. It has no minimum output, route, or deadline: the runner sets those
// from the chain.
type Order struct {
	Side     Action   `json:"side"`
	Asset    string   `json:"asset"`
	GrantID  *big.Int `json:"grantId"`
	TokenIn  string   `json:"tokenIn"`
	TokenOut string   `json:"tokenOut"`
	// Requested is the strategy's size request and AmountIn the size after the sizer, the clamp, and the guards.
	Requested *big.Int `json:"requested"`
	AmountIn  *big.Int `json:"amountIn"`
	// LimitedBy names what set AmountIn: request, sizer, per-trade-cap, budget, balance, or guard:<name>.
	LimitedBy string `json:"limitedBy"`
	// OracleE8 is the vault's oracle price of the asset on the tick, kept so the book can measure the fill against it.
	OracleE8 int64 `json:"oracleE8,omitempty"`
}

// SignalState records one needed signal's state on the tick.
type SignalState struct {
	Key     string `json:"key"`
	Present bool   `json:"present"`
	Fresh   bool   `json:"fresh"`
	// AgeSeconds is the data's age, when present. A reading up to the future skew ahead of the tick reads 0, as the
	// market reader reports a Chainlink round; one further ahead keeps its negative age and is not fresh.
	AgeSeconds int64 `json:"ageSeconds,omitempty"`
}

// Outcome is the engine's answer for one tick, recorded in the audit log.
type Outcome struct {
	Strategy     string `json:"strategy"`
	Version      string `json:"version"`
	Rulebook     string `json:"rulebook"`
	Settings     string `json:"settings"`
	SettingsHash string `json:"settingsHash"`
	Asset        string `json:"asset"`

	// Action is the final action: hold, or the side of Order.
	Action Action `json:"action"`
	// Hold is the deciding reason, set exactly when Action is hold.
	Hold *Reason `json:"hold,omitempty"`
	// DecidedBy names the stage that settled the tick: input, permit, oracle, signals, guard:<name>, strategy,
	// intent, sizer, clamp, minimum, or post:<name>.
	DecidedBy string `json:"decidedBy"`
	// Intent is the strategy's answer as returned, when it ran.
	Intent *Intent `json:"intent,omitempty"`
	// Reasons are the strategy's reasons, when they were valid.
	Reasons []Reason `json:"reasons,omitempty"`
	// Caps are the guard caps that applied.
	Caps    []Reason      `json:"caps,omitempty"`
	Order   *Order        `json:"order,omitempty"`
	Signals []SignalState `json:"signals,omitempty"`
	// Journal is the plain-language line for the deciding reason.
	Journal string `json:"journal"`
	// Context holds the fields every journal line may use besides its reason's: asset and stable, and on a trade the
	// sized amount. Reports add the ones a reason's template needs, so the reason renders on its own.
	Context []Field `json:"context,omitempty"`
	// State is the Farmhand's state after the tick: Spec.StateOf the hold's code, or buying or selling.
	State State `json:"state,omitempty"`
	// Watch says what would make the Farmhand act next (see Watcher), at most MaxWatch lines.
	Watch []Reason `json:"watch,omitempty"`
	// Error is set when a strategy, guard, sizer, or reviewer misbehaved: a panic or an invalid answer. It is fixed
	// text.
	Error string `json:"error,omitempty"`
	// Review records the buy review, when ReviewBuy ran one.
	Review *ReviewRecord `json:"review,omitempty"`
}

// Evaluate runs one tick for the snapshot's focus asset. The engine replaces the snapshot's settings with its own and
// gives every strategy, guard, and sizer call its own deep copy of the snapshot.
func (e *Engine) Evaluate(ctx context.Context, snap Snapshot) Outcome {
	snap = snap.Clone()
	snap.Settings = e.Settings()
	snap.FutureSkew = e.opts.FutureSkew
	o := Outcome{
		Strategy: e.spec.Name, Version: e.spec.Version, Rulebook: e.spec.Rulebook,
		Settings: e.settings.Schema, SettingsHash: e.settings.Hash, Asset: truncate(snap.Asset.Token.Symbol, 64),
	}
	ctxFields := e.contextFields(snap)
	// watchReady is set once the permit, oracle, and signal checks passed and the settings decode: from then on,
	// every outcome carries the watch lines.
	watchReady := false
	var fresh func() Snapshot
	hold := func(by string, r Reason) Outcome {
		r = r.clone()
		o.Action, o.Hold, o.DecidedBy, o.Order = ActionHold, &r, by, nil
		o.Journal = journalLine(e.spec, r, ctxFields)
		o.Context, o.State = cloneFields(ctxFields), e.spec.StateOf(r.Code)
		if watchReady {
			o.Watch = e.watch(ctx, fresh)
		}
		return o
	}
	now := snap.Now

	// 1. input
	if now.IsZero() || !symbolPattern.MatchString(snap.Asset.Token.Symbol) || !symbolPattern.MatchString(snap.Stable.Symbol) {
		return hold("input", R(CodeConfigError))
	}

	// 2. permit: at least one side the strategy may trade must be usable.
	if p := snap.Asset.Buy.Problem(now); p != "" {
		if !e.sells || snap.Asset.Sell.Problem(now) != "" {
			return hold("permit", R(p))
		}
	}

	// 3. oracle: the floor needs both tokens oracle-checked, within the spread ceiling, with usable feeds.
	for _, t := range []Token{snap.Asset.Token, snap.Stable} {
		if t.OracleCheckDisabled {
			return hold("oracle", R(CodeOracleUnchecked, Symbol("token", t.Symbol)))
		}
		if t.SpreadBps < 0 || t.SpreadBps > e.opts.MaxSpreadBps {
			return hold("oracle", R(CodeSpreadTooWide, Symbol("token", t.Symbol), Bps("spread", t.SpreadBps), Bps("limit", e.opts.MaxSpreadBps)))
		}
		if t.Oracle == nil || !t.Oracle.Usable || t.Oracle.PriceE8 <= 0 {
			return hold("oracle", R(CodePriceStale, Symbol("token", t.Symbol)))
		}
	}

	// 4. signals
	var stale *SignalState
	for _, n := range e.signals {
		if n.PerAsset && snap.Asset.Market == "" {
			if n.Required {
				return hold("signals", R(CodeConfigError))
			}
			continue
		}
		st := SignalState{Key: n.Key(snap.Asset.Market)}
		if sig, ok := snap.Signals[st.Key]; ok {
			st.Present, st.Fresh = true, sig.FreshWithin(now, snap.Skew())
			st.AgeSeconds = signalAge(now, sig.At, snap.Skew())
		}
		o.Signals = append(o.Signals, st)
		if n.Required && !st.Fresh && stale == nil {
			stale = &SignalState{Key: st.Key}
		}
	}
	if stale != nil {
		return hold("signals", R(CodeSourceStale, Name("source", stale.Key)))
	}

	if _, err := e.view(snap); err != nil {
		o.Error = "settings no longer decode"
		return hold("input", R(CodeConfigError))
	}
	fresh = func() Snapshot { v, _ := e.view(snap); return v }
	watchReady = true

	// 5. guards, pre
	var caps []capLimit
	for i, g := range e.parts.Guards {
		gname := e.guardNames[i]
		c, err := callGuard(func() Check { return g.Pre(ctx, fresh()) })
		if err != nil {
			o.Error = "guard " + gname + " pre: " + err.Error()
			return hold("guard:"+gname, R(CodeStrategyError))
		}
		if r, stop, bad := e.vetoed(c, &o); stop {
			if bad {
				return hold("guard:"+gname, R(CodeInvalidIntent))
			}
			return hold("guard:"+gname, r)
		}
		if c.CapIn != nil {
			caps = append(caps, capLimit{"guard:" + gname, cloneInt(c.CapIn)})
			if c.CapReason != nil && c.CapReason.Validate() == nil && len(o.Caps) < MaxReasons {
				o.Caps = append(o.Caps, c.CapReason.clone())
			}
		}
	}

	// 6. strategy
	in, reasons, err := callDecide(func() (Intent, []Reason) { return e.parts.Strategy.Decide(ctx, fresh()) })
	if err != nil {
		o.Error = "strategy: " + err.Error()
		return hold("strategy", R(CodeStrategyError))
	}
	// From here on the engine works on its own copy of the request, and records the intent and reasons only after
	// they validate, so nothing unbounded from the strategy reaches the audit log.
	in.AmountIn = cloneInt(in.AmountIn)
	if err := validateReasons(reasons); err != nil {
		o.Error = boundError("strategy reasons: " + err.Error())
		return hold("intent", R(CodeInvalidIntent))
	}
	if err := in.Validate(snap.Asset.Token.Symbol); err != nil {
		o.Error = boundError("strategy intent: " + err.Error())
		return hold("intent", R(CodeInvalidIntent))
	}
	o.Intent = &Intent{Action: in.Action, Asset: in.Asset, AmountIn: cloneInt(in.AmountIn)}
	o.Reasons = make([]Reason, len(reasons))
	for i, r := range reasons {
		o.Reasons[i] = r.clone()
	}
	if in.Action == ActionHold {
		return hold("strategy", reasons[0])
	}

	// 7. intent: side and grant
	g, tokenIn, tokenOut, balance := snap.Asset.Buy, snap.Stable, snap.Asset.Token, snap.Stable.Balance
	if in.Action == ActionSell {
		if !e.sells {
			o.Error = "a buy-only strategy asked to sell"
			return hold("intent", R(CodeInvalidIntent))
		}
		g, tokenIn, tokenOut, balance = snap.Asset.Sell, snap.Asset.Token, snap.Stable, snap.Asset.Token.Balance
	}
	if p := g.Problem(now); p != "" {
		return hold("permit", R(p))
	}

	// 8. sizer
	sizerIn := Intent{Action: in.Action, Asset: in.Asset, AmountIn: cloneInt(in.AmountIn)}
	sized, sizeReasons, err := callSize(func() (*big.Int, []Reason) { return e.parts.Sizer.Size(ctx, fresh(), sizerIn) })
	if err != nil {
		o.Error = "sizer " + e.sizerName + ": " + err.Error()
		return hold("sizer", R(CodeStrategyError))
	}
	sized = cloneInt(sized)
	for _, r := range sizeReasons {
		if r.Validate() == nil && len(o.Caps) < MaxReasons {
			o.Caps = append(o.Caps, r.clone())
		}
	}
	if sized == nil || sized.Sign() <= 0 {
		return hold("sizer", R(CodeTooSmall))
	}
	amount, limitedBy := cloneInt(in.AmountIn), "request"
	if sized.Cmp(amount) < 0 {
		amount, limitedBy = cloneInt(sized), "sizer"
	}

	// 9. clamp
	permitLimits := []capLimit{{"per-trade-cap", g.MaxPerTrade}, {"budget", g.Remaining}, {"balance", balance}}
	if e.spec.OverCap == OverCapHold {
		for _, l := range permitLimits {
			if l.v == nil || amount.Cmp(l.v) > 0 {
				return hold("clamp", R(CodeOverCap, Name("limit", l.name)))
			}
		}
	}
	for _, l := range append(permitLimits, caps...) {
		if l.v == nil {
			amount, limitedBy = new(big.Int), l.name
			break
		}
		if l.v.Cmp(amount) < 0 {
			amount, limitedBy = new(big.Int).Set(l.v), l.name
		}
	}
	order := Order{
		Side: in.Action, Asset: snap.Asset.Token.Symbol, GrantID: cloneInt(g.ID),
		TokenIn: tokenIn.Address, TokenOut: tokenOut.Address,
		Requested: cloneInt(in.AmountIn), AmountIn: amount, LimitedBy: limitedBy,
		OracleE8: snap.Asset.Token.Oracle.PriceE8,
	}

	// 10. minimum
	if !e.worthTrading(order.AmountIn, tokenIn) {
		return hold("minimum", R(CodeTooSmall))
	}

	// 11. guards, post
	for i, gd := range e.parts.Guards {
		gname := e.guardNames[i]
		c, err := callGuard(func() Check { return gd.Post(ctx, fresh(), order.clone()) })
		if err != nil {
			o.Error = "guard " + gname + " post: " + err.Error()
			return hold("post:"+gname, R(CodeStrategyError))
		}
		if r, stop, bad := e.vetoed(c, &o); stop {
			if bad {
				return hold("post:"+gname, R(CodeInvalidIntent))
			}
			return hold("post:"+gname, r)
		}
		if capIn := cloneInt(c.CapIn); capIn != nil && capIn.Cmp(order.AmountIn) < 0 {
			if capIn.Sign() <= 0 {
				return hold("post:"+gname, R(CodeTooSmall))
			}
			order.AmountIn, order.LimitedBy = capIn, "guard:"+gname
			if c.CapReason != nil && c.CapReason.Validate() == nil && len(o.Caps) < MaxReasons {
				o.Caps = append(o.Caps, c.CapReason.clone())
			}
			if !e.worthTrading(order.AmountIn, tokenIn) {
				return hold("post:"+gname, R(CodeTooSmall))
			}
		}
	}

	o.Action, o.Order, o.DecidedBy = in.Action, &order, "strategy"
	ctxFields = append(ctxFields, Amount("amount", order.AmountIn, tokenIn.Decimals, tokenIn.Symbol))
	o.Journal = journalLine(e.spec, reasons[0], ctxFields)
	o.Context, o.State = cloneFields(ctxFields), StateBuying
	if in.Action == ActionSell {
		o.State = StateSelling
	}
	o.Watch = e.watch(ctx, fresh)
	return o
}

// contextFields are the fields every journal line may use besides its reason's: asset and stable.
func (e *Engine) contextFields(snap Snapshot) []Field {
	out := []Field{}
	if symbolPattern.MatchString(snap.Asset.Token.Symbol) {
		out = append(out, Symbol("asset", snap.Asset.Token.Symbol))
	}
	if symbolPattern.MatchString(snap.Stable.Symbol) {
		out = append(out, Symbol("stable", snap.Stable.Symbol))
	}
	return out
}

func cloneFields(fs []Field) []Field {
	if fs == nil {
		return nil
	}
	out := make([]Field, len(fs))
	for i, f := range fs {
		f.Raw = cloneInt(f.Raw)
		out[i] = f
	}
	return out
}

type capLimit struct {
	name string
	v    *big.Int
}

// vetoed reports whether a guard check stops the tick. bad is true when the veto reason is malformed.
func (e *Engine) vetoed(c Check, o *Outcome) (r Reason, stop, bad bool) {
	if c.Veto == nil {
		if c.CapIn != nil && c.CapIn.Sign() <= 0 {
			return R(CodeTooSmall), true, false
		}
		return Reason{}, false, false
	}
	if err := c.Veto.Validate(); err != nil {
		o.Error = boundError("guard veto: " + err.Error())
		return Reason{}, true, true
	}
	return *c.Veto, true, false
}

// worthTrading reports whether amount of token is worth at least the minimum trade at the vault's oracle price.
func (e *Engine) worthTrading(amount *big.Int, token Token) bool {
	if amount == nil || amount.Sign() <= 0 || token.Oracle == nil || token.Oracle.PriceE8 <= 0 {
		return false
	}
	v := new(big.Int).Mul(amount, big.NewInt(token.Oracle.PriceE8))
	v.Quo(v, pow10(int(token.Decimals)))
	return v.Cmp(big.NewInt(e.opts.MinTradeE8)) >= 0
}

func (o Order) clone() Order {
	o.GrantID, o.Requested, o.AmountIn = cloneInt(o.GrantID), cloneInt(o.Requested), cloneInt(o.AmountIn)
	return o
}

var errPanic = errors.New("panicked")

func callGuard(f func() Check) (c Check, err error) {
	defer func() {
		if recover() != nil {
			c, err = Check{}, errPanic
		}
	}()
	return f(), nil
}

func callDecide(f func() (Intent, []Reason)) (in Intent, rs []Reason, err error) {
	defer func() {
		if recover() != nil {
			in, rs, err = Intent{}, nil, errPanic
		}
	}()
	in, rs = f()
	return in, rs, nil
}

func callSize(f func() (*big.Int, []Reason)) (v *big.Int, rs []Reason, err error) {
	defer func() {
		if recover() != nil {
			v, rs, err = nil, nil, errPanic
		}
	}()
	v, rs = f()
	return v, rs, nil
}

// truncate cuts s to at most n bytes on a UTF-8 boundary.
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}
