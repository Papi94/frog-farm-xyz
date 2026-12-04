package policy

import (
	"context"
	"errors"
	"math/big"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// sizeFunc returns the target input amount for a side, before the grant, budget, and balance shrink it.
type sizeFunc func(side string, snap market.Snapshot) (*big.Int, error)

// Decide turns a validated provider answer into a hold or swap decision, sized from the parameter file's tradeSize.
// Errors are chain read failures; every policy refusal is a hold with a reason.
func (p *Policy) Decide(ctx context.Context, now time.Time, snap market.Snapshot, ans provider.Answer, trades []time.Time) (Result, error) {
	return p.decide(ctx, now, snap, ans, trades, p.targetSize)
}

// DecideSized is Decide with the target input amount supplied by the caller: an SDK strategy's size request after
// the SDK engine clamped it. Every check is the same as Decide's. The amount still only shrinks: policy takes the
// smallest of the target, the grant's per-trade cap, its remaining budget, and the vault balance, read on-chain now,
// and the minimum output is the vault's oracle floor for that amount. A missing or non-positive target holds.
func (p *Policy) DecideSized(ctx context.Context, now time.Time, snap market.Snapshot, ans provider.Answer, trades []time.Time, target *big.Int) (Result, error) {
	fixed := func(string, market.Snapshot) (*big.Int, error) {
		if target == nil || target.Sign() <= 0 {
			return nil, errors.New("no positive target amount")
		}
		return new(big.Int).Set(target), nil
	}
	return p.decide(ctx, now, snap, ans, trades, fixed)
}

// ForStrategy returns a copy of the policy that names s in its decisions instead of the Stock Trader. The SDK runner
// uses it so decisions and reports carry the SDK strategy's name and version.
func (p *Policy) ForStrategy(s decision.Strategy) *Policy {
	q := *p
	q.name = &s
	return &q
}

// WithSlippage returns a copy of the policy that bounds minimum outputs with the owner's slippage limit bps, as read
// from the signed settings (sdk.Engine.MaxSlippageBps).
func (p *Policy) WithSlippage(bps int64) *Policy {
	q := *p
	q.cfg.MaxSlippageBps = bps
	return &q
}
