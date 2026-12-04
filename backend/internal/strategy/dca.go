package strategy

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
)

// Hopper, the Steady Buyer: a rules-only dollar-cost averager. It buys a fixed amount on a fixed schedule and never
// sells. It skips a buy only when something is broken (permit, prices, peg, costs, gas, inventory, or its own checks)
// or the budget is spent, and every skip has a typed hold reason. It never asks a decision model, reads no news, and
// has no drawdown stop: parking a buy-only strategy after a fall would only stop it buying when it is meant to.
// Revoking the permit is the owner's stop.

const (
	// NameDCA is Hopper's registry key.
	NameDCA = "rules.dca"
	// DCAModelID identifies the rulebook in reports, as model {name: "rules", id: DCAModelID}.
	DCAModelID = "dca-1.1.0"
)

// Network selects the rule profile. Only testnet is built: on mainnet Hopper also needs the news integrity rules
// (a severe broken-token flag pauses buys, and a stale news snapshot holds), which are not implemented yet.
type Network string

const (
	NetworkTestnet Network = "testnet"
	NetworkMainnet Network = "mainnet"
)

// DCAParams are Hopper's rule thresholds. Amounts are in quote token base units; prices are Chainlink USD answers
// with 8 decimals.
type DCAParams struct {
	Network       Network
	QuoteDecimals uint8
	BaseDecimals  uint8
	// BuyAmount is the fixed buy (10 tUSDC). MinAmount is the smallest buy worth making (5 tUSDC).
	BuyAmount *big.Int
	MinAmount *big.Int
	// CadenceSeconds is the time between buys (6 h; the owner may choose a slower cadence, such as 16.8 h).
	CadenceSeconds int64
	// WindowSeconds and WindowLimit are the runner's own rolling execution check, matching the grant (1 per 6 h).
	// Hopper's cadence never puts two of its buys in one rolling window, so more than WindowLimit means something
	// else used the grant, and Hopper holds.
	WindowSeconds int64
	WindowLimit   int
	// MaxFeedAgeSeconds bounds the Chainlink round age (24 h heartbeat + 1 h).
	MaxFeedAgeSeconds int64
	// MaxRefAgeSeconds bounds the age of the real-market reference price.
	MaxRefAgeSeconds int64
	// MaxRefGapBps bounds the gap between the test-market feed and the reference price.
	MaxRefGapBps int64
	// MaxPegGapBps bounds how far real USDC may be from $1.
	MaxPegGapBps int64
	// MinGasTrades is how many trades the operator's gas must still cover.
	MinGasTrades int64
	// CostLimitBps is the per-trade cost limit (R28). On Hedera the adapter's 50 bps spread is constant, so the
	// 100 bps limit never fires there.
	CostLimitBps int64
	// FillQualityMarginBps is added to CostLimitBps for the G8 fill-quality park.
	FillQualityMarginBps int64
}

// DefaultDCAParams returns Hopper's Hedera testnet defaults: 10 tUSDC (6 decimals) of tWBTC (8 decimals) every 6 h.
func DefaultDCAParams() DCAParams {
	return DCAParams{
		Network: NetworkTestnet, QuoteDecimals: 6, BaseDecimals: 8,
		BuyAmount: big.NewInt(10_000_000), MinAmount: big.NewInt(5_000_000),
		CadenceSeconds: 21600, WindowSeconds: 21600, WindowLimit: 1,
		MaxFeedAgeSeconds: 90000, MaxRefAgeSeconds: 900, MaxRefGapBps: 150, MaxPegGapBps: 100,
		MinGasTrades: 5, CostLimitBps: 100, FillQualityMarginBps: 25,
	}
}

// Validate checks the thresholds. It refuses mainnet until the news integrity rules exist.
func (p DCAParams) Validate() error {
	switch p.Network {
	case NetworkTestnet:
	case NetworkMainnet:
		return errors.New("rules.dca on mainnet needs the news integrity rules, which are not built yet")
	default:
		return fmt.Errorf("unknown network %q", p.Network)
	}
	if p.QuoteDecimals > 36 || p.BaseDecimals > 36 {
		return errors.New("token decimals out of range")
	}
	if p.BuyAmount == nil || p.MinAmount == nil || p.MinAmount.Sign() <= 0 || p.BuyAmount.Cmp(p.MinAmount) < 0 {
		return errors.New("buy amount must be at least the positive minimum amount")
	}
	if p.CadenceSeconds < p.WindowSeconds || p.CadenceSeconds > 7*86400 {
		return errors.New("cadence must be at least the execution window and at most 7 days")
	}
	if p.WindowSeconds <= 0 || p.WindowLimit < 1 {
		return errors.New("execution window must be positive")
	}
	for name, v := range map[string]int64{
		"maxFeedAge": p.MaxFeedAgeSeconds, "maxRefAge": p.MaxRefAgeSeconds, "maxRefGap": p.MaxRefGapBps,
		"maxPegGap": p.MaxPegGapBps, "minGasTrades": p.MinGasTrades, "costLimit": p.CostLimitBps,
	} {
		if v <= 0 {
			return fmt.Errorf("%s must be positive", name)
		}
	}
	if p.FillQualityMarginBps < 0 {
		return errors.New("fill quality margin must not be negative")
	}
	return nil
}

