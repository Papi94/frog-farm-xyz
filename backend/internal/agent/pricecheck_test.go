package agent_test

import (
	"encoding/json"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
)

func result[T any](t *testing.T, raw []byte) T {
	t.Helper()
	var env struct {
		Result T `json:"result"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatal(err)
	}
	return env.Result
}

// The vault's price check is the owner's option. With it off, grant_limits no longer blocks; quote_within_grant sets
// the minimum from the adapter's quote less 50 bps, and blocks with quote-unavailable when there is no quote; and
// simulate_trade never runs blind.
func TestPriceCheckOff(t *testing.T) {
	a, chain, _ := newAgent(t, agent.Keys{})
	chain.PriceCheckOff = map[common.Address]bool{agenttest.TWBTC: true}

	lim := result[agent.GrantLimits](t, call(t, a, agent.ToolGrantLimits, `{"grantId":"2"}`).Text)
	if lim.OracleChecked || lim.PriceCheck != "off" || len(lim.Blockers) != 0 || lim.MaxExecutableNowRaw != "10000000" {
		t.Fatalf("grant_limits: %+v", lim)
	}

	q := result[agent.Quote](t, call(t, a, agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"10000000"}`).Text)
	// The adapter quotes 16579; less 50 bps, rounded up: ceil(16579 × 0.995) = 16497.
	if q.OracleFloorOut != nil || q.QuotedAmountOut == nil || *q.QuotedAmountOut != "16579" || q.MinAmountOut == nil ||
		*q.MinAmountOut != "16497" || *q.MinOutBasis != "venue-quote" || q.MaxSlippageBps != 50 || !q.WouldPass || q.PriceCheck != "off" {
		t.Fatalf("quote: %+v", q)
	}

	s := result[agent.Simulation](t, call(t, a, agent.ToolSimulateTrade, `{"grantId":"2","amountIn":"10000000"}`).Text)
	if !s.OK || s.EffectiveMinAmountOut != "16497" || s.Blocker != nil || s.OracleFloorOut != nil {
		t.Fatalf("simulate: %+v", s)
	}

	// No quote: blocked, and the simulation does not run execute.
	chain.QuoteReverts = true
	q = result[agent.Quote](t, call(t, a, agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"10000000"}`).Text)
	if q.WouldPass || q.MinAmountOut != nil || len(q.Blockers) != 1 || q.Blockers[0] != agent.BlockQuoteUnavailable {
		t.Fatalf("quote without a venue quote: %+v", q)
	}
	before := chain.Calls["execute"]
	s = result[agent.Simulation](t, call(t, a, agent.ToolSimulateTrade, `{"grantId":"2","amountIn":"10000000"}`).Text)
	if s.OK || s.Blocker == nil || *s.Blocker != agent.BlockQuoteUnavailable || chain.Calls["execute"] != before {
		t.Fatalf("simulate without a venue quote: %+v", s)
	}
}

// With the check on, a failed quote still blocks the inventory adapter as before, and the oracle floor stays the
// minimum when it is above the quote bound.
func TestPriceCheckOnUnchanged(t *testing.T) {
	a, chain, _ := newAgent(t, agent.Keys{})
	lim := result[agent.GrantLimits](t, call(t, a, agent.ToolGrantLimits, `{"grantId":"2"}`).Text)
	if !lim.OracleChecked || lim.PriceCheck != "on" || len(lim.Blockers) != 0 {
		t.Fatalf("grant_limits: %+v", lim)
	}
	chain.QuoteReverts = true
	q := result[agent.Quote](t, call(t, a, agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"10000000"}`).Text)
	if q.WouldPass || q.OracleFloorOut == nil || *q.OracleFloorOut != "16496" || q.MinAmountOut == nil || *q.MinAmountOut != "16496" ||
		*q.MinOutBasis != "oracle-floor" || len(q.Blockers) != 1 || q.Blockers[0] != agent.BlockQuoteUnavailable {
		t.Fatalf("quote: %+v", q)
	}
}
