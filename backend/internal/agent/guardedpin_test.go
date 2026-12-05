package agent_test

import (
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Base Sepolia's pinned contracts, as deploy/chains.json and deploy/records/84532 list them.
var (
	bsPlain   = common.HexToAddress("0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1")
	bsGuarded = common.HexToAddress("0x21f1e528B6e33041dc5C29975D981cDc58aCD470")
	bsUSDC    = common.HexToAddress("0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4")
	bsWBTC    = common.HexToAddress("0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5")
	// The route hashes of tUSDC | 500 | tWBTC and tWBTC | 500 | tUSDC, from deploy/OWNER-CALLS-guarded-adapter-84532.md,
	// which the fork test contracts/test/fork/BaseSepoliaGuardedDemo.fork.t.sol grants on the guarded adapter.
	bsBuyRouteHash  = common.HexToHash("0xa1ae01e88b2a4d815d9d011d107f789d23cfd133cd7c9904316862e0f77e671b")
	bsSellRouteHash = common.HexToHash("0x0dfda8601b165bddc3a172522affeac6807798db06fe23ea933c88c60b7bccf4")
)

// basePair is a pair_and_grant on Base Sepolia's pinned tokens; adapter "" leaves the argument out.
func basePair(tokenIn, tokenOut common.Address, adapter string) string {
	args := `{"kind":"pair_and_grant","tokenIn":"` + tokenIn.Hex() + `","tokenOut":"` + tokenOut.Hex() + `",` +
		`"maxAmountPerTrade":"10000000","totalBudget":"30000000","expiryDays":3,"maxExecutionsPerWindow":2,"windowSeconds":21600}`
	if adapter != "" {
		args = strings.Replace(args, `"kind"`, `"adapter":"`+adapter+`","kind"`, 1)
	}
	return args
}

// baseVault sets up the fixture vault as a Base Sepolia vault: both pinned tokens allowed with their pinned feeds and
// the price check on (or off for both), and the given adapters enabled.
func baseVault(checkOff bool, enabled ...common.Address) func(c *agenttest.Chain) {
	return func(c *agenttest.Chain) {
		c.TokenConfigs = map[common.Address]vault.TokenConfig{
			bsUSDC: {Allowed: true, OracleCheckDisabled: checkOff, Feed: common.HexToAddress("0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165"), MaxSpreadBps: 100, MaxStaleness: 90000},
			bsWBTC: {Allowed: true, OracleCheckDisabled: checkOff, Feed: common.HexToAddress("0x0FB99723Aee6f420beAD13e6bBB79b7E6F034298"), MaxSpreadBps: 100, MaxStaleness: 90000},
		}
		c.Guards = []common.Address{bsGuarded}
		c.Enabled = map[common.Address]bool{}
		for _, a := range enabled {
			c.Enabled[a] = true
		}
	}
}

// pairedGrant verifies a pairing link as the browser does and returns its embedded grant.
func pairedGrant(t *testing.T, p agent.ProposalResult, chainID uint64) *byo.GrantParams {
	t.Helper()
	vp, err := byo.VerifyPairingBundle(decodeLink(t, p.Link, byo.PairPath), chainID)
	if err != nil {
		t.Fatal(err)
	}
	return vp.Initial.Grant
}

// On Base Sepolia the agent proposes a grant through the pinned GuardedUniswapV3Adapter, with the same route hash the
// owner's prepared calls grant on it, and still refuses an adapter the manifest does not pin.
func TestProposeGuardedAdapterOnBaseSepolia(t *testing.T) {
	for name, c := range map[string]struct {
		tokenIn, tokenOut common.Address
		route             common.Hash
	}{
		"buy":  {bsUSDC, bsWBTC, bsBuyRouteHash},
		"sell": {bsWBTC, bsUSDC, bsSellRouteHash},
	} {
		r := newRig(t, rigOptions{base: true, mutate: baseVault(false, bsGuarded)})
		p := r.propose(basePair(c.tokenIn, c.tokenOut, bsGuarded.Hex()))
		g := pairedGrant(t, p, 84532)
		if g.Adapter != bsGuarded || g.TokenIn != c.tokenIn || g.TokenOut != c.tokenOut || len(g.RouteHashes) != 1 || g.RouteHashes[0] != c.route {
			t.Fatalf("%s: grant %+v", name, g)
		}
		if p.Grant == nil || p.Grant.AdapterName != "GuardedUniswapV3Adapter" || p.Grant.Adapter != strings.ToLower(bsGuarded.Hex()) ||
			p.Grant.RouteHashes[0] != strings.ToLower(c.route.Hex()) {
			t.Fatalf("%s: result %+v", name, p.Grant)
		}
	}

	// The guarded adapter keeps working with the vault's Chainlink check off, its oracle-optional profile's purpose.
	r := newRig(t, rigOptions{base: true, mutate: baseVault(true, bsGuarded)})
	if g := pairedGrant(t, r.propose(basePair(bsUSDC, bsWBTC, bsGuarded.Hex())), 84532); g.Adapter != bsGuarded {
		t.Fatalf("check off: %+v", g)
	}
	// Through the plain adapter the same vault is refused: nothing on-chain would bound the price.
	if e, res := r.call(agent.ToolProposePermission, basePair(bsUSDC, bsWBTC, bsPlain.Hex())); e.Error == nil || e.Error.Code != agent.CodeOracleUnchecked {
		t.Fatalf("plain, check off: %s", res.Text)
	}

	// An adapter the manifest does not pin, with no propose_adapter request of this agent behind it, is refused.
	unknown := common.HexToAddress("0x00000000000000000000000000000000000ada99")
	r = newRig(t, rigOptions{base: true, mutate: baseVault(false, bsGuarded, unknown)})
	if e, res := r.call(agent.ToolProposePermission, basePair(bsUSDC, bsWBTC, unknown.Hex())); e.Error == nil ||
		e.Error.Code != agent.CodeAdapterNotPinned || e.Error.Field != "/adapter" {
		t.Fatalf("unknown adapter: %s", res.Text)
	}
}

// With no adapter argument, a Base Sepolia proposal uses the guarded adapter when the vault has it enabled at the
// proposal's block, and the plain one otherwise.
func TestProposeDefaultAdapterOnBaseSepolia(t *testing.T) {
	for name, c := range map[string]struct {
		enabled  []common.Address
		checkOff bool
		want     common.Address
	}{
		"guarded enabled":            {[]common.Address{bsPlain, bsGuarded}, false, bsGuarded},
		"only guarded enabled":       {[]common.Address{bsGuarded}, false, bsGuarded},
		"guarded enabled, check off": {[]common.Address{bsGuarded}, true, bsGuarded},
		"only plain enabled":         {[]common.Address{bsPlain}, false, bsPlain},
		"none enabled":               {nil, false, bsPlain},
	} {
		r := newRig(t, rigOptions{base: true, mutate: baseVault(c.checkOff, c.enabled...)})
		p := r.propose(basePair(bsUSDC, bsWBTC, ""))
		if g := pairedGrant(t, p, 84532); g.Adapter != c.want || g.RouteHashes[0] != bsBuyRouteHash {
			t.Errorf("%s: grant %+v", name, g)
		}
	}
	// Hedera testnet pins one adapter and keeps using it without an enabled read.
	r := newRig(t, rigOptions{})
	before := r.chain.Calls["isAdapterEnabled"]
	if g := pairedGrant(t, r.propose(pairArgs), 296); g.Adapter != agenttest.Adapter {
		t.Fatalf("296: %+v", g)
	}
	if n := r.chain.Calls["isAdapterEnabled"] - before; n != 1 {
		t.Fatalf("296 read isAdapterEnabled %d times, want only the state read", n)
	}
}

// A guarded adapter in its production profile refuses every swap while a token's Chainlink check is off, so the agent
// refuses to propose a grant through it, named or picked by default. A failed enabled read refuses rather than guess.
func TestProposeGuardedAdapterRefusals(t *testing.T) {
	required := func(c *agenttest.Chain) {
		baseVault(true, bsGuarded)(c)
		c.OracleRequired = true
	}
	for name, args := range map[string]string{
		"named":   basePair(bsUSDC, bsWBTC, bsGuarded.Hex()),
		"default": basePair(bsUSDC, bsWBTC, ""),
	} {
		r := newRig(t, rigOptions{base: true, mutate: required})
		if e, res := r.call(agent.ToolProposePermission, args); e.Error == nil || e.Error.Code != "oracle-check-required" || e.Error.Field != "/adapter" {
			t.Errorf("oracleRequired, check off, %s: %s", name, res.Text)
		}
	}

	r := newRig(t, rigOptions{base: true, mutate: func(c *agenttest.Chain) {
		baseVault(false, bsPlain, bsGuarded)(c)
		c.EnabledFails = map[common.Address]bool{bsGuarded: true}
	}})
	if e, res := r.call(agent.ToolProposePermission, basePair(bsUSDC, bsWBTC, "")); e.Error == nil || e.Error.Code != agent.CodeRPCUnavailable {
		t.Fatalf("enabled read failed: %s", res.Text)
	}
}

// A permit.change that names no adapter keeps the replaced grant's adapter while it is pinned and enabled, and only
// otherwise falls back to the new-grant default.
func TestProposeChangeKeepsAdapter(t *testing.T) {
	for name, c := range map[string]struct {
		replaced common.Address
		enabled  []common.Address
		want     common.Address
	}{
		"plain grant, both enabled":   {bsPlain, []common.Address{bsPlain, bsGuarded}, bsPlain},
		"guarded grant, both enabled": {bsGuarded, []common.Address{bsPlain, bsGuarded}, bsGuarded},
		"guarded grant, guarded off":  {bsGuarded, []common.Address{bsPlain}, bsPlain},
		"plain grant, plain off":      {bsPlain, []common.Address{bsGuarded}, bsGuarded},
		"unpinned grant, guarded on":  {common.HexToAddress("0x00000000000000000000000000000000000ada99"), []common.Address{bsGuarded}, bsGuarded},
	} {
		r := newRig(t, rigOptions{base: true, mutate: func(ch *agenttest.Chain) {
			baseVault(false, c.enabled...)(ch)
			g := ch.Grants[2]
			g.Adapter, g.TokenIn, g.TokenOut = c.replaced, bsUSDC, bsWBTC
			ch.Grants[2] = g
		}})
		args := `{"kind":"permit.change","replaceGrantIds":["2"],"tokenIn":"` + bsUSDC.Hex() + `","tokenOut":"` + bsWBTC.Hex() + `",` +
			`"maxAmountPerTrade":"8000000","totalBudget":"20000000","expiryDays":3,"maxExecutionsPerWindow":2,"windowSeconds":21600}`
		p := r.propose(args)
		if _, err := byo.VerifyProposalRequest(decodeLink(t, p.Link, byo.InboxPath), 84532); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if p.Grant == nil || p.Grant.Adapter != strings.ToLower(c.want.Hex()) || p.Grant.RouteHashes[0] != strings.ToLower(bsBuyRouteHash.Hex()) {
			t.Errorf("%s: grant %+v", name, p.Grant)
		}
	}
}
