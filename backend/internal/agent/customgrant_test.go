package agent_test

import (
	"crypto/ecdsa"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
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
	// The mainnet path is the pinned one: the unpinned tokenIn is the first refusal.
	refuse(r, customGrantArgs(nil), agent.CodeTokenNotPinned, "/tokenIn")
}

// TestProposeCustomAdapterGrantOraclePolicy: a token without a feed, without a staleness bound, with a spread over
// 100 bps, or not allowed at all is refused, as the owner's review would.
func TestProposeCustomAdapterGrantOraclePolicy(t *testing.T) {
	r := customRig(t, rigOptions{})
	r.proposeCustomWith([][]byte{supplyRoute}, [][2]common.Address{{agenttest.UUSDC, agenttest.AUSDC}})
	r.chain.Enabled[agenttest.CustomAdapter] = true
	good := vault.TokenConfig{Allowed: true, Feed: agenttest.FeedUSDC, MaxSpreadBps: 100, MaxStaleness: 90000}
	for name, c := range map[string]struct {
		cfg  vault.TokenConfig
		code string
	}{
		"no feed":         {func() vault.TokenConfig { x := good; x.Feed = common.Address{}; return x }(), agent.CodeOraclePolicy},
		"no staleness":    {func() vault.TokenConfig { x := good; x.MaxStaleness = 0; return x }(), agent.CodeOraclePolicy},
		"wide spread":     {func() vault.TokenConfig { x := good; x.MaxSpreadBps = 101; return x }(), agent.CodeOraclePolicy},
		"not allowed":     {vault.TokenConfig{}, agent.BlockTokenNotAllowed},
		"price check off": {func() vault.TokenConfig { x := good; x.OracleCheckDisabled = true; return x }(), agent.CodeOracleUnchecked},
	} {
		r.chain.TokenConfigs = map[common.Address]vault.TokenConfig{agenttest.AUSDC: c.cfg}
		if e, res := r.call(agent.ToolProposePermission, customGrantArgs(nil)); e.Error == nil || e.Error.Code != c.code || e.Error.Field != "/tokenOut" {
			t.Errorf("%s: got %s, want %s at /tokenOut", name, res.Text, c.code)
		}
	}
	// A spread of exactly 100 bps passes.
	r.chain.TokenConfigs = map[common.Address]vault.TokenConfig{agenttest.AUSDC: good}
	if e, res := r.call(agent.ToolProposePermission, customGrantArgs(nil)); e.Error != nil {
		t.Fatalf("100 bps: %s", res.Text)
	}
}

// plantRecord writes a signed adapter.enable request as the state directory's saved record for CustomAdapter on the
// rig's chain and vault, whatever the request actually names.
func (r *actionRig) plantRecord(chainID uint64, v common.Address, key *ecdsa.PrivateKey, tamper bool) {
	r.t.Helper()
	payload, err := byo.MarshalAdapterEnable(byo.AdapterEnable{
		ChainID: chainID, Vault: v, Adapter: agenttest.CustomAdapter, Codehash: crypto.Keccak256Hash(customCode),
		SourceURL: "https://repo.sourcify.dev/contracts/full_match/296/x/", RouteEncoding: byo.RouteEncodingCustom,
		RouteVectors: [][]byte{supplyRoute}, Pairs: []byo.AdapterPair{{TokenIn: agenttest.UUSDC, TokenOut: agenttest.AUSDC}},
		Purpose: "Planted.",
	})
	if err != nil {
		r.t.Fatal(err)
	}
	signer := crypto.PubkeyToAddress(key.PublicKey)
	req, err := byo.SignProposal(chainID, byo.Proposal{Vault: v, Operator: signer, Proposer: signer, Nonce: 1, IssuedAt: 1,
		ExpiresAt: 3600, Kind: byo.KindAdapterEnable}, payload, key, nil)
	if err != nil {
		r.t.Fatal(err)
	}
	if tamper {
		req.PayloadBase64 = base64.StdEncoding.EncodeToString([]byte(strings.Replace(string(payload), "Planted.", "Changed.", 1)))
	}
	b, err := json.Marshal(req)
	if err != nil {
		r.t.Fatal(err)
	}
	dir := filepath.Join(r.stateDir, "adapters")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		r.t.Fatal(err)
	}
	name := fmt.Sprintf("296-%s-%s.json", strings.ToLower(agenttest.Vault.Hex()), strings.ToLower(agenttest.CustomAdapter.Hex()))
	if err := os.WriteFile(filepath.Join(dir, name), b, 0o600); err != nil {
		r.t.Fatal(err)
	}
}

