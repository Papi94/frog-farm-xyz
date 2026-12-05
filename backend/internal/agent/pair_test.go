package agent_test

import (
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"math/big"
	"os"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Anvil development accounts 1 and 2, the vector operator and reporter. Public test values only, as in
// backend/internal/byo/vectors_test.go.
var vectorKeys = map[string]string{
	"operator": "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
	"reporter": "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
}

type byoVectors struct {
	ChainID    uint64 `json:"chainId"`
	AppBaseURL string `json:"appBaseUrl"`
	Cases      []struct {
		Name   string `json:"name"`
		Vector struct {
			TypedData struct {
				Message map[string]string `json:"message"`
			} `json:"typedData"`
			Payload     string          `json:"payload"`
			BundleJSON  string          `json:"bundleJSON"`
			Link        string          `json:"link"`
			Bundle      json.RawMessage `json:"bundle"`
			Fingerprint *struct {
				Display string `json:"display"`
			} `json:"fingerprint"`
		} `json:"vector"`
	} `json:"cases"`
}

func loadBYOVectors(t *testing.T) byoVectors {
	t.Helper()
	b, err := os.ReadFile(agenttest.RepoPath("schemas/byo/vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v byoVectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func vectorKey(t *testing.T, role string) *ecdsa.PrivateKey {
	t.Helper()
	k, err := crypto.HexToECDSA(vectorKeys[role])
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func u64of(t *testing.T, s string) uint64 {
	t.Helper()
	n, ok := new(big.Int).SetString(s, 10)
	if !ok || !n.IsUint64() {
		t.Fatalf("not a uint64: %q", s)
	}
	return n.Uint64()
}

// Acceptance: the agent's pairing and proposal builders reproduce schemas/byo/vectors.json byte for byte (payload,
// bundle JSON, link, fingerprint), and every bundle verifies.
func TestBuildersMatchBYOVectors(t *testing.T) {
	v := loadBYOVectors(t)
	op, rep := vectorKey(t, "operator"), vectorKey(t, "reporter")
	seen := 0
	for _, c := range v.Cases {
		m := c.Vector.TypedData.Message
		switch c.Name {
		case "pairing-no-initial-proposal", "pairing-with-initial-grant":
			seen++
			var payload []byte
			if c.Vector.Payload != "" {
				parsed, err := byo.ValidatePayload(byo.KindPermitGrant, []byte(c.Vector.Payload))
				if err != nil {
					t.Fatal(err)
				}
				payload, err = agent.ProposalPayload(byo.KindPermitGrant, nil, parsed.Grant, parsed.Reason)
				if err != nil || string(payload) != c.Vector.Payload {
					t.Fatalf("%s: payload\n got %s\nwant %s (%v)", c.Name, payload, c.Vector.Payload, err)
				}
			}
			p := byo.Pairing{
				Vault: common.HexToAddress(m["vault"]), Operator: common.HexToAddress(m["operator"]), Reporter: common.HexToAddress(m["reporter"]),
				IssuedAt: u64of(t, m["issuedAt"]), ExpiresAt: u64of(t, m["expiresAt"]),
			}
			link, b, err := agent.BuildPairing(v.ChainID, v.AppBaseURL, p, op, rep, payload)
			if err != nil {
				t.Fatal(err)
			}
			if string(b) != c.Vector.BundleJSON || link != c.Vector.Link {
				t.Fatalf("%s: bundle\n got %s\nwant %s", c.Name, b, c.Vector.BundleJSON)
			}
			if !strings.HasPrefix(link, "https://frogfarm.xyz/agents/pair/#") {
				t.Fatalf("%s: link path %s", c.Name, link[:40])
			}
			vp, err := byo.VerifyPairingBundle(b, v.ChainID)
			if err != nil {
				t.Fatal(err)
			}
			if c.Vector.Fingerprint == nil || vp.Fingerprint.String() != c.Vector.Fingerprint.Display {
				t.Fatalf("%s: fingerprint %s", c.Name, vp.Fingerprint)
			}
		case "proposal-permit-grant", "proposal-permit-change-by-reporter", "proposal-permit-revoke-reason":
			seen++
			kind := m["kind"]
			parsed, err := byo.ValidatePayload(kind, []byte(c.Vector.Payload))
			if err != nil {
				t.Fatal(err)
			}
			ids := parsed.ReplaceGrantIDs
			if kind == byo.KindPermitRevoke {
				ids = parsed.GrantIDs
			}
			payload, err := agent.ProposalPayload(kind, ids, parsed.Grant, parsed.Reason)
			if err != nil || string(payload) != c.Vector.Payload {
				t.Fatalf("%s: payload\n got %s\nwant %s (%v)", c.Name, payload, c.Vector.Payload, err)
			}
			var req struct {
				Authorization *report.AuthorizationRequest `json:"authorization"`
			}
			_ = json.Unmarshal(c.Vector.Bundle, &req)
			key := op
			if common.HexToAddress(m["proposer"]) != crypto.PubkeyToAddress(op.PublicKey) {
				key = rep
			}
			p := byo.Proposal{
				Vault: common.HexToAddress(m["vault"]), Operator: common.HexToAddress(m["operator"]), Proposer: common.HexToAddress(m["proposer"]),
				Nonce: u64of(t, m["nonce"]), IssuedAt: u64of(t, m["issuedAt"]), ExpiresAt: u64of(t, m["expiresAt"]), Kind: kind,
				BasedOnBlock: u64of(t, m["basedOnBlock"]), StateHash: common.HexToHash(m["stateHash"]),
			}
			link, b, err := agent.BuildProposal(v.ChainID, v.AppBaseURL, p, payload, key, req.Authorization)
			if err != nil {
				t.Fatal(err)
			}
			if string(b) != c.Vector.BundleJSON || link != c.Vector.Link || !strings.HasPrefix(link, "https://frogfarm.xyz/inbox/#") {
				t.Fatalf("%s: request\n got %s\nwant %s", c.Name, b, c.Vector.BundleJSON)
			}
			if _, err := byo.VerifyProposalRequest(b, v.ChainID); err != nil {
				t.Fatal(err)
			}
		}
	}
	if seen != 5 {
		t.Fatalf("matched %d vector cases, want 5", seen)
	}
}

// decodeLink returns the bundle bytes of a link with the given path.
func decodeLink(t *testing.T, link, path string) []byte {
	t.Helper()
	prefix := "https://ui-game-preview.frogfarm.pages.dev" + path + "#"
	if !strings.HasPrefix(link, prefix) {
		t.Fatalf("link %q does not start with %s", link[:min(len(link), 60)], prefix)
	}
	b, err := byo.DecodeFragment(strings.TrimPrefix(link, prefix))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func (r *actionRig) propose(args string) agent.ProposalResult {
	r.t.Helper()
	e, res := r.call(agent.ToolProposePermission, args)
	if e.Error != nil {
		r.t.Fatalf("propose_permission: %s", res.Text)
	}
	var p agent.ProposalResult
	if err := json.Unmarshal(e.Result, &p); err != nil {
		r.t.Fatal(err)
	}
	return p
}

const pairArgs = `{"kind":"pair_and_grant","tokenIn":"0x600d000000000000000000000000000000000001","tokenOut":"0x9a65000000000000000000000000000000000002",` +
	`"maxAmountPerTrade":"10000000","totalBudget":"30000000","expiryDays":3,"maxExecutionsPerWindow":2,"windowSeconds":21600}`

func TestProposePairAndGrant(t *testing.T) {
	r := newRig(t, rigOptions{})
	p := r.propose(pairArgs)
	b := decodeLink(t, p.Link, byo.PairPath)
	vp, err := byo.VerifyPairingBundle(b, 296)
	if err != nil {
		t.Fatal(err)
	}
	if err := vp.CheckTime(agenttest.BlockTime); err != nil {
		t.Fatal(err)
	}
	op, rep := crypto.PubkeyToAddress(r.opKey.PublicKey), crypto.PubkeyToAddress(r.repKey.PublicKey)
	if vp.Pairing.Operator != op || vp.Pairing.Reporter != rep || vp.Pairing.Vault != agenttest.Vault {
		t.Fatalf("%+v", vp.Pairing)
	}
	g := vp.Initial.Grant
	route := vault.RouteHash(append(agenttest.TUSDC.Bytes(), agenttest.TWBTC.Bytes()...))
	if g.Adapter != agenttest.Adapter || g.MaxAmountPerTrade.Int64() != 10_000_000 || g.TotalBudget.Int64() != 30_000_000 ||
		g.Expiry != agenttest.BlockTime+3*86400 || g.MaxExecutionsPerWindow != 2 || g.WindowSeconds != 21600 ||
		len(g.RouteHashes) != 1 || g.RouteHashes[0] != route {
		t.Fatalf("grant %+v", g)
	}
	want := byo.FingerprintOf(296, agenttest.Vault, op, rep)
	if p.Fingerprint == nil || p.Fingerprint.Display != want.String() || p.Fingerprint.Words != want.Words || p.Delivery != agent.DeliveryDeepLinkOnly {
		t.Fatalf("fingerprint %+v", p.Fingerprint)
	}
	// Nothing went to the network but chain reads.
	if r.ingest.total() != 0 || r.rpc.count("eth_sendRawTransaction") != 0 {
		t.Fatal("a proposal wrote to the network")
	}
}

func TestProposePairRefusals(t *testing.T) {
	r := newRig(t, rigOptions{})
	cases := map[string]struct{ args, code, field string }{
		"unpinned token": {strings.Replace(pairArgs, "0x9a65000000000000000000000000000000000002", agenttest.Owner.Hex(), 1), agent.CodeTokenNotPinned, "/tokenOut"},
		"two assets": {strings.Replace(pairArgs, "0x600d000000000000000000000000000000000001", "0x9a65000000000000000000000000000000000002", 1),
			agent.CodeInvalidArguments, "/tokenOut"},
		"unpinned adapter": {strings.Replace(pairArgs, `"kind"`, `"adapter":"`+agenttest.Owner.Hex()+`","kind"`, 1), agent.CodeAdapterNotPinned, "/adapter"},
		"cap above budget": {strings.Replace(pairArgs, `"totalBudget":"30000000"`, `"totalBudget":"5000000"`, 1), agent.CodeInvalidArguments, "/maxAmountPerTrade"},
		"missing expiry":   {strings.Replace(pairArgs, `"expiryDays":3,`, ``, 1), agent.CodeInvalidArguments, "/expiryDays"},
		"pair with ids":    {strings.Replace(pairArgs, `"kind"`, `"grantIds":["2"],"kind"`, 1), agent.CodeInvalidArguments, "/grantIds"},
		"free text reason": {strings.Replace(pairArgs, `"kind"`, `"reason":"buy the dip","kind"`, 1), agent.CodeInvalidArguments, "/reason"},
		"unknown code":     {strings.Replace(pairArgs, `"kind"`, `"reason":{"code":"moon","fields":[]},"kind"`, 1), agent.CodeInvalidArguments, "/reason/code"},
	}
	for name, c := range cases {
		e, res := r.call(agent.ToolProposePermission, c.args)
		if e.Error == nil || e.Error.Code != c.code || e.Error.Field != c.field {
			t.Errorf("%s: %s", name, res.Text)
		}
	}
	// A pairing needs both of the agent's keys.
	r2 := newRig(t, rigOptions{reporter: true})
	if e, res := r2.call(agent.ToolProposePermission, pairArgs); e.Error == nil || e.Error.Code != agent.CodeSignerNotConfigured {
		t.Errorf("reporter only: %s", res.Text)
	}
}

func TestProposeChangeAndRevoke(t *testing.T) {
	r := newRig(t, rigOptions{})
	op := crypto.PubkeyToAddress(r.opKey.PublicKey)
	change := strings.Replace(strings.Replace(pairArgs, `"pair_and_grant"`, `"permit.change"`, 1), `"kind"`, `"replaceGrantIds":["2"],"kind"`, 1)
	change = strings.Replace(change, `"maxAmountPerTrade":"10000000","totalBudget":"30000000"`, `"maxAmountPerTrade":"8000000","totalBudget":"20000000"`, 1)
	p := r.propose(change)
	vr, err := byo.VerifyProposalRequest(decodeLink(t, p.Link, byo.InboxPath), 296)
	if err != nil {
		t.Fatal(err)
	}
	if vr.Proposal.Operator != op || vr.Proposal.Proposer != op || vr.Proposal.Kind != byo.KindPermitChange ||
		vr.Proposal.BasedOnBlock != agenttest.BlockNumber || vr.Proposal.Nonce != agenttest.BlockTime || len(vr.Parsed.ReplaceGrantIDs) != 1 ||
		vr.Parsed.Grant.MaxAmountPerTrade.Int64() != 8_000_000 {
		t.Fatalf("%+v", vr.Proposal)
	}
	if err := vr.CheckTime(agenttest.BlockTime); err != nil {
		t.Fatal(err)
	}
	// stateHash commits to grant 2, both tokens, and the adapter as the vault reports them.
	vc := vault.NewClient(r.chain, agenttest.Vault)
	ctx := context.Background()
	g, _ := vc.GetGrant(ctx, big.NewInt(2))
	var tokens []byo.TokenState
	for _, tok := range []common.Address{agenttest.TUSDC, agenttest.TWBTC} {
		cfg, _ := vc.GetToken(ctx, tok)
		tokens = append(tokens, byo.TokenState{Token: tok, Allowed: cfg.Allowed, OracleCheckDisabled: cfg.OracleCheckDisabled, Feed: cfg.Feed,
			MaxSpreadBps: cfg.MaxSpreadBps, MaxStaleness: cfg.MaxStaleness})
	}
	want := byo.StateHash([]byo.GrantState{{GrantID: big.NewInt(2), Operator: g.Operator, Adapter: g.Adapter, TokenIn: g.TokenIn, TokenOut: g.TokenOut,
		MaxAmountPerTrade: g.MaxAmountPerTrade, TotalBudget: g.TotalBudget, Spent: g.Spent, Expiry: g.Expiry, Revoked: g.Revoked,
		MaxExecutionsPerWindow: g.MaxExecutionsPerWindow, WindowSeconds: g.WindowSeconds, WindowStart: g.WindowStart,
		ExecutionsInWindow: g.ExecutionsInWindow}}, tokens, []byo.AdapterState{{Adapter: agenttest.Adapter, Enabled: true}})
	if vr.Proposal.StateHash != want || str(p.StateHash) != strings.ToLower(want.Hex()) {
		t.Fatalf("stateHash %s, want %s", vr.Proposal.StateHash.Hex(), want.Hex())
	}

	// permit.revoke with a catalog reason; the nonce increases.
	p = r.propose(`{"kind":"permit.revoke","grantIds":["2"],"reason":{"code":"byo-goal-reached","fields":[{"key":"asset","kind":"symbol","value":"tWBTC"}]}}`)
	vr, err = byo.VerifyProposalRequest(decodeLink(t, p.Link, byo.InboxPath), 296)
	if err != nil {
		t.Fatal(err)
	}
	if vr.Proposal.Kind != byo.KindPermitRevoke || vr.Proposal.Nonce != agenttest.BlockTime+1 || str(p.ReasonCode) != "byo-goal-reached" ||
		!strings.Contains(string(vr.Payload), `"reason":{"code":"byo-goal-reached"`) {
		t.Fatalf("%+v %s", vr.Proposal, vr.Payload)
	}

	// Another operator's grant, and the house grant, are refused.
	if e, res := r.call(agent.ToolProposePermission, `{"kind":"permit.revoke","grantIds":["1"]}`); e.Error == nil || e.Error.Code != agent.CodeHouseOperator {
		t.Fatalf("house grant: %s", res.Text)
	}
	r.chain.Grants[3] = func() vault.Grant { g := r.chain.Grants[2]; g.Operator = agenttest.BYOOperator; return g }()
	if e, res := r.call(agent.ToolProposePermission, `{"kind":"permit.revoke","grantIds":["3"]}`); e.Error == nil || e.Error.Code != agent.CodeNotOwnGrant {
		t.Fatalf("other operator: %s", res.Text)
	}
}

// A reporter-only agent proposes with the operator's saved ReporterAuthorization, as in the
// proposal-permit-change-by-reporter vector.
func TestProposeByAuthorizedReporter(t *testing.T) {
	r := newRig(t, rigOptions{})
	if e, res := r.call(agent.ToolAuthorizeReporter, `{"grantId":"2"}`); e.Error != nil {
		t.Fatalf("%s", res.Text)
	}
	// The same state directory, now with the reporter key only.
	ix, _ := agenttest.NewIndexer()
	defer ix.Close()
	c, _ := agent.Pinned().Select(296, true)
	c = agenttest.Chain296(c)
	c.Stable = agenttest.TUSDC
	_, client := newRPCServer(t, r.chain)
	a, err := agent.New(agent.Options{Chain: c, Vault: agenttest.Vault, Practice: true, RPC: client, Indexer: agent.NewIndexer(ix.URL, ix.Client()),
		Keys: agent.NewKeys(nil, r.repKey), Now: agenttest.Now, Actions: agent.ActionOptions{StateDir: r.stateDir}})
	if err != nil {
		t.Fatal(err)
	}
	res := call(t, a, agent.ToolProposePermission, `{"kind":"permit.revoke","grantIds":["2"]}`)
	var e envelope
	_ = json.Unmarshal(res.Text, &e)
	if e.Error != nil {
		t.Fatalf("%s", res.Text)
	}
	var p agent.ProposalResult
	_ = json.Unmarshal(e.Result, &p)
	vr, err := byo.VerifyProposalRequest(decodeLink(t, p.Link, byo.InboxPath), 296)
	if err != nil {
		t.Fatal(err)
	}
	if vr.Proposal.Proposer != crypto.PubkeyToAddress(r.repKey.PublicKey) || vr.Authorization == nil ||
		vr.Proposal.Operator != crypto.PubkeyToAddress(r.opKey.PublicKey) {
		t.Fatalf("%+v", vr.Proposal)
	}
}

// With the asset's price check off, the agent proposes a grant only through a guarded adapter whose profile allows
// the check off: a plain adapter is refused with oracle-unchecked, and a guarded adapter in its production profile
// (oracleRequired) with oracle-check-required, because it would refuse every swap.
func TestProposeWithPriceCheckOff(t *testing.T) {
	off := func(required bool) func(c *agenttest.Chain) {
		return func(c *agenttest.Chain) {
			c.PriceCheckOff = map[common.Address]bool{agenttest.TWBTC: true}
			c.OracleRequired = required
		}
	}
	for name, c := range map[string]struct {
		o    rigOptions
		code string
	}{
		"plain adapter":            {rigOptions{mutate: off(false)}, agent.CodeOracleUnchecked},
		"guarded, required":        {rigOptions{mutate: off(true), guarded: true}, "oracle-check-required"},
		"guarded, oracle-optional": {rigOptions{mutate: off(false), guarded: true}, ""},
	} {
		r := newRig(t, c.o)
		e, res := r.call(agent.ToolProposePermission, pairArgs)
		switch {
		case c.code == "" && e.Error != nil:
			t.Errorf("%s: %s", name, res.Text)
		case c.code != "" && (e.Error == nil || e.Error.Code != c.code):
			t.Errorf("%s: %s", name, res.Text)
		}
	}
}