// GuardStatus is the safeguard state the runner persisted from earlier ticks.
type GuardStatus struct {
	State GuardState
	// Until ends a pause. A parked Farmhand waits for an owner-signed resume instead.
	Until time.Time
}

// DCAFacts are Hopper's inputs for one tick. Everything comes from the chain or a price source; nothing comes from
// a model or from news.
type DCAFacts struct {
	// Permit (chain): the buy grant is live (exists, not revoked) and its expiry.
	GrantLive      bool
	GrantExpiresAt time.Time
	// BudgetLeft is the buy grant's remaining budget and VaultQuote the vault's quote balance, in quote units.
	BudgetLeft *big.Int
	VaultQuote *big.Int
	// BookReadable is false when the chain book (Executed events on the grant) could not be read.
	BookReadable bool
	// LastBuyAt is the block time of the latest Executed on the buy grant, from the chain only. Nil means no buy yet,
	// so the first buy is due at hire.
	LastBuyAt *time.Time
	// ExecutionsInWindow counts the grant's executions in the rolling window ending now.
	ExecutionsInWindow int

	// FeedPriceE8 and FeedUpdatedAt are the Chainlink BTC/USD round (X1).
	FeedPriceE8   int64
	FeedUpdatedAt time.Time
	// PegPriceE8 is Chainlink USDC/USD (X2). Zero means unknown.
	PegPriceE8 int64
	// RefPriceE8 and RefAt are the real-market reference price (X3). Zero means unknown.
	RefPriceE8 int64
	RefAt      time.Time

	// CostBps is the per-side cost of this trade (X10).
	CostBps int64
	// OperatorGasTrades is how many more trades the operator's gas balance covers.
	OperatorGasTrades int64
	// AdapterBaseInventory is the adapter's balance of the bought token, in base token units.
	AdapterBaseInventory *big.Int
	// RecentFillGapsBps are (fair - received) / fair for recent fills, oldest first.
	RecentFillGapsBps []int64

	Guard GuardStatus
}

// DCA is Hopper.
type DCA struct{ p DCAParams }

// NewDCA validates params and returns Hopper.
func NewDCA(p DCAParams) (*DCA, error) {
	if err := p.Validate(); err != nil {
		return nil, err
	}
	return &DCA{p: p}, nil
}

func (d *DCA) Name() string  { return NameDCA }
func (d *DCA) Model() string { return DCAModelID }
func (d *DCA) Kind() Kind    { return KindRules }

// Size is the code-set buy amount: the fixed amount, shrunk to the budget left and the vault's balance. There are no
// size tiers and no catch-up for missed buys.
func (d *DCA) Size(f DCAFacts) *big.Int {
	out := new(big.Int).Set(d.p.BuyAmount)
	for _, v := range []*big.Int{f.BudgetLeft, f.VaultQuote} {
		if v != nil && v.Cmp(out) < 0 {
			out.Set(v)
		}
	}
	if out.Sign() < 0 {
		out.SetInt64(0)
	}
	return out
}

