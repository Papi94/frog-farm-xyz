package agent_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
)

// proposeCustomWith proposes agenttest.CustomAdapter with the given route vectors and pairs, without enabling it.
func (r *actionRig) proposeCustomWith(vectors [][]byte, pairs [][2]common.Address) {
	r.t.Helper()
	vs := []string{}
	for _, v := range vectors {
		vs = append(vs, hexutil.Encode(v))
	}
	ps := []map[string]string{}
	for _, p := range pairs {
		ps = append(ps, map[string]string{"tokenIn": p[0].Hex(), "tokenOut": p[1].Hex()})
	}
	args, _ := json.Marshal(map[string]any{
		"adapter": agenttest.CustomAdapter.Hex(), "sourceUrl": "https://repo.sourcify.dev/contracts/full_match/296/" + agenttest.CustomAdapter.Hex() + "/",
		"routeEncoding": "custom", "routeVectors": vs, "pairs": ps, "purpose": "Lend idle USDC on Aave and take it back.",
	})
	if e, res := r.call(agent.ToolProposeAdapter, string(args)); e.Error != nil {
		r.t.Fatalf("propose_adapter: %s", res.Text)
	}
}

func customGrantArgs(edit func(m map[string]any)) string {
	m := map[string]any{
		"kind": "permit.grant", "adapter": agenttest.CustomAdapter.Hex(), "tokenIn": agenttest.UUSDC.Hex(),
		"tokenOut": agenttest.AUSDC.Hex(), "maxAmountPerTrade": "10000000", "totalBudget": "30000000", "expiryDays": 3,
		"maxExecutionsPerWindow": 4, "windowSeconds": 21600,
	}
	if edit != nil {
		edit(m)
	}
	b, _ := json.Marshal(m)
	return string(b)
}

// TestProposeCustomAdapterGrant: after the agent proposed the adapter and the owner enabled it, propose_permission
// asks for a grant through it with the proposal's route vector, as an operator-signed permit.grant inbox link whose
// route hash the owner's review finds among the request's vectors.
func TestProposeCustomAdapterGrant(t *testing.T) {
	r := customRig(t, rigOptions{})
	both := [][2]common.Address{{agenttest.UUSDC, agenttest.AUSDC}, {agenttest.AUSDC, agenttest.UUSDC}}
	r.proposeCustomWith([][]byte{supplyRoute, withdrawRoute}, both)
	r.chain.Enabled[agenttest.CustomAdapter] = true

	for _, c := range []struct {
		name, args string
		route      []byte
	}{
		{"supply", customGrantArgs(func(m map[string]any) { m["route"] = hexutil.Encode(supplyRoute) }), supplyRoute},
		{"withdraw", customGrantArgs(func(m map[string]any) {
			m["tokenIn"], m["tokenOut"], m["route"] = agenttest.AUSDC.Hex(), agenttest.UUSDC.Hex(), hexutil.Encode(withdrawRoute)
		}), withdrawRoute},
	} {
		e, res := r.call(agent.ToolProposePermission, c.args)
		if e.Error != nil {
			t.Fatalf("%s: %s", c.name, res.Text)
		}
		var out agent.ProposalResult
		_ = json.Unmarshal(e.Result, &out)
		v := verifyLink(t, out.Link)
		op := crypto.PubkeyToAddress(r.opKey.PublicKey)
		g := v.Parsed.Grant
		if v.Proposal.Kind != byo.KindPermitGrant || v.Proposal.Proposer != op || v.Proposal.Operator != op || g == nil ||
			g.Adapter != agenttest.CustomAdapter || len(g.RouteHashes) != 1 || g.RouteHashes[0] != crypto.Keccak256Hash(c.route) ||
			out.Grant == nil || out.Grant.AdapterName != agent.CustomAdapterName || out.ProposalKind != byo.KindPermitGrant {
			t.Fatalf("%s: %+v %+v", c.name, v.Proposal, out)
		}
		ids, tokens, adapters := byo.StateInputs(v.Parsed)
		if len(ids) != 0 || len(tokens) != 2 || len(adapters) != 1 || adapters[0] != agenttest.CustomAdapter {
			t.Fatalf("%s: state inputs %v %v %v", c.name, ids, tokens, adapters)
		}
	}
	if r.ingest.total() != 0 {
		t.Fatal("propose_permission sent something")
	}
	// permit.change can replace the agent's existing grant with one through the adapter.
	e, res := r.call(agent.ToolProposePermission, customGrantArgs(func(m map[string]any) {
		m["kind"], m["replaceGrantIds"], m["route"] = "permit.change", []string{"2"}, hexutil.Encode(supplyRoute)
	}))
	if e.Error != nil {
		t.Fatalf("permit.change: %s", res.Text)
	}
}

