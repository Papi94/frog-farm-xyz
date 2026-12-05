package agent_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
)

var (
	builtAdapter = common.HexToAddress("0xada0000000000000000000000000000000000001")
	builtCode    = []byte{0x60, 0x00, 0x60, 0x00, 0xfd}
)

func adapterRig(t *testing.T, o rigOptions) *actionRig {
	t.Helper()
	mutate := o.mutate
	o.mutate = func(c *agenttest.Chain) {
		c.Code = map[common.Address][]byte{builtAdapter: builtCode, agenttest.Adapter: {0x01}}
		if mutate != nil {
			mutate(c)
		}
	}
	return newRig(t, o)
}

func adapterArgs(edit func(m map[string]any)) string {
	m := map[string]any{
		"adapter": builtAdapter.Hex(), "sourceUrl": "https://repo.sourcify.dev/contracts/full_match/296/" + builtAdapter.Hex() + "/",
		"routeEncoding": "uniswap-v3-path",
		"routeVectors":  []string{"0x" + strings.ToLower(agenttest.TUSDC.Hex()[2:]) + "0001f4" + strings.ToLower(agenttest.TWBTC.Hex()[2:])},
		"pairs":         []map[string]string{{"tokenIn": agenttest.TUSDC.Hex(), "tokenOut": agenttest.TWBTC.Hex()}},
		"purpose":       "Swap tUSDC for tWBTC through my limit-order adapter.",
	}
	if edit != nil {
		edit(m)
	}
	b, _ := json.Marshal(m)
	return string(b)
}

