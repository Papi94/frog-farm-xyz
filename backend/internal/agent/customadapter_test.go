package agent_test

import (
	"encoding/json"
	"math/big"
	"slices"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// The Aave-style routes: abi.encode(uint8 direction, address pool), supply 1 and withdraw 2.
var (
	pool          = common.HexToAddress("0x8bab6d1b75f19e9ed9fce8b9bd338844ff79ae27")
	supplyRoute   = append(common.LeftPadBytes([]byte{1}, 32), common.LeftPadBytes(pool[:], 32)...)
	withdrawRoute = append(common.LeftPadBytes([]byte{2}, 32), common.LeftPadBytes(pool[:], 32)...)
	customCode    = []byte{0x60, 0x01, 0x60, 0x00, 0xf3}
)

// customRig has grant 4 for the agent's operator through agenttest.CustomAdapter, UUSDC to AUSDC, allowing only the
// supply route. The adapter is deployed but not enabled yet.
func customRig(t *testing.T, o rigOptions) *actionRig {
	t.Helper()
	o.mutate = func(c *agenttest.Chain) {
		c.Code = map[common.Address][]byte{agenttest.CustomAdapter: customCode, agenttest.UUSDC: {0x01}, agenttest.AUSDC: {0x01}}
		c.Enabled = map[common.Address]bool{}
		c.AllowedRoutes = map[int64][]common.Hash{4: {vault.RouteHash(supplyRoute)}}
		g2 := c.Grants[2]
		c.Grants[4] = vault.Grant{Operator: g2.Operator, Adapter: agenttest.CustomAdapter, TokenIn: agenttest.UUSDC,
			TokenOut: agenttest.AUSDC, MaxAmountPerTrade: big.NewInt(10_000_000), TotalBudget: big.NewInt(30_000_000),
			Spent: new(big.Int), Expiry: g2.Expiry, MaxExecutionsPerWindow: 4, WindowSeconds: 21600}
	}
	return newRig(t, o)
}

// proposeCustom proposes the custom adapter with the supply route vector, then the owner enables it.
func (r *actionRig) proposeCustom() {
	r.t.Helper()
	args, _ := json.Marshal(map[string]any{
		"adapter": agenttest.CustomAdapter.Hex(), "sourceUrl": "https://repo.sourcify.dev/contracts/full_match/296/" + agenttest.CustomAdapter.Hex() + "/",
		"routeEncoding": "custom", "routeVectors": []string{hexutil.Encode(supplyRoute)},
		"pairs":   []map[string]string{{"tokenIn": agenttest.UUSDC.Hex(), "tokenOut": agenttest.AUSDC.Hex()}},
		"purpose": "Lend idle USDC on Aave and take it back.",
	})
	if e, res := r.call(agent.ToolProposeAdapter, string(args)); e.Error != nil {
		r.t.Fatalf("propose_adapter: %s", res.Text)
	}
	r.chain.Enabled[agenttest.CustomAdapter] = true
}

func (r *actionRig) quote(args string) agent.Quote {
	r.t.Helper()
	e, res := r.call(agent.ToolQuoteWithinGrant, args)
	if e.Error != nil {
		r.t.Fatalf("quote: %s", res.Text)
	}
	var q agent.Quote
	_ = json.Unmarshal(e.Result, &q)
	return q
}

// TestCustomAdapterTrades: after the agent proposed it and the owner enabled it, a grant through the custom adapter
// quotes at the vault's oracle floor, simulates, and trades with the proposal's route vector; the decision report says
// so in its checks.
func TestCustomAdapterTrades(t *testing.T) {
	r := customRig(t, rigOptions{})
	r.proposeCustom()
	e, res := r.call(agent.ToolGrantLimits, `{"grantId":"4"}`)
	var gl agent.GrantLimits
	_ = json.Unmarshal(e.Result, &gl)
	if e.Error != nil || gl.AdapterKind != agent.CustomAdapterName || gl.AdapterCodehash == nil ||
		*gl.AdapterCodehash != strings.ToLower(crypto.Keccak256Hash(customCode).Hex()) || len(gl.Blockers) != 0 {
		t.Fatalf("grant_limits: %s", res.Text)
	}
	q := r.quote(`{"grantId":"4","amountIn":"10000000"}`)
	if !q.WouldPass || q.Route == nil || *q.Route != hexutil.Encode(supplyRoute) || q.MinAmountOut == nil ||
		q.OracleFloorOut == nil || *q.MinAmountOut != *q.OracleFloorOut || q.QuotedAmountOut != nil {
		t.Fatalf("quote %+v", q)
	}
	e, res = r.call(agent.ToolSimulateTrade, `{"grantId":"4","amountIn":"10000000"}`)
	var sim agent.Simulation
	_ = json.Unmarshal(e.Result, &sim)
	if e.Error != nil || !sim.OK || sim.Route != hexutil.Encode(supplyRoute) {
		t.Fatalf("simulate: %s", res.Text)
	}
	tr := r.trade(`{"grantId":"4","amountIn":"10000000"}`)
	if tr.Status != agent.TradeDryRunOK || tr.SimulatedAmountOut == nil || tr.Route == nil || *tr.Route != hexutil.Encode(supplyRoute) {
		t.Fatalf("trade %+v", tr)
	}
	qe, _ := r.call(agent.ToolQuoteWithinGrant, `{"grantId":"4","amountIn":"10000000"}`)
	agentPart := `{"strategy":{"name":"my-lender","version":"1.0.0"},"provider":{"name":"external"},"state":"buying",` +
		`"reasons":[{"code":"x-idle-cash","fields":[]}],"watch":[],"nextCheckAt":"1796399999"}`
	e, res = r.call(agent.ToolSignReport, `{"grantId":"4","kind":"decision","payload":`+agentPart+`,"fromQuote":`+string(qe.Result)+`}`)
	if e.Error != nil {
		t.Fatalf("sign_report: %s", res.Text)
	}
	var s agent.SignedReport
	_ = json.Unmarshal(e.Result, &s)
	vr, err := s.SignedRequest.Verify()
	if err != nil {
		t.Fatal(err)
	}
	if err := report.ValidatePayload(report.KindDecision, vr.Payload); err != nil {
		t.Fatalf("decision payload: %v", err)
	}
	var d struct {
		Checks []struct {
			Name string `json:"name"`
			OK   bool   `json:"ok"`
		} `json:"checks"`
		RouteHash string `json:"routeHash"`
	}
	_ = json.Unmarshal(vr.Payload, &d)
	names := []string{}
	for _, c := range d.Checks {
		names = append(names, c.Name)
	}
	if !slices.Contains(names, agent.CheckCustomAdapter) || !slices.Contains(names, agent.CheckAdapterCodehash) ||
		d.RouteHash != vault.RouteHash(supplyRoute).Hex() {
		t.Fatalf("decision %s", vr.Payload)
	}
}

// TestCustomAdapterRefusals: each rule refuses on its own.
func TestCustomAdapterRefusals(t *testing.T) {
	hold := func(r *actionRig, args, want string) {
		t.Helper()
		if tr := r.trade(args); tr.Status != agent.TradeHeld || tr.HoldReason == nil || *tr.HoldReason != want || tr.Broadcast {
			t.Fatalf("trade %s: %+v (hold %v), want %s", args, tr, deref(tr.HoldReason), want)
		}
	}
	trade := `{"grantId":"4","amountIn":"10000000"}`

	// Not enabled by the owner: an unpinned adapter, as before.
	r := customRig(t, rigOptions{})
	hold(r, trade, agent.BlockAdapterNotPinned)

	// Enabled, but this agent never proposed it and the indexer does not vouch for it.
	r = customRig(t, rigOptions{})
	r.chain.Enabled[agenttest.CustomAdapter] = true
	hold(r, trade, agent.BlockAdapterUnverified)
	// The indexer's ok watch with the same codehash vouches, but there is no route vector: an explicit route is needed.
	h := strings.ToLower(crypto.Keccak256Hash(customCode).Hex())
	r.ix.Set("/v1/vaults/"+strings.ToLower(agenttest.Vault.Hex())+"/adapters", 200, `{"chainId":296,"vault":"`+
		strings.ToLower(agenttest.Vault.Hex())+`","items":[{"adapter":"`+strings.ToLower(agenttest.CustomAdapter.Hex())+
		`","codehash":"`+h+`","observedCodehash":"`+h+`","status":"ok"}]}`)
	hold(r, trade, agent.BlockRouteRequired)
	if q := r.quote(`{"grantId":"4","amountIn":"10000000","route":"` + hexutil.Encode(supplyRoute) + `"}`); !q.WouldPass {
		t.Fatalf("indexer-vouched quote %+v", q)
	}

	// Proposed and enabled, then the code changed.
	r = customRig(t, rigOptions{})
	r.proposeCustom()
	r.chain.Code[agenttest.CustomAdapter] = []byte{0x60, 0x02}
	hold(r, trade, agent.BlockAdapterChanged)

	// A route the grant does not allow: the withdraw route.
	r = customRig(t, rigOptions{})
	r.proposeCustom()
	hold(r, `{"grantId":"4","amountIn":"10000000","route":"`+hexutil.Encode(withdrawRoute)+`"}`, agent.BlockRouteNotAllowed)
	if e, res := r.call(agent.ToolSimulateTrade, `{"grantId":"4","amountIn":"10000000","route":"`+hexutil.Encode(withdrawRoute)+`"}`); e.Error == nil ||
		e.Error.Code != agent.BlockRouteNotAllowed {
		t.Fatalf("simulate: %s", res.Text)
	}

	// The vault's price check off on a token: nothing bounds a custom adapter's price.
	r = customRig(t, rigOptions{})
	r.proposeCustom()
	r.chain.PriceCheckOff = map[common.Address]bool{agenttest.AUSDC: true}
	hold(r, trade, agent.BlockUnboundedPrice)

	// Not a testnet: an unpinned adapter is always refused.
	r = customRig(t, rigOptions{})
	r.proposeCustom()
	o := r.opts
	o.Chain.Testnet = false
	a, err := agent.New(o)
	if err != nil {
		t.Fatal(err)
	}
	r.agent = a
	hold(r, trade, agent.BlockAdapterNotPinned)
	if q := r.quote(`{"grantId":"4","amountIn":"10000000","route":"` + hexutil.Encode(supplyRoute) + `"}`); q.WouldPass ||
		!slices.Contains(q.Blockers, agent.BlockAdapterNotPinned) {
		t.Fatalf("mainnet quote %+v", q)
	}
	if r.chain.Calls["eth_sendRawTransaction"] != 0 {
		t.Fatal("sent a transaction")
	}
}

func deref(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}