// TestProposeCustomAdapterGrantRefusals: every rule refuses on its own, and mainnets never take an unpinned adapter.
func TestProposeCustomAdapterGrantRefusals(t *testing.T) {
	refuse := func(r *actionRig, args, code, field string) {
		t.Helper()
		if e, res := r.call(agent.ToolProposePermission, args); e.Error == nil || e.Error.Code != code || e.Error.Field != field {
			t.Fatalf("%s: got %s, want %s at %s", args, res.Text, code, field)
		}
	}
	supplyOnly := [][2]common.Address{{agenttest.UUSDC, agenttest.AUSDC}}

	// No saved request in this state directory: an unpinned adapter, as before.
	r := customRig(t, rigOptions{})
	r.chain.Enabled[agenttest.CustomAdapter] = true
	refuse(r, customGrantArgs(nil), agent.CodeAdapterNotPinned, "/adapter")

	// Proposed but not enabled yet.
	r = customRig(t, rigOptions{})
	r.proposeCustomWith([][]byte{supplyRoute}, supplyOnly)
	refuse(r, customGrantArgs(nil), agent.BlockAdapterDisabled, "/adapter")

	r.chain.Enabled[agenttest.CustomAdapter] = true
	// The only vector is used by default; with two vectors a route is needed.
	if e, res := r.call(agent.ToolProposePermission, customGrantArgs(nil)); e.Error != nil {
		t.Fatalf("default route: %s", res.Text)
	}
	// A pair the request does not name, a route it does not list, a route for a pinned adapter.
	refuse(r, customGrantArgs(func(m map[string]any) { m["tokenIn"], m["tokenOut"] = agenttest.AUSDC.Hex(), agenttest.UUSDC.Hex() }),
		agent.CodePairNotProposed, "/tokenOut")
	refuse(r, customGrantArgs(func(m map[string]any) { m["route"] = hexutil.Encode(withdrawRoute) }), agent.CodeRouteNotProposed, "/route")
	refuse(r, `{"kind":"permit.grant","tokenIn":"`+agenttest.TUSDC.Hex()+`","tokenOut":"`+agenttest.TWBTC.Hex()+
		`","maxAmountPerTrade":"1000000","totalBudget":"3000000","expiryDays":3,"maxExecutionsPerWindow":2,"windowSeconds":21600,"route":"0x01"}`,
		agent.CodeInvalidArguments, "/route")
	// The vault's price check off on a token.
	r.chain.PriceCheckOff = map[common.Address]bool{agenttest.AUSDC: true}
	refuse(r, customGrantArgs(nil), agent.CodeOracleUnchecked, "/tokenOut")
	r.chain.PriceCheckOff = nil
	// The code changed after the proposal.
	r.chain.Code[agenttest.CustomAdapter] = []byte{0x60, 0x02}
	refuse(r, customGrantArgs(nil), agent.BlockAdapterChanged, "/adapter")

	// Two vectors and no route argument.
	r = customRig(t, rigOptions{})
	r.proposeCustomWith([][]byte{supplyRoute, withdrawRoute}, supplyOnly)
	r.chain.Enabled[agenttest.CustomAdapter] = true
	refuse(r, customGrantArgs(nil), agent.BlockRouteRequired, "/route")

	// Not a testnet: unchanged, the stable-side and pinning rules apply.
	o := r.opts
	o.Chain.Testnet = false
	a, err := agent.New(o)
	if err != nil {
		t.Fatal(err)
	}
	r.agent = a
	refuse(r, customGrantArgs(func(m map[string]any) { m["route"] = hexutil.Encode(supplyRoute) }), agent.CodeInvalidArguments, "/route")
	e, res := r.call(agent.ToolProposePermission, customGrantArgs(nil))
	if e.Error == nil || !strings.Contains("token-not-pinned adapter-not-pinned no-stable-side", e.Error.Code) {
		t.Fatalf("mainnet: %s", res.Text)
	}
}
