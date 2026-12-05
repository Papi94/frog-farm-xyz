package agent

import (
	"math/big"
	"sync"
	"time"
)

// DefaultWriteCallsPerMinute bounds the tools that are not read-only (execute_trade, sign_report, submit_report,
// authorize_reporter, propose_permission, and any later one), so a looping or prompt-injected host cannot sign and
// send without pause.
const DefaultWriteCallsPerMinute = 12

// DefaultTradeMinInterval is the least time between two live execute_trade broadcasts. The on-chain grant window
// bounds executions that land; this also bounds the gas a host can burn on transactions that revert.
const DefaultTradeMinInterval = 30 * time.Second

// Codes of the write-tool throttle.
const (
	// CodeWriteRateLimited: more than WriteCallsPerMinute state-changing tool calls in the last minute.
	CodeWriteRateLimited = "write-rate-limited"
	// CodeTradeCooldown: a live execute_trade within TradeMinInterval of the previous broadcast.
	CodeTradeCooldown = "trade-cooldown"
)

// GuardOptions are the local spending guards of the write tools. The zero value is the safe default.
type GuardOptions struct {
	// WriteCallsPerMinute bounds the non-read-only tools over a sliding minute. Zero means
	// DefaultWriteCallsPerMinute; a negative value disables the bound and exists for tests only.
	WriteCallsPerMinute int
	// TradeMinInterval is the least time between two live execute_trade broadcasts. Zero means
	// DefaultTradeMinInterval; a negative value disables it and exists for tests only.
	TradeMinInterval time.Duration
	// MaxFeePerGasWei lowers the chain's pinned per-gas fee cap (PinnedFeeCap). Nil keeps the pinned cap; a value
	// above it is refused by New.
	MaxFeePerGasWei *big.Int
	// MaxTradeFeeWei lowers the chain's pinned per-trade fee budget. Nil keeps the pinned budget; a value above it
	// is refused by New.
	MaxTradeFeeWei *big.Int

	// feeCap is the effective cap New resolved.
	feeCap FeeCap
}

// resolve applies defaults and the fee cap for chainID.
func (g *GuardOptions) resolve(chainID uint64) error {
	if g.WriteCallsPerMinute == 0 {
		g.WriteCallsPerMinute = DefaultWriteCallsPerMinute
	}
	if g.TradeMinInterval == 0 {
		g.TradeMinInterval = DefaultTradeMinInterval
	}
	c, err := resolveFeeCap(chainID, g.MaxFeePerGasWei, g.MaxTradeFeeWei)
	if err != nil {
		return err
	}
	g.feeCap = c
	return nil
}

// writeLimiter is the in-process state of the write throttle. It resets when the process restarts; the durable
// guards across restarts are the revert breaker, the pending-transaction latch, and the grant's own on-chain window.
type writeLimiter struct {
	mu        sync.Mutex
	calls     []time.Time
	lastTrade time.Time
}

// allowWrite applies the write throttle to a call of a tool that is not read-only. The trade cooldown is checked
// first, so a refused trade does not use up the per-minute budget.
func (a *Agent) allowWrite(name string) *ToolError {
	g := a.o.Actions.Guards
	l := &a.writes
	l.mu.Lock()
	defer l.mu.Unlock()
	now := a.o.Now()
	if name == ToolExecuteTrade && !a.o.Practice && g.TradeMinInterval > 0 && !l.lastTrade.IsZero() &&
		now.Before(l.lastTrade.Add(g.TradeMinInterval)) {
		return fail(CodeTradeCooldown)
	}
	if g.WriteCallsPerMinute < 0 {
		return nil
	}
	cut := now.Add(-time.Minute)
	keep := l.calls[:0]
	for _, t := range l.calls {
		if t.After(cut) {
			keep = append(keep, t)
		}
	}
	l.calls = keep
	if len(l.calls) >= g.WriteCallsPerMinute {
		return fail(CodeWriteRateLimited)
	}
	l.calls = append(l.calls, now)
	return nil
}

// noteBroadcast starts the trade cooldown. broadcast calls it once a transaction is signed, before it is sent.
func (a *Agent) noteBroadcast() {
	a.writes.mu.Lock()
	defer a.writes.mu.Unlock()
	a.writes.lastTrade = a.o.Now()
}