// Decide applies Hopper's rules in precedence order: permit and safety gate, safeguards, pre-rules, sizing. The first
// "no" wins. It returns buy with confidence 1 or a typed hold; it never returns sell.
func (d *DCA) Decide(_ context.Context, in Input) (Verdict, error) {
	if in.DCA == nil {
		return hold(HoldConfigError, "input"), errors.New("rules.dca needs DCA facts")
	}
	if in.Now.IsZero() {
		return hold(HoldConfigError, "input"), errors.New("rules.dca needs the tick time")
	}
	f, now, p := *in.DCA, in.Now, d.p
	if f.BudgetLeft == nil || f.VaultQuote == nil || f.AdapterBaseInventory == nil {
		return hold(HoldConfigError, "input"), errors.New("rules.dca facts are incomplete")
	}
	size := d.Size(f)

	// S2 safety gate.
	if !f.GrantLive || !now.Before(f.GrantExpiresAt) {
		return hold(HoldPermitExpired, "S2.permit"), nil
	}
	if f.BudgetLeft.Cmp(p.MinAmount) < 0 {
		return hold(HoldBudgetSpent, "S2.budget"), nil
	}
	if !f.BookReadable {
		return hold(HoldWaitingForIndexer, "S2.book"), nil
	}
	// At most WindowLimit executions in the rolling window. R26 spaces Hopper's own buys; this catches any others.
	if f.ExecutionsInWindow > p.WindowLimit {
		return hold(HoldWindow, "S2.window"), nil
	}
	if f.FeedPriceE8 <= 0 || age(now, f.FeedUpdatedAt) > p.MaxFeedAgeSeconds {
		return hold(HoldPriceStale, "S2.feed"), nil
	}
	if f.PegPriceE8 <= 0 || gapExceeds(f.PegPriceE8, 100_000_000, p.MaxPegGapBps) {
		return hold(HoldRuleBlock, "S2.peg"), nil
	}
	if f.OperatorGasTrades < p.MinGasTrades {
		return hold(HoldOperatorGasLow, "S2.gas"), nil
	}
	if f.AdapterBaseInventory.Cmp(baseFor(size, f.FeedPriceE8, p.QuoteDecimals, p.BaseDecimals)) < 0 {
		return hold(HoldAdapterInventory, "S2.inventory"), nil
	}

	// Safeguards. Hopper has no drawdown stop; only the persisted guard state and G8 fill quality apply.
	switch f.Guard.State {
	case "":
	case GuardParked:
		return hold(HoldGuardParked, "guard"), nil
	case GuardPaused:
		if now.Before(f.Guard.Until) {
			v := hold(HoldGuardPaused, "guard")
			v.NextLookAt = f.Guard.Until
			return v, nil
		}
	case GuardBuysPaused:
		if now.Before(f.Guard.Until) {
			v := hold(HoldBuysPaused, "guard")
			v.NextLookAt = f.Guard.Until
			return v, nil
		}
	default:
		return hold(HoldConfigError, "guard"), fmt.Errorf("unknown guard state %q", f.Guard.State)
	}
	if FillQualityTrips(f.RecentFillGapsBps, p.CostLimitBps+p.FillQualityMarginBps) {
		v := hold(HoldGuardParked, "G8")
		v.Trip = &GuardTrip{ID: "G8", State: GuardParked}
		return v, nil
	}

	// Pre-rules.
	if f.LastBuyAt != nil {
		if next := f.LastBuyAt.Add(time.Duration(p.CadenceSeconds) * time.Second); now.Before(next) {
			v := hold(HoldNotDue, "R26")
			v.NextLookAt = next
			return v, nil
		}
	}
	if f.RefPriceE8 <= 0 || age(now, f.RefAt) > p.MaxRefAgeSeconds {
		return hold(HoldPriceStale, "R1h"), nil
	}
	if gapExceeds(f.FeedPriceE8, f.RefPriceE8, p.MaxRefGapBps) {
		return hold(HoldRuleBlock, "R7"), nil
	}
	if f.CostBps > p.CostLimitBps {
		return hold(HoldRuleBlock, "R28"), nil
	}

	// Sizing.
	if size.Cmp(p.MinAmount) < 0 {
		return hold(HoldTooSmall, "sizing"), nil
	}
	return Verdict{Choice: decision.ChoiceBuy, Confidence: 1, DecidedBy: "R26"}, nil
}

// age is how many seconds before now t was, or a huge value for an unknown or future time.
func age(now, t time.Time) int64 {
	if t.IsZero() || t.After(now) {
		return 1 << 62
	}
	return int64(now.Sub(t) / time.Second)
}

// gapExceeds reports whether |a/b - 1| exceeds limitBps, without division.
func gapExceeds(a, b, limitBps int64) bool {
	if b <= 0 {
		return true
	}
	diff := new(big.Int).Sub(big.NewInt(a), big.NewInt(b))
	diff.Abs(diff).Mul(diff, big.NewInt(10_000))
	return diff.Cmp(new(big.Int).Mul(big.NewInt(limitBps), big.NewInt(b))) > 0
}

// baseFor converts a quote amount to base token units at an 8-decimal USD price, rounding up. The quote token is
// counted as $1.
func baseFor(quote *big.Int, priceE8 int64, quoteDec, baseDec uint8) *big.Int {
	num := new(big.Int).Mul(quote, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(baseDec)+8), nil))
	den := new(big.Int).Mul(big.NewInt(priceE8), new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(quoteDec)), nil))
	q, r := new(big.Int).QuoRem(num, den, new(big.Int))
	if r.Sign() > 0 {
		q.Add(q, big.NewInt(1))
	}
	return q
}

// FillQualityTrips is safeguard G8: the mean fill gap over the last 5 fills is above limitBps. With fewer than 5
// fills it never trips.
func FillQualityTrips(gapsBps []int64, limitBps int64) bool {
	const n = 5
	if len(gapsBps) < n {
		return false
	}
	var sum int64
	for _, g := range gapsBps[len(gapsBps)-n:] {
		sum += g
	}
	return sum > limitBps*n
}