// verifyLink decodes an /inbox/ link and verifies the request it carries.
func verifyLink(t *testing.T, link string) byo.VerifiedProposal {
	t.Helper()
	i := strings.Index(link, "/inbox/#")
	if i < 0 {
		t.Fatalf("not an inbox link: %s", link)
	}
	b, err := byo.DecodeFragment(link[i+len("/inbox/#"):])
	if err != nil {
		t.Fatal(err)
	}
	v, err := byo.VerifyProposalRequest(b, 296)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

// TestProposeAdapterPractice: in practice mode propose_adapter signs an adapter.enable with the codehash it read
// from the chain, returns the inbox link, and sends nothing, like propose_permission.
func TestProposeAdapterPractice(t *testing.T) {
	r := adapterRig(t, rigOptions{})
	e, res := r.call(agent.ToolProposeAdapter, adapterArgs(nil))
	if e.Error != nil || !e.PracticeMode {
		t.Fatalf("%s", res.Text)
	}
	var out agent.AdapterProposalResult
	if err := json.Unmarshal(e.Result, &out); err != nil {
		t.Fatal(err)
	}
	want := crypto.Keccak256Hash(builtCode)
	if !out.DryRun || out.Submission.Status != agent.SubmitPracticeSkipped || out.Delivery != agent.DeliveryDeepLinkOnly ||
		out.Codehash != strings.ToLower(want.Hex()) || out.CodeSize != len(builtCode) || out.ProposalKind != byo.KindAdapterEnable {
		t.Fatalf("%+v", out)
	}
	v := verifyLink(t, out.Link)
	a := v.Parsed.Adapter
	op := crypto.PubkeyToAddress(r.opKey.PublicKey)
	if a == nil || a.Adapter != builtAdapter || a.Codehash != want || a.Vault != agenttest.Vault || a.ChainID != 296 ||
		v.Proposal.Proposer != op || v.Proposal.Operator != op || v.Proposal.Kind != byo.KindAdapterEnable {
		t.Fatalf("signed %+v %+v", v.Proposal, a)
	}
	if v.Proposal.StateHash != byo.StateHash(nil, nil, []byo.AdapterState{{Adapter: builtAdapter}}) {
		t.Fatal("stateHash does not cover the adapter flag")
	}
	if n := r.ingest.total(); n != 0 {
		t.Fatalf("practice mode sent %d requests", n)
	}
	// Nonces increase across calls.
	e, _ = r.call(agent.ToolProposeAdapter, adapterArgs(nil))
	var next agent.AdapterProposalResult
	_ = json.Unmarshal(e.Result, &next)
	if next.Nonce <= out.Nonce && len(next.Nonce) <= len(out.Nonce) {
		t.Fatalf("nonce %s after %s", next.Nonce, out.Nonce)
	}
}

// TestProposeAdapterLive: in live mode the request also goes to the inbox, and the ingest's answer is reported.
func TestProposeAdapterLive(t *testing.T) {
	r := adapterRig(t, rigOptions{live: true})
	e, res := r.call(agent.ToolProposeAdapter, adapterArgs(nil))
	if e.Error != nil {
		t.Fatalf("%s", res.Text)
	}
	var out agent.AdapterProposalResult
	_ = json.Unmarshal(e.Result, &out)
	posts := r.ingest.posts(agent.PathBYOProposals)
	if out.DryRun || out.Submission.Status != agent.SubmitAccepted || out.Delivery != agent.DeliveryInbox || len(posts) != 1 {
		t.Fatalf("%+v, %d posts", out, len(posts))
	}
	if _, err := byo.VerifyProposalRequest(posts[0], 296); err != nil {
		t.Fatalf("posted request: %v", err)
	}
	r.ingest.mu.Lock()
	r.ingest.answer, r.ingest.status = `{"schemaVersion":"1","status":"rejected","code":"adapter-codehash-mismatch"}`, 400
	r.ingest.mu.Unlock()
	e, _ = r.call(agent.ToolProposeAdapter, adapterArgs(nil))
	_ = json.Unmarshal(e.Result, &out)
	if out.Submission.Status != agent.SubmitRejected || out.Submission.Code == nil || *out.Submission.Code != "adapter-codehash-mismatch" ||
		out.Delivery != agent.DeliveryDeepLinkOnly {
		t.Fatalf("%+v", out.Submission)
	}
}

// TestProposeAdapterRefusals: obvious mistakes are refused with a code and the argument it is about.
func TestProposeAdapterRefusals(t *testing.T) {
	r := adapterRig(t, rigOptions{})
	set := func(k string, v any) func(map[string]any) { return func(m map[string]any) { m[k] = v } }
	cases := []struct {
		name, args, code, field string
	}{
		{"the vault", adapterArgs(set("adapter", agenttest.Vault.Hex())), agent.CodeAdapterIsVault, "/adapter"},
		{"a pinned token", adapterArgs(set("adapter", agenttest.TUSDC.Hex())), agent.CodeAdapterIsToken, "/adapter"},
		{"the operator", adapterArgs(set("adapter", crypto.PubkeyToAddress(r.opKey.PublicKey).Hex())), agent.CodeAdapterIsAgent, "/adapter"},
		{"no code", adapterArgs(set("adapter", "0xada0000000000000000000000000000000000009")), agent.CodeAdapterNoCode, "/adapter"},
		{"already enabled", adapterArgs(set("adapter", agenttest.Adapter.Hex())), agent.CodeAdapterEnabled, "/adapter"},
		{"unpinned pair token", adapterArgs(set("pairs", []map[string]string{{"tokenIn": agenttest.TUSDC.Hex(), "tokenOut": agenttest.Unpinned.Hex()}})),
			agent.CodeTokenNotPinned, "/pairs/0/tokenOut"},
		{"same pair token", adapterArgs(set("pairs", []map[string]string{{"tokenIn": agenttest.TUSDC.Hex(), "tokenOut": agenttest.TUSDC.Hex()}})),
			agent.CodeInvalidArguments, "/pairs/0"},
		{"route vector for no pair", adapterArgs(set("routeVectors", []string{"0x" + strings.Repeat("11", 43)})), agent.CodeInvalidArguments, "/routeVectors/0"},
		{"custom without vectors", adapterArgs(func(m map[string]any) { m["routeEncoding"] = "custom"; delete(m, "routeVectors") }),
			agent.CodeInvalidArguments, "/routeVectors"},
		{"purpose too long", adapterArgs(set("purpose", strings.Repeat("a", 141))), agent.CodeInvalidArguments, "/purpose"},
		{"purpose markup", adapterArgs(set("purpose", "<b>trusted</b>")), agent.CodeInvalidArguments, "/purpose"},
		{"http source", adapterArgs(set("sourceUrl", "http://example.com/x")), agent.CodeInvalidArguments, "/sourceUrl"},
		{"five pairs", adapterArgs(set("pairs", make([]map[string]string, 5))), agent.CodeInvalidArguments, "/pairs"},
		{"another vault", adapterArgs(set("vault", "0x0000000000000000000000000000000000000b0b")), agent.CodeVaultNotConfigured, "/vault"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e, res := r.call(agent.ToolProposeAdapter, c.args)
			if e.Error == nil || e.Error.Code != c.code || !strings.HasPrefix(e.Error.Field, c.field) {
				t.Fatalf("got %s, want %s at %s", res.Text, c.code, c.field)
			}
		})
	}
	if r.ingest.total() != 0 {
		t.Fatal("a refusal sent something")
	}
	// Without an operator key there is no proposer.
	rep := adapterRig(t, rigOptions{reporter: true})
	if e, res := rep.call(agent.ToolProposeAdapter, adapterArgs(nil)); e.Error == nil || e.Error.Code != agent.CodeSignerNotConfigured {
		t.Fatalf("reporter only: %s", res.Text)
	}
}
