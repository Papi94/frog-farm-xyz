// Package policy turns a provider answer, the Farmhand parameters, and on-chain state into a decision.v1.
//
// The provider only picks hold, buy, or sell. Policy sets the size from the parameters (capped by the grant and the
// vault balance), uses only routes the grant allows, and sets the minimum output with package minout: the larger of
// the vault's on-chain oracle floor and a fresh venue quote less the owner's slippage limit, or, when the owner turned
// the vault's price check off for a token, that quote bound alone, holding with quote-unavailable when there is no
// quote. It refuses oracle-checked tokens with a spread above the recommended default.
package policy

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// RecommendedMaxSpreadBps is the recommended per-token spread. Default Farmhands refuse tokens configured above it.
const RecommendedMaxSpreadBps = 100

// StrategyName is the Stock Trader template name recorded in decisions.
const StrategyName = "stock-trader"

// Reader is the on-chain vault state policy reads. *vault.Client satisfies it.
type Reader interface {
	GetGrant(ctx context.Context, id *big.Int) (vault.Grant, error)
	GetToken(ctx context.Context, token common.Address) (vault.TokenConfig, error)
	PriceFloor(ctx context.Context, id, amountIn *big.Int) (bool, *big.Int, error)
	IsRouteAllowed(ctx context.Context, id *big.Int, routeHash common.Hash) (bool, error)
	IsAdapterEnabled(ctx context.Context, adapter common.Address) (bool, error)
	ExecutionsRemaining(ctx context.Context, id *big.Int) (vault.RateLimit, error)
}

// Routes lists route candidates. *route.Resolver satisfies it.
type Routes interface {
	Candidates(ctx context.Context, tokenIn, tokenOut common.Address, amountIn *big.Int, swapper common.Address) ([]route.Candidate, []string)
}

// PreflightRequest is a swap that passed every policy check, offered to the operational preflights.
type PreflightRequest struct {
	Side     string
	Adapter  common.Address
	TokenIn  common.Address
	TokenOut common.Address
	AmountIn *big.Int
	// MinAmountOut is the swap's minimum output (see package minout).
	MinAmountOut *big.Int
	// ExpectedOut is the output at the snapshot's Chainlink prices without any spread, or else the venue quote, or else
	// the minimum. It is never below MinAmountOut.
	ExpectedOut *big.Int
}

// Preflight runs operational checks on a swap before it is simulated, such as operator gas and adapter inventory.
// Every returned check is recorded; the first failing one turns the swap into a hold named after it. An error is a
// chain read failure.
type Preflight interface {
	Check(ctx context.Context, r PreflightRequest) ([]Check, error)
}

// Config is the policy's fixed configuration.
type Config struct {
	ChainID  uint64
	Params   params.StockTrader
	Operator common.Address
	// ExpectedFeeds maps token to the Chainlink feed from the chain config. A different vault feed is refused.
	ExpectedFeeds map[common.Address]common.Address
	MarketOpen    func(time.Time) bool
	DecisionTTL   time.Duration
	Deadline      time.Duration
	// Preflight, when set, runs after the oracle floor is read and before the decision is built.
	Preflight Preflight
	// Quotes reads a fresh venue quote for the chosen route. Nil means none: a swap with an oracle-checked pair then
	// uses the vault floor alone, and one with the price check off holds with quote-unavailable.
	Quotes minout.Quoter
	// MaxSlippageBps is the owner's slippage limit from the signed settings; zero means the default, 50 bps.
	MaxSlippageBps int64
	// GuardedAdapters are the chain's guarded adapters. On a mainnet, a swap with a price-check-off token holds with
	// unbounded-price unless the grant's adapter is one of them: only then does something on-chain bound its price.
	GuardedAdapters []common.Address
}

// Check is one named policy check, recorded in the audit log.
type Check struct {
	Name   string `json:"name"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail,omitempty"`
}

