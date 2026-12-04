package sdk

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"time"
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
//  3. oracle: the vault's price feeds for the asset and the stable are usable;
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
}

// Options tunes the engine.
type Options struct {
	// MinTradeE8 is the smallest trade worth making, in USD with 8 decimals, valued at the vault's oracle price of the
	// token spent. Zero means one dollar.
	MinTradeE8 int64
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
	if parts.Strategy.Name() != spec.Name || parts.Strategy.Version() != spec.Version {
		return nil, fmt.Errorf("%s: strategy reports %s %s, spec says %s %s", spec.Name, parts.Strategy.Name(),
			parts.Strategy.Version(), spec.Name, spec.Version)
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
	return &Engine{spec: spec, settings: set, parts: parts, opts: opts}, nil
}

// Spec returns the engine's strategy spec.
func (e *Engine) Spec() Spec { return e.spec }

// Settings returns the decoded settings. The Raw bytes are a copy.
func (e *Engine) Settings() Settings {
	s := e.settings
	s.Raw = append([]byte(nil), s.Raw...)
	return s
}

// SignalKeys lists the signal names the strategy needs for an asset market.
func (e *Engine) SignalKeys(market string) []string {
	out := make([]string, 0, len(e.spec.Signals))
	for _, n := range e.spec.Signals {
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
}

// SignalState records one needed signal's state on the tick.
type SignalState struct {
	Key     string `json:"key"`
	Present bool   `json:"present"`
	Fresh   bool   `json:"fresh"`
	// AgeSeconds is the data's age, when present.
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
	// Error is set when a strategy, guard, or sizer misbehaved: a panic or an invalid answer. It is fixed text.
	Error string `json:"error,omitempty"`
}

// Evaluate runs one tick for the snapshot's focus asset. The engine replaces the snapshot's settings with its own and
// gives every strategy, guard, and sizer call its own deep copy of the snapshot.
func (e *Engine) Evaluate(ctx context.Context, snap Snapshot) Outcome {
	snap = snap.Clone()
	snap.Settings = e.Settings()
	snap.Settings.Value = e.settings.Value
	o := Outcome{
		Strategy: e.spec.Name, Version: e.spec.Version, Rulebook: e.spec.Rulebook,
		Settings: e.settings.Schema, SettingsHash: e.settings.Hash, Asset: snap.Asset.Token.Symbol,
	}
	ctxFields := []Field{}
	if symbolPattern.MatchString(snap.Asset.Token.Symbol) {
		ctxFields = append(ctxFields, Symbol("asset", snap.Asset.Token.Symbol))
	}
	if symbolPattern.MatchString(snap.Stable.Symbol) {
		ctxFields = append(ctxFields, Symbol("stable", snap.Stable.Symbol))
	}
	hold := func(by string, r Reason) Outcome {
		r = r.clone()
		o.Action, o.Hold, o.DecidedBy, o.Order = ActionHold, &r, by, nil
		o.Journal = journalLine(e.spec, r, ctxFields)
		return o
	}
	now := snap.Now

	// 1. input
	if now.IsZero() || !symbolPattern.MatchString(snap.Asset.Token.Symbol) || !symbolPattern.MatchString(snap.Stable.Symbol) {
		return hold("input", R(CodeConfigError))
	}

	// 2. permit: at least one side the strategy may trade must be usable.
	if p := snap.Asset.Buy.Problem(now); p != "" {
		if !e.spec.Sells || snap.Asset.Sell.Problem(now) != "" {
			return hold("permit", R(p))
		}
	}

	// 3. oracle: the floor needs both feeds.
	for _, t := range []Token{snap.Asset.Token, snap.Stable} {
		if t.Oracle == nil || !t.Oracle.Usable || t.Oracle.PriceE8 <= 0 {
			return hold("oracle", R(CodePriceStale, Symbol("token", t.Symbol)))
		}
	}

	// 4. signals
	var stale *SignalState
	for _, n := range e.spec.Signals {
		if n.PerAsset && snap.Asset.Market == "" {
			if n.Required {
				return hold("signals", R(CodeConfigError))
			}
			continue
		}
		st := SignalState{Key: n.Key(snap.Asset.Market)}
		if sig, ok := snap.Signals[st.Key]; ok {
			st.Present, st.Fresh = true, sig.Fresh(now)
			st.AgeSeconds = int64(now.Sub(sig.At) / time.Second)
		}
		o.Signals = append(o.Signals, st)
		if n.Required && !st.Fresh && stale == nil {
			stale = &SignalState{Key: st.Key}
		}
	}
	if stale != nil {
		return hold("signals", R(CodeSourceStale, Name("source", stale.Key)))
	}

	// 5. guards, pre
	var caps []capLimit
	for _, g := range e.parts.Guards {
		c, err := callGuard(func() Check { return g.Pre(ctx, snap.Clone()) })
		if err != nil {
			o.Error = "guard " + g.Name() + " pre: " + err.Error()
			return hold("guard:"+g.Name(), R(CodeStrategyError))
		}
		if r, stop, bad := e.vetoed(c, &o); stop {
			if bad {
				return hold("guard:"+g.Name(), R(CodeInvalidIntent))
			}
			return hold("guard:"+g.Name(), r)
		}
		if c.CapIn != nil {
			caps = append(caps, capLimit{"guard:" + g.Name(), c.CapIn})
			if c.CapReason != nil && c.CapReason.Validate() == nil {
				o.Caps = append(o.Caps, c.CapReason.clone())
			}
		}
	}

	// 6. strategy
	in, reasons, err := callDecide(func() (Intent, []Reason) { return e.parts.Strategy.Decide(ctx, snap.Clone()) })
	if err != nil {
		o.Error = "strategy: " + err.Error()
		return hold("strategy", R(CodeStrategyError))
	}
	o.Intent = &Intent{Action: in.Action, Asset: in.Asset, AmountIn: cloneInt(in.AmountIn)}
	if err := validateReasons(reasons); err != nil {
		o.Error = "strategy reasons: " + err.Error()
		return hold("intent", R(CodeInvalidIntent))
	}
	o.Reasons = make([]Reason, len(reasons))
	for i, r := range reasons {
		o.Reasons[i] = r.clone()
	}
	if err := in.Validate(snap.Asset.Token.Symbol); err != nil {
		o.Error = "strategy intent: " + err.Error()
		return hold("intent", R(CodeInvalidIntent))
	}
	if in.Action == ActionHold {
		return hold("strategy", reasons[0])
	}

	// 7. intent: side and grant
	g, tokenIn, tokenOut, balance := snap.Asset.Buy, snap.Stable, snap.Asset.Token, snap.Stable.Balance
	if in.Action == ActionSell {
		if !e.spec.Sells {
			o.Error = "a buy-only strategy asked to sell"
			return hold("intent", R(CodeInvalidIntent))
		}
		g, tokenIn, tokenOut, balance = snap.Asset.Sell, snap.Asset.Token, snap.Stable, snap.Asset.Token.Balance
	}
	if p := g.Problem(now); p != "" {
		return hold("permit", R(p))
	}

	// 8. sizer
	sized, sizeReasons, err := callSize(func() (*big.Int, []Reason) { return e.parts.Sizer.Size(ctx, snap.Clone(), in) })
	if err != nil {
		o.Error = "sizer " + e.parts.Sizer.Name() + ": " + err.Error()
		return hold("sizer", R(CodeStrategyError))
	}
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
	}

	// 10. minimum
	if !e.worthTrading(order.AmountIn, tokenIn) {
		return hold("minimum", R(CodeTooSmall))
	}

	// 11. guards, post
	for _, gd := range e.parts.Guards {
		c, err := callGuard(func() Check { return gd.Post(ctx, snap.Clone(), order.clone()) })
		if err != nil {
			o.Error = "guard " + gd.Name() + " post: " + err.Error()
			return hold("post:"+gd.Name(), R(CodeStrategyError))
		}
		if r, stop, bad := e.vetoed(c, &o); stop {
			if bad {
				return hold("post:"+gd.Name(), R(CodeInvalidIntent))
			}
			return hold("post:"+gd.Name(), r)
		}
		if c.CapIn != nil && c.CapIn.Cmp(order.AmountIn) < 0 {
			if c.CapIn.Sign() <= 0 {
				return hold("post:"+gd.Name(), R(CodeTooSmall))
			}
			order.AmountIn, order.LimitedBy = new(big.Int).Set(c.CapIn), "guard:"+gd.Name()
			if c.CapReason != nil && c.CapReason.Validate() == nil {
				o.Caps = append(o.Caps, c.CapReason.clone())
			}
			if !e.worthTrading(order.AmountIn, tokenIn) {
				return hold("post:"+gd.Name(), R(CodeTooSmall))
			}
		}
	}

	o.Action, o.Order, o.DecidedBy = in.Action, &order, "strategy"
	ctxFields = append(ctxFields, Amount("amount", order.AmountIn, tokenIn.Decimals, tokenIn.Symbol))
	o.Journal = journalLine(e.spec, reasons[0], ctxFields)
	return o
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
		o.Error = "guard veto: " + err.Error()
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