// TestProposeCustomAdapterGrantRecordBinding: the saved record counts only when it is this agent's own signed request
// for this chain, vault and adapter. A record planted in the state directory and signed by another key, made for
// another vault or chain, or altered after signing is ignored: the adapter is simply unpinned. The same record signed
// by this agent's operator key is accepted, so the planting itself is not what fails.
func TestProposeCustomAdapterGrantRecordBinding(t *testing.T) {
	stranger, _ := crypto.GenerateKey()
	for _, c := range []struct {
		name    string
		chainID uint64
		vault   common.Address
		own     bool
		tamper  bool
		ok      bool
	}{
		{"another key", 296, agenttest.Vault, false, false, false},
		{"another vault", 296, common.HexToAddress("0x0000000000000000000000000000000000000b0b"), true, false, false},
		{"another chain", 84532, agenttest.Vault, true, false, false},
		{"altered after signing", 296, agenttest.Vault, true, true, false},
		{"this agent's own", 296, agenttest.Vault, true, false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := customRig(t, rigOptions{})
			r.chain.Enabled[agenttest.CustomAdapter] = true
			key := stranger
			if c.own {
				key = r.opKey
			}
			r.plantRecord(c.chainID, c.vault, key, c.tamper)
			e, res := r.call(agent.ToolProposePermission, customGrantArgs(nil))
			switch {
			case c.ok && e.Error != nil:
				t.Fatalf("own record refused: %s", res.Text)
			case !c.ok && (e.Error == nil || e.Error.Code != agent.CodeAdapterNotPinned || e.Error.Field != "/adapter"):
				t.Fatalf("foreign record used: %s", res.Text)
			}
			// The trade path reads the same record: a foreign one never makes the adapter usable there either.
			r.chain.AllowedRoutes = map[int64][]common.Hash{4: {vault.RouteHash(supplyRoute)}}
			tr := r.trade(`{"grantId":"4","amountIn":"10000000"}`)
			if !c.ok && (tr.HoldReason == nil || *tr.HoldReason != agent.BlockAdapterUnverified) {
				t.Fatalf("trade with a foreign record: %+v", tr)
			}
		})
	}
}

// TestProposeCustomAdapterGrantV3RouteBinding: with uniswap-v3-path vectors, an explicit route must run from the
// grant's tokenIn to its tokenOut, even when it is one of the request's vectors.
func TestProposeCustomAdapterGrantV3RouteBinding(t *testing.T) {
	r := customRig(t, rigOptions{})
	forward := append(append(append([]byte{}, agenttest.UUSDC.Bytes()...), 0x00, 0x01, 0xf4), agenttest.AUSDC.Bytes()...)
	args, _ := json.Marshal(map[string]any{
		"adapter": agenttest.CustomAdapter.Hex(), "sourceUrl": "https://repo.sourcify.dev/contracts/full_match/296/x/",
		"routeEncoding": "uniswap-v3-path", "routeVectors": []string{hexutil.Encode(forward)},
		"pairs": []map[string]string{{"tokenIn": agenttest.UUSDC.Hex(), "tokenOut": agenttest.AUSDC.Hex()},
			{"tokenIn": agenttest.AUSDC.Hex(), "tokenOut": agenttest.UUSDC.Hex()}},
		"purpose": "Swap through my pool.",
	})
	if e, res := r.call(agent.ToolProposeAdapter, string(args)); e.Error != nil {
		t.Fatalf("propose_adapter: %s", res.Text)
	}
	r.chain.Enabled[agenttest.CustomAdapter] = true
	reverse := func(m map[string]any) { m["tokenIn"], m["tokenOut"] = agenttest.AUSDC.Hex(), agenttest.UUSDC.Hex() }
	for _, c := range []struct {
		name, args, code, field string
	}{
		{"forward vector for the reverse pair", customGrantArgs(func(m map[string]any) { reverse(m); m["route"] = hexutil.Encode(forward) }),
			agent.CodeRouteNotProposed, "/route"},
		{"no vector fits the reverse pair", customGrantArgs(reverse), agent.BlockRouteRequired, "/route"},
	} {
		if e, res := r.call(agent.ToolProposePermission, c.args); e.Error == nil || e.Error.Code != c.code || e.Error.Field != c.field {
			t.Errorf("%s: got %s, want %s at %s", c.name, res.Text, c.code, c.field)
		}
	}
	for _, a := range []string{customGrantArgs(nil), customGrantArgs(func(m map[string]any) { m["route"] = hexutil.Encode(forward) })} {
		if e, res := r.call(agent.ToolProposePermission, a); e.Error != nil {
			t.Fatalf("forward pair: %s", res.Text)
		}
	}
}