// Result is the policy outcome.
type Result struct {
	Decision   decision.Decision `json:"-"`
	Kind       decision.Kind     `json:"kind"`
	Reason     string            `json:"reason,omitempty"`
	Checks     []Check           `json:"checks"`
	Route      *route.Candidate  `json:"route,omitempty"`
	RouteNotes []string          `json:"routeNotes,omitempty"`
	Floor      *big.Int          `json:"oracleFloor,omitempty"`
	// MinOut records how the minimum output was set, when the policy got that far.
	MinOut *minout.Result `json:"minOut,omitempty"`
	// Quote is the venue quote read for the minimum, when one was read.
	Quote    *minout.Quote `json:"venueQuote,omitempty"`
	TargetIn *big.Int      `json:"targetAmountIn,omitempty"`
	// RateLimit is the chosen grant's on-chain executionsRemaining reading, read just before deciding.
	RateLimit *vault.RateLimit `json:"rateLimit,omitempty"`
}

// check records a check whose detail explains a failure. A passing check records no detail, so the audit log never
// shows failure text next to ok:true.
func (r *Result) check(name string, ok bool, failure string) bool {
	if ok {
		failure = ""
	}
	r.Checks = append(r.Checks, Check{Name: name, OK: ok, Detail: failure})
	return ok
}

// observe records a check whose detail states the observed values, which is accurate whether it passes or fails.
func (r *Result) observe(name string, ok bool, state string) bool {
	r.Checks = append(r.Checks, Check{Name: name, OK: ok, Detail: state})
	return ok
}

// Policy evaluates ticks.
type Policy struct {
	cfg    Config
	reader Reader
	routes Routes
	// name, when set by ForStrategy, replaces the Stock Trader name in decisions.
	name *decision.Strategy
}

// New validates the configuration and returns a policy.
func New(cfg Config, reader Reader, routes Routes) (*Policy, error) {
	if err := cfg.Params.Validate(); err != nil {
		return nil, err
	}
	if cfg.ChainID != cfg.Params.ChainID {
		return nil, errors.New("policy chain does not match params")
	}
	if cfg.Operator == (common.Address{}) {
		return nil, errors.New("operator address is required")
	}
	if cfg.DecisionTTL <= 0 || cfg.DecisionTTL > decision.MaxTTL || cfg.Deadline < cfg.DecisionTTL || cfg.Deadline > decision.MaxDeadline {
		return nil, errors.New("decision TTL and deadline out of bounds")
	}
	if cfg.MarketOpen == nil {
		return nil, errors.New("market hours function is required")
	}
	if reader == nil || routes == nil {
		return nil, errors.New("reader and routes are required")
	}
	return &Policy{cfg: cfg, reader: reader, routes: routes}, nil
}

func (p *Policy) strategy() decision.Strategy {
	if p.name != nil {
		return *p.name
	}
	return decision.Strategy{Name: StrategyName, Version: params.StrategyVersion}
}

func (p *Policy) hold(now time.Time, res Result, reason string, ans *provider.Answer) Result {
	res.Kind = decision.KindHold
	res.Reason = reason
	res.Decision = decision.Decision{
		Kind:      decision.KindHold,
		ChainID:   p.cfg.ChainID,
		Vault:     p.cfg.Params.Vault,
		ExpiresAt: now.Add(p.cfg.DecisionTTL).Unix(),
		Reason:    reason,
		Strategy:  p.strategy(),
	}
	if ans != nil {
		res.Decision.Provider = &decision.Provider{
			Name: ans.Provider, Model: ans.Model,
			Answer: decision.Answer{Choice: ans.Choice, Confidence: ans.Confidence},
		}
	}
	return res
}

// Hold returns a hold decision with a reason, for callers that stop before policy (for example provider errors).
func (p *Policy) Hold(now time.Time, reason string) Result { return p.hold(now, Result{}, reason, nil) }

// Gate runs the checks that do not need a provider answer. It returns ok=false with a hold result when the tick
// should not ask the provider at all.
func (p *Policy) Gate(now time.Time, snap market.Snapshot, trades []time.Time) (Result, bool) {
	var res Result
	if !p.gate(&res, now, snap, trades) {
		return p.hold(now, res, failedReason(res), nil), false
	}
	return res, true
}

