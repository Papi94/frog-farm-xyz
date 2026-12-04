package agent_test

import (
	"encoding/json"
	"slices"
	"strings"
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
	// On a testnet the plain adapter is allowed: priceBound says nothing on-chain bounds the price, without blocking.
	if lim.OracleChecked || lim.PriceCheck != "off" || lim.PriceBound != "unbounded" || len(lim.Blockers) != 0 || lim.MaxExecutableNowRaw != "10000000" {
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

// With the price check on, simulate_trade holds with price-unavailable, without running execute, when the vault
// returns a zero floor or its floor read reverts, as quote_within_grant and execute_trade do.
func TestSimulateHoldsWithoutFloor(t *testing.T) {
	for name, set := range map[string]func(c *agenttest.Chain){
		"zero floor":     func(c *agenttest.Chain) { c.FloorZero = true },
		"floor reverted": func(c *agenttest.Chain) { c.FloorReverts = true },
	} {
		a, chain, _ := newAgent(t, agent.Keys{})
		set(chain)
		s := result[agent.Simulation](t, call(t, a, agent.ToolSimulateTrade, `{"grantId":"2","amountIn":"10000000"}`).Text)
		if s.OK || s.Blocker == nil || *s.Blocker != agent.BlockPriceUnavailable || chain.Calls["execute"] != 0 {
			t.Fatalf("%s: %+v", name, s)
		}
		q := result[agent.Quote](t, call(t, a, agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"10000000"}`).Text)
		if q.WouldPass || q.MinAmountOut != nil {
			t.Fatalf("%s: quote %+v", name, q)
		}
	}
}

// The agent's slippage limit is the owner's: a lower maxSlippageBps from the vault's verified settings tightens the
// 50 bps default, and the untrusted indexer can never loosen it.
func TestOwnerSlippageTightensOnly(t *testing.T) {
	for _, c := range []struct {
		bps         int
		wantLimit   int64
		wantMinimum string
	}{
		{20, 20, "16546"}, // ceil(16579 × 0.998)
		{300, 50, "16497"},
	} {
		a, _, ix := newAgent(t, agent.Keys{})
		raw, err := agenttest.Summary("valid/settings-max-slippage.json")
		if err != nil {
			t.Fatal(err)
		}
		var doc map[string]any
		_ = json.Unmarshal(raw, &doc)
		doc["plan"].(map[string]any)["settings"].(map[string]any)["maxSlippageBps"] = c.bps
		body, _ := json.Marshal(doc)
		ix.Set("/v1/vaults/"+strings.ToLower(agenttest.Vault.Hex())+"/summary", 200, string(body))
		q := result[agent.Quote](t, call(t, a, agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"10000000"}`).Text)
		if q.MaxSlippageBps != c.wantLimit || q.MinAmountOut == nil || *q.MinAmountOut != c.wantMinimum {
			t.Fatalf("owner %d bps: %+v", c.bps, q)
		}
	}
}

// On a mainnet, the same grant blocks with unbounded-price, and through a guarded adapter it is bounded on-chain.
func TestUnboundedPriceOnMainnet(t *testing.T) {
	ix, err := agenttest.NewIndexer()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ix.Close)
	for _, guarded := range []bool{false, true} {
		chain := agenttest.NewChain()
		chain.PriceCheckOff = map[common.Address]bool{agenttest.TWBTC: true}
		c, err := agent.Pinned().Select(296, true)
		if err != nil {
			t.Fatal(err)
		}
		c = agenttest.Chain296(c)
		c.ChainID = 8453 // treated as a mainnet
		c.Adapters = append([]agent.Adapter(nil), c.Adapters...)
		c.Adapters[0].Guarded = guarded
		a, err := agent.New(agent.Options{Chain: c, Vault: agenttest.Vault, Practice: true, RPC: chain,
			Indexer: agent.NewIndexer(ix.URL, ix.Client()), Now: agenttest.Now})
		if err != nil {
			t.Fatal(err)
		}
		lim := result[agent.GrantLimits](t, call(t, a, agent.ToolGrantLimits, `{"grantId":"2"}`).Text)
		blocked := len(lim.Blockers) == 1 && lim.Blockers[0] == agent.BlockUnboundedPrice
		if guarded && (lim.PriceBound != "guard-twap" || len(lim.Blockers) != 0) || !guarded && (lim.PriceBound != "unbounded" || !blocked) {
			t.Fatalf("guarded %v: %+v", guarded, lim)
		}
		q := result[agent.Quote](t, call(t, a, agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"10000000"}`).Text)
		if q.WouldPass == !guarded {
			t.Fatalf("guarded %v: quote %+v", guarded, q)
		}
		if guarded {
			// The same guarded adapter in its production profile refuses swaps with the check off: the quote blocks
			// with oracle-check-required instead of offering a minimum.
			chain.OracleRequired = true
			q = result[agent.Quote](t, call(t, a, agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"10000000"}`).Text)
			if q.WouldPass || q.MinAmountOut != nil || !slices.Contains(q.Blockers, "oracle-check-required") {
				t.Fatalf("oracle required: %+v", q)
			}
		}
	}
}