func (p *Policy) gate(res *Result, now time.Time, snap market.Snapshot, trades []time.Time) bool {
	prm := p.cfg.Params
	if !res.check("snapshot-binding", snap.ChainID == p.cfg.ChainID && snap.Vault == prm.Vault, "") {
		return false
	}
	if prm.MarketHoursOnly && !res.check("market-hours", p.cfg.MarketOpen(now), "outside the configured session") {
		return false
	}
	if snap.Sequencer != nil && !res.check("sequencer", snap.Sequencer.Ready, "sequencer down or in grace period") {
		return false
	}
	// The vault's per-grant rate limit binds every orchestrator instance. Skip the provider when no configured grant
	// has an execution left; Decide checks the chosen grant again.
	if limited, detail := allRateLimited(snap); limited && !res.check("rate-limit", false, detail) {
		return false
	}
	var last time.Time
	inDay := 0
	for _, t := range trades {
		if t.After(last) {
			last = t
		}
		if now.Sub(t) < 24*time.Hour {
			inDay++
		}
	}
	cooldown := time.Duration(prm.CooldownSeconds) * time.Second
	if !last.IsZero() && !res.observe("cooldown", now.Sub(last) >= cooldown, fmt.Sprintf("last trade %s ago", now.Sub(last).Round(time.Second))) {
		return false
	}
	return res.observe("max-trades-per-day", inDay < prm.MaxTradesPerDay, fmt.Sprintf("%d trades in 24h", inDay))
}

// allRateLimited reports whether the snapshot has grants and every one has no executions left in its window.
func allRateLimited(snap market.Snapshot) (bool, string) {
	if len(snap.Grants) == 0 {
		return false, ""
	}
	parts := make([]string, 0, len(snap.Grants))
	for _, g := range snap.Grants {
		if !g.RateLimited() {
			return false, ""
		}
		parts = append(parts, fmt.Sprintf("%s grant %s: %s", g.Side, g.ID, rateLimitDetail(*g.RateLimit, snap.BlockTime)))
	}
	return true, strings.Join(parts, "; ")
}

// rateLimitDetail describes an executionsRemaining reading, naming the reset time and how far away it is in chain time.
func rateLimitDetail(rl vault.RateLimit, chainNow int64) string {
	s := fmt.Sprintf("%d executions left", rl.Remaining)
	if rl.WindowResetsAt == 0 {
		return s + ", no window open"
	}
	s += ", window resets at " + vault.FormatTime(rl.WindowResetsAt)
	if wait := rl.WindowResetsAt - chainNow; wait > 0 {
		s += fmt.Sprintf(" (in %s)", time.Duration(wait)*time.Second)
	}
	return s
}

func failedReason(res Result) string {
	for _, c := range res.Checks {
		if !c.OK {
			if c.Detail != "" {
				return c.Name + ": " + c.Detail
			}
			return c.Name
		}
	}
	return "policy refused"
}

// decide turns a validated provider answer into a hold or swap decision. Errors are chain read failures; every
// policy refusal is a hold with a reason.
func (p *Policy) decide(ctx context.Context, now time.Time, snap market.Snapshot, ans provider.Answer, trades []time.Time, size sizeFunc) (Result, error) {
	var res Result
	a := &ans
	if err := ans.Validate(); err != nil {
		return p.hold(now, res, "invalid provider answer: "+err.Error(), nil), nil
	}
	if !p.gate(&res, now, snap, trades) {
		return p.hold(now, res, failedReason(res), a), nil
	}
	prm := p.cfg.Params
	if ans.Choice == decision.ChoiceHold {
		return p.hold(now, res, "provider chose hold", a), nil
	}
	if !res.observe("min-confidence", ans.Confidence >= prm.MinConfidence,
		fmt.Sprintf("confidence %.3f, minimum %.3f", ans.Confidence, prm.MinConfidence)) {
		return p.hold(now, res, failedReason(res), a), nil
	}

	side := "buy"
	grantID, tokenIn, tokenOut := prm.GrantIDs.Buy, prm.QuoteToken, prm.StockToken
	inState := snap.Quote
	if ans.Choice == decision.ChoiceSell {
		side = "sell"
		grantID, tokenIn, tokenOut = prm.GrantIDs.Sell, prm.StockToken, prm.QuoteToken
		inState = snap.Stock
	}
	if !res.check("grant-configured", grantID != nil, "no "+side+" grant in params") {
		return p.hold(now, res, failedReason(res), a), nil
	}

	deadline := now.Add(p.cfg.Deadline)
	g, err := p.reader.GetGrant(ctx, grantID)
	if err != nil {
		return Result{}, fmt.Errorf("read grant: %w", err)
	}
	ok := res.check("grant-exists", g.Exists(), "") &&
		res.check("grant-operator", g.Operator == p.cfg.Operator, "grant operator is not this Farmhand's signer") &&
		res.check("grant-not-revoked", !g.Revoked, "") &&
		res.check(vault.CodeGrantInvalidated, !g.Invalidated, "") &&
		res.check("grant-not-expired", uint64(now.Unix()) < g.Expiry, "grant expired") &&
		res.check("deadline-exceeds-permit", uint64(deadline.Unix()) <= g.Expiry, "grant expires before the swap deadline") &&
		res.check("grant-tokens", g.TokenIn == tokenIn && g.TokenOut == tokenOut, "grant token pair does not match the "+side+" side")
	if !ok {
		return p.hold(now, res, failedReason(res), a), nil
	}
	enabled, err := p.reader.IsAdapterEnabled(ctx, g.Adapter)
	if err != nil {
		return Result{}, fmt.Errorf("read adapter: %w", err)
	}
	if !res.check("adapter-enabled", enabled, "") {
		return p.hold(now, res, failedReason(res), a), nil
	}
	rl, err := p.reader.ExecutionsRemaining(ctx, grantID)
	if err != nil {
		return Result{}, fmt.Errorf("read rate limit: %w", err)
	}
	res.RateLimit = &rl
	if !res.observe("rate-limit", rl.Remaining > 0, side+" grant: "+rateLimitDetail(rl, snap.BlockTime)) {
		return p.hold(now, res, failedReason(res), a), nil
	}

	// Refuse unsafe token settings: an oracle-checked token must be at or below the default spread. A token whose price
	// check the owner turned off has no on-chain floor or spread; its swaps are bounded by a venue quote instead.
	checkOff := false
	for _, t := range []common.Address{tokenIn, tokenOut} {
		tc, err := p.reader.GetToken(ctx, t)
		if err != nil {
			return Result{}, fmt.Errorf("read token config: %w", err)
		}
		name := "token " + t.Hex()
		ok := res.observe("token-allowed", tc.Allowed, name)
		if ok && tc.OracleCheckDisabled {
			checkOff = true
			res.observe("token-price-check-off", true, name+" has the price check off: the minimum output comes from a venue quote")
		} else if ok {
			ok = res.check("token-oracle-checked", true, "") &&
				res.check("token-spread", tc.MaxSpreadBps <= RecommendedMaxSpreadBps,
					fmt.Sprintf("%s spread %d bps above the recommended %d", name, tc.MaxSpreadBps, RecommendedMaxSpreadBps))
		}
		// A configured feed prices the token whether or not its check is on, so it must be the chain config's feed.
		if ok && (!tc.OracleCheckDisabled || tc.Feed != (common.Address{})) {
			if want, has := p.cfg.ExpectedFeeds[t]; has {
				ok = res.check("token-feed", tc.Feed == want, name+" feed differs from the chain config")
			}
		}
		if !ok {
			return p.hold(now, res, failedReason(res), a), nil
		}
	}
	// With a token's price check off, the vault enforces no floor. On a mainnet that is allowed only through a guarded
	// adapter, whose TWAP floor is on-chain; the runner's own quote bound is never the only protection there.
	if checkOff && minout.Mainnet(p.cfg.ChainID) {
		bound := minout.PriceBound(false, slices.Contains(p.cfg.GuardedAdapters, g.Adapter))
		if !res.check(minout.UnboundedPrice, bound != minout.BoundNone, "price check off and adapter "+g.Adapter.Hex()+" is not a guarded adapter") {
			return p.hold(now, res, failedReason(res), a), nil
		}
	}
	// A guarded adapter in its production profile refuses swaps while a token's check is off: hold rather than
	// simulate a swap it will revert.
	if or, ok := p.cfg.Quotes.(minout.OracleRequirer); ok && checkOff && slices.Contains(p.cfg.GuardedAdapters, g.Adapter) {
		required, err := or.OracleRequired(ctx, g.Adapter)
		detail := "the guarded adapter requires the price check on"
		if err != nil {
			detail = "the guarded adapter's oracleRequired() could not be read"
		}
		if !res.check(minout.HoldOracleCheckRequired, !required, detail) {
			return p.hold(now, res, failedReason(res), a), nil
		}
	}

	// Size comes from the parameters, never from the provider, and only shrinks to fit the grant and balance.
	target, err := size(side, snap)
	if err != nil {
		res.check("size", false, err.Error())
		return p.hold(now, res, failedReason(res), a), nil
	}
	res.TargetIn = target
	amountIn := minBig(target, g.MaxAmountPerTrade, g.Remaining(), inState.VaultBalance)
	if !res.observe("size", amountIn.Sign() > 0, fmt.Sprintf("target %s, per-trade cap %s, remaining %s, balance %s",
		target, g.MaxAmountPerTrade, g.Remaining(), inState.VaultBalance)) {
		return p.hold(now, res, failedReason(res), a), nil
	}

	// Route: only candidates whose hash the grant allows on-chain.
	cands, notes := p.routes.Candidates(ctx, tokenIn, tokenOut, amountIn, prm.Vault)
	res.RouteNotes = notes
	var chosen *route.Candidate
	for i := range cands {
		allowed, err := p.reader.IsRouteAllowed(ctx, grantID, vault.RouteHash(cands[i].Path))
		if err != nil {
			return Result{}, fmt.Errorf("read route permission: %w", err)
		}
		if allowed {
			chosen = &cands[i]
			break
		}
		res.RouteNotes = append(res.RouteNotes, cands[i].Source+" route not allowed by grant")
	}
	if !res.check("route-allowed", chosen != nil, "no candidate route is allowed by the grant") {
		return p.hold(now, res, failedReason(res), a), nil
	}
	res.Route = chosen

	// Minimum output: the vault's oracle floor read on-chain, and a fresh venue quote read on-chain less the owner's
	// slippage limit. Never the provider's or the Trading API's numbers.
	checked, floor, err := p.reader.PriceFloor(ctx, grantID, amountIn)
	if err != nil {
		res.check("oracle-floor", false, err.Error())
		return p.hold(now, res, failedReason(res), a), nil
	}
	res.Floor = floor
	in := minout.Input{OracleChecked: checked, Floor: floor, SlippageBps: p.cfg.MaxSlippageBps, QuoteErr: minout.ErrNoQuoter}
	if p.cfg.Quotes != nil {
		q, qerr := p.cfg.Quotes.Quote(ctx, minout.Request{Adapter: g.Adapter, TokenIn: tokenIn, TokenOut: tokenOut,
			Encoding: chosen.Encoding, Path: chosen.Path, AmountIn: amountIn})
		in.Quote, in.QuoteErr = q, qerr
		if qerr == nil {
			res.Quote = &q
		} else {
			res.RouteNotes = append(res.RouteNotes, "venue quote: "+qerr.Error())
		}
	}
	mo := minout.Compute(in)
	res.MinOut = &mo
	if mo.Hold != "" {
		res.check(mo.Hold, false, mo.Detail)
		return p.hold(now, res, failedReason(res), a), nil
	}
	if checked {
		res.check("oracle-floor", true, "")
	}
	res.observe("min-out", true, mo.Detail)
	minOut := mo.MinOut

	if p.cfg.Preflight != nil {
		checks, err := p.cfg.Preflight.Check(ctx, PreflightRequest{
			Side: side, Adapter: g.Adapter, TokenIn: tokenIn, TokenOut: tokenOut,
			AmountIn: new(big.Int).Set(amountIn), MinAmountOut: new(big.Int).Set(minOut),
			ExpectedOut: expectedOut(side, snap, amountIn, minOut, res.Quote),
		})
		if err != nil {
			return Result{}, fmt.Errorf("preflight: %w", err)
		}
		for _, c := range checks {
			res.Checks = append(res.Checks, c)
			if !c.OK {
				return p.hold(now, res, failedReason(res), a), nil
			}
		}
	}

	d := decision.Decision{
		Kind:         decision.KindSwap,
		ChainID:      p.cfg.ChainID,
		Vault:        prm.Vault,
		GrantID:      new(big.Int).Set(grantID),
		AmountIn:     amountIn,
		MinAmountOut: new(big.Int).Set(minOut),
		Route:        append([]byte(nil), chosen.Path...),
		Deadline:     deadline.Unix(),
		ExpiresAt:    now.Add(p.cfg.DecisionTTL).Unix(),
		Provider: &decision.Provider{
			Name: ans.Provider, Model: ans.Model,
			Answer: decision.Answer{Choice: ans.Choice, Confidence: ans.Confidence},
		},
		Strategy: p.strategy(),
	}
	if err := decision.Validate(d, now); err != nil {
		res.check("decision-valid", false, err.Error())
		return p.hold(now, res, failedReason(res), a), nil
	}
	res.Kind = decision.KindSwap
	res.Decision = d
	return res, nil
}

// targetSize converts the parameter trade size into input token units. Sells convert the quote amount to stock
// units with the oracle prices from the snapshot.
func (p *Policy) targetSize(side string, snap market.Snapshot) (*big.Int, error) {
	quoteAmt, err := p.cfg.Params.TradeSizeUnits(snap.Quote.Decimals)
	if err != nil {
		return nil, err
	}
	if side == "buy" {
		return quoteAmt, nil
	}
	sp, qp := snap.Stock.Price, snap.Quote.Price
	if sp == nil || qp == nil || !sp.Usable || !qp.Usable {
		return nil, errors.New("oracle prices unavailable or stale")
	}
	// stock = quote * qPrice * 10^(stockDec + sFeedDec) / (sPrice * 10^(quoteDec + qFeedDec))
	num := new(big.Int).Mul(quoteAmt, qp.Answer)
	num.Mul(num, pow10(int64(snap.Stock.Decimals)+int64(sp.Decimals)))
	den := new(big.Int).Mul(sp.Answer, pow10(int64(snap.Quote.Decimals)+int64(qp.Decimals)))
	return num.Quo(num, den), nil
}

// expectedOut values amountIn at the snapshot's Chainlink prices, without the adapter's or the vault's spread. When a
// price is unusable or missing, as for a token with no feed, it falls back to the venue quote, then to the minimum. It
// never returns less than the minimum.
func expectedOut(side string, snap market.Snapshot, amountIn, floor *big.Int, q *minout.Quote) *big.Int {
	in, out := snap.Quote, snap.Stock
	if side == "sell" {
		in, out = snap.Stock, snap.Quote
	}
	pi, po := in.Price, out.Price
	if pi == nil || po == nil || !pi.Usable || !po.Usable || po.Answer.Sign() <= 0 {
		if q != nil && q.AmountOut != nil && q.AmountOut.Cmp(floor) > 0 {
			return new(big.Int).Set(q.AmountOut)
		}
		return new(big.Int).Set(floor)
	}
	// out = in * pIn * 10^(outDec + outFeedDec) / (pOut * 10^(inDec + inFeedDec))
	num := new(big.Int).Mul(amountIn, pi.Answer)
	num.Mul(num, pow10(int64(out.Decimals)+int64(po.Decimals)))
	den := new(big.Int).Mul(po.Answer, pow10(int64(in.Decimals)+int64(pi.Decimals)))
	v := num.Quo(num, den)
	if v.Cmp(floor) < 0 {
		return new(big.Int).Set(floor)
	}
	return v
}

func pow10(n int64) *big.Int { return new(big.Int).Exp(big.NewInt(10), big.NewInt(n), nil) }

func minBig(vals ...*big.Int) *big.Int {
	var m *big.Int
	for _, v := range vals {
		if v == nil {
			return new(big.Int)
		}
		if m == nil || v.Cmp(m) < 0 {
			m = v
		}
	}
	return new(big.Int).Set(m)
}
