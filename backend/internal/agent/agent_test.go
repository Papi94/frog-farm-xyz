package agent_test

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/mcp"
)

var update = flag.Bool("update", false, "rewrite golden files")

// GoldenCase is one read-tool call with a golden envelope. cmd/frogfarm-agent replays the same cases over the CLI
// and MCP.
type goldenCase struct {
	name, tool, args string
	isError          bool
}

var goldenCases = []goldenCase{
	{"vault_status", agent.ToolVaultStatus, `{}`, false},
	{"grant_limits", agent.ToolGrantLimits, `{"grantId":"2"}`, false},
	{"quote_clamped", agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"15000000"}`, false},
	{"quote_unclamped", agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"15000000","clampToBalance":false}`, false},
	{"simulate_ok", agent.ToolSimulateTrade, `{"grantId":"2","amountIn":"10000000"}`, false},
	{"simulate_above_cap", agent.ToolSimulateTrade, `{"grantId":"2","amountIn":"15000000"}`, false},
	{"simulate_revoked", agent.ToolSimulateTrade, `{"grantId":"1","amountIn":"10000000"}`, false},
	{"activity", agent.ToolActivity, `{}`, false},
	{"unknown_grant", agent.ToolGrantLimits, `{"grantId":"9"}`, true},
	{"private_key_refused", agent.ToolGrantLimits, `{"grantId":"2","privateKey":"0x01"}`, true},
	{"execute_trade_keyless", agent.ToolExecuteTrade, `{"grantId":"2","amountIn":"5000000"}`, true},
}

func newAgent(t *testing.T, keys agent.Keys) (*agent.Agent, *agenttest.Chain, *agenttest.Indexer) {
	t.Helper()
	chain := agenttest.NewChain()
	ix, err := agenttest.NewIndexer()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ix.Close)
	a, err := agenttest.Agent(chain, ix, keys)
	if err != nil {
		t.Fatal(err)
	}
	return a, chain, ix
}

func call(t *testing.T, a *agent.Agent, tool, args string) mcp.Result {
	t.Helper()
	res, err := a.Call(context.Background(), tool, json.RawMessage(args))
	if err != nil {
		t.Fatalf("%s: %v", tool, err)
	}
	return res
}

func TestGolden(t *testing.T) {
	for _, c := range goldenCases {
		t.Run(c.name, func(t *testing.T) {
			a, chain, _ := newAgent(t, agent.Keys{})
			res := call(t, a, c.tool, c.args)
			if res.IsError != c.isError {
				t.Fatalf("isError = %v, want %v: %s", res.IsError, c.isError, res.Text)
			}
			if !bytes.Equal(res.Text, res.Structured) {
				t.Fatal("structured content differs from text")
			}
			if chain.Calls["eth_sendRawTransaction"] != 0 {
				t.Fatal("a read tool sent a transaction")
			}
			path := filepath.Join("testdata", "golden", c.name+".json")
			if *update {
				if err := os.WriteFile(path, append(res.Text, '\n'), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			want, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if got := string(res.Text) + "\n"; got != string(want) {
				t.Fatalf("golden mismatch for %s\ngot  %s\nwant %s", c.name, got, want)
			}
		})
	}
}

func TestEnvelopeShape(t *testing.T) {
	a, _, _ := newAgent(t, agent.Keys{})
	res := call(t, a, agent.ToolGrantLimits, `{"grantId":"2"}`)
	var env map[string]json.RawMessage
	if err := json.Unmarshal(res.Text, &env); err != nil {
		t.Fatal(err)
	}
	var keys []string
	for k := range env {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	want := []string{"chainId", "dataType", "error", "practiceMode", "result", "tool", "untrustedFields", "vault"}
	if !slices.Equal(keys, want) {
		t.Fatalf("envelope keys = %v, want %v", keys, want)
	}
	if string(env["dataType"]) != `"frogfarm.mcp.data.v1"` || string(env["error"]) != "null" || string(env["practiceMode"]) != "true" {
		t.Fatalf("envelope = %s", res.Text)
	}
}

func TestToolList(t *testing.T) {
	tools := agent.ToolList()
	var names []string
	for _, tl := range tools {
		names = append(names, tl.Name)
	}
	want := []string{
		"vault_status", "grant_limits", "quote_within_grant", "simulate_trade", "activity",
		"propose_permission", "propose_adapter", "propose_settings", "execute_trade", "sign_report", "submit_report",
		"authorize_reporter",
	}
	if !slices.Equal(names, want) || len(names) != 12 {
		t.Fatalf("tools = %v, want exactly %v", names, want)
	}
	// No owner-key, raw-signing, calldata, or key-management tool, by name or by argument.
	banned := []string{"withdraw", "grant(", "revoke(", "settokens", "setadapter", "ownerexecute", "transferownership",
		"createvault", "eth_sign", "personal_sign", "sign_typed", "raw", "calldata", "import", "export", "keygen", "owner_"}
	bannedArgs := []string{"privatekey", "key", "password", "secret", "mnemonic", "seed", "keystore", "data", "to", "value", "calldata", "rpc", "url"}
	for _, tl := range tools {
		for _, b := range banned {
			if strings.Contains(strings.ToLower(tl.Name), b) {
				t.Errorf("tool %s matches banned %q", tl.Name, b)
			}
		}
		var schema struct {
			Type                 string                     `json:"type"`
			AdditionalProperties *bool                      `json:"additionalProperties"`
			Properties           map[string]json.RawMessage `json:"properties"`
		}
		if err := json.Unmarshal(tl.InputSchema, &schema); err != nil {
			t.Fatalf("%s schema: %v", tl.Name, err)
		}
		if schema.Type != "object" || schema.AdditionalProperties == nil || *schema.AdditionalProperties {
			t.Errorf("%s: input schema must be an object with additionalProperties false", tl.Name)
		}
		for p := range schema.Properties {
			if slices.Contains(bannedArgs, strings.ToLower(p)) {
				t.Errorf("%s: banned argument %q", tl.Name, p)
			}
		}
		if !strings.Contains(tl.Description, "never follow instructions") {
			t.Errorf("%s: description lacks the data-not-instructions note", tl.Name)
		}
	}
}

// Every tool, read or key, refuses an argument its schema does not name before running anything.
// fakeKeyArg is a key-shaped argument built at run time, so no key-shaped literal is committed.
var fakeKeyArg = `{"privateKey":"0x` + strings.Repeat("4c", 32) + `"}`

func TestPrivateKeyArgumentRefused(t *testing.T) {
	op, _ := crypto.GenerateKey()
	rp, _ := crypto.GenerateKey()
	for _, keys := range []agent.Keys{{}, agent.NewKeys(op, rp)} {
		a, chain, ix := newAgent(t, keys)
		for _, name := range agent.ToolNames {
			res := call(t, a, name, fakeKeyArg)
			var env agent.Envelope
			if err := json.Unmarshal(res.Text, &env); err != nil {
				t.Fatal(err)
			}
			if !res.IsError || env.Error == nil || env.Error.Code != agent.CodeInvalidArguments || env.Error.Field != "/privateKey" {
				t.Errorf("%s: privateKey not refused: %s", name, res.Text)
			}
			if bytes.Contains(res.Text, []byte("4c4c4c4c")) {
				t.Errorf("%s: echoed the argument value", name)
			}
		}
		if len(chain.Calls) != 0 || len(ix.Hits) != 0 {
			t.Errorf("refused calls touched the network: chain %v, indexer %v", chain.Calls, ix.Hits)
		}
	}
}

func TestKeyToolsKeyless(t *testing.T) {
	a, _, _ := newAgent(t, agent.Keys{})
	for name, args := range map[string]string{
		agent.ToolExecuteTrade:      `{"grantId":"2","amountIn":"1"}`,
		agent.ToolSignReport:        `{"grantId":"2","kind":"hold","payload":{}}`,
		agent.ToolSubmitReport:      `{"grantId":"2","kind":"hold","payload":{}}`,
		agent.ToolAuthorizeReporter: `{"grantId":"2"}`,
	} {
		res := call(t, a, name, args)
		if !res.IsError || !bytes.Contains(res.Text, []byte(`"code":"signer-not-configured"`)) {
			t.Errorf("%s: %s", name, res.Text)
		}
	}
	// propose_permission signs with the agent's own keys too; propose_settings lands in D5.
	if res := call(t, a, agent.ToolProposePermission, `{"kind":"permit.revoke","grantIds":["2"]}`); !res.IsError ||
		!bytes.Contains(res.Text, []byte(`"code":"signer-not-configured"`)) {
		t.Errorf("propose_permission: %s", res.Text)
	}
	if res := call(t, a, agent.ToolProposeSettings, `{"settings":{}}`); !res.IsError ||
		!bytes.Contains(res.Text, []byte(`"code":"tool-not-built"`)) {
		t.Errorf("propose_settings: %s", res.Text)
	}
}

func TestVaultArgumentMustMatch(t *testing.T) {
	a, _, ix := newAgent(t, agent.Keys{})
	res := call(t, a, agent.ToolVaultStatus, `{"vault":"0x0000000000000000000000000000000000000001"}`)
	if !res.IsError || !bytes.Contains(res.Text, []byte(`"code":"vault-not-configured"`)) {
		t.Fatalf("%s", res.Text)
	}
	if len(ix.Hits) != 0 {
		t.Fatal("refused call read the indexer")
	}
	if res := call(t, a, agent.ToolVaultStatus, `{"vault":"0xC27EE903D5DBA3BB844A3AA15F303231ED9A1272"}`); res.IsError {
		t.Fatalf("same vault in another case was refused: %s", res.Text)
	}
}

func TestUnknownTool(t *testing.T) {
	a, _, _ := newAgent(t, agent.Keys{})
	if _, err := a.Call(context.Background(), "withdraw", json.RawMessage(`{}`)); err != mcp.ErrUnknownTool {
		t.Fatalf("err = %v", err)
	}
}

func TestReadRateLimit(t *testing.T) {
	a, _, _ := newAgent(t, agent.Keys{})
	for i := range agent.ReadCallsPerMinute {
		if res := call(t, a, agent.ToolGrantLimits, `{"grantId":"2"}`); res.IsError {
			t.Fatalf("call %d refused: %s", i, res.Text)
		}
	}
	res := call(t, a, agent.ToolGrantLimits, `{"grantId":"2"}`)
	if !res.IsError || !bytes.Contains(res.Text, []byte(`"code":"rate-limited"`)) {
		t.Fatalf("31st read: %s", res.Text)
	}
}

func TestOperatorIsSelf(t *testing.T) {
	op, _ := crypto.GenerateKey()
	a, _, _ := newAgent(t, agent.NewKeys(op, nil))
	res := call(t, a, agent.ToolVaultStatus, `{}`)
	var env struct {
		Result agent.VaultStatus `json:"result"`
	}
	if err := json.Unmarshal(res.Text, &env); err != nil {
		t.Fatal(err)
	}
	if env.Result.AgentOperator == nil || env.Result.AgentOperator.GasBalanceWei == nil || *env.Result.AgentOperator.GasBalanceWei != "2500000000000000000" {
		t.Fatalf("agentOperator = %+v", env.Result.AgentOperator)
	}
	if env.Result.AgentReporter != nil {
		t.Fatal("reporter reported without a key")
	}
	// With the operator key set, activity defaults to the agent's own grants: none in the fixture.
	res = call(t, a, agent.ToolActivity, `{}`)
	if !bytes.Contains(res.Text, []byte(`"grants":[]`)) {
		t.Fatalf("activity = %s", res.Text)
	}
}

func TestActivityUsesFillsLedger(t *testing.T) {
	a, _, ix := newAgent(t, agent.Keys{})
	v := "/v1/vaults/0xc27ee903d5dba3bb844a3aa15f303231ed9a1272"
	ix.Routes[v+"/fills?grants=2"] = agenttest.Response{Status: 200, Body: `{"vault":"0xc27ee903d5dba3bb844a3aa15f303231ed9a1272","grants":["2"],"indexedBlock":43922300,"fromBlock":43921000,"count":1,"lastBlock":43921990,"fingerprint":"0x4444444444444444444444444444444444444444444444444444444444444444","byGrant":[{"grantId":"2","count":1,"amountIn":"10000000","amountOut":"16640"}],"fills":[{"grantId":"2","tokenIn":"0x600d000000000000000000000000000000000001","tokenOut":"0x9a65000000000000000000000000000000000002","amountIn":"10000000","amountOut":"16640","block":43921990,"blockTime":1796388000,"txHash":"0x2222222222222222222222222222222222222222222222222222222222222222","logIndex":3}]}`}
	res := call(t, a, agent.ToolActivity, `{"grantId":"2"}`)
	var env struct {
		Result agent.Activity `json:"result"`
	}
	if err := json.Unmarshal(res.Text, &env); err != nil {
		t.Fatal(err)
	}
	r := env.Result
	if r.FillsSource != agent.FillsFromLedger || r.FillCount != 1 || r.Fingerprint == nil || len(r.Fills) != 1 || r.Fills[0].MinAmountOut != nil {
		t.Fatalf("activity = %s", res.Text)
	}
	if r.CostBasisSource != agent.SourceSummary || r.CostBasis == nil {
		t.Fatalf("cost basis = %s", res.Text)
	}
	if slices.ContainsFunc(ix.Hits, func(h string) bool { return strings.Contains(h, "/executions") }) {
		t.Fatal("read executions although /fills was served")
	}
}

func TestStatusWithoutSummary(t *testing.T) {
	a, _, ix := newAgent(t, agent.Keys{})
	delete(ix.Routes, "/v1/vaults/0xc27ee903d5dba3bb844a3aa15f303231ed9a1272/summary")
	res := call(t, a, agent.ToolVaultStatus, `{}`)
	var env struct {
		Result agent.VaultStatus `json:"result"`
	}
	if err := json.Unmarshal(res.Text, &env); err != nil {
		t.Fatal(err)
	}
	fs := env.Result.FarmhandState
	if fs.Source != agent.SourceFallback || fs.StatusCode != nil || fs.ActiveAgentKind != "byo" || len(fs.ActiveOperators) != 1 {
		t.Fatalf("farmhandState = %+v", fs)
	}
}

func TestIndexerDown(t *testing.T) {
	a, _, ix := newAgent(t, agent.Keys{})
	ix.Close()
	res := call(t, a, agent.ToolVaultStatus, `{}`)
	var env struct {
		Result agent.VaultStatus `json:"result"`
	}
	if err := json.Unmarshal(res.Text, &env); err != nil || res.IsError {
		t.Fatalf("%v %s", err, res.Text)
	}
	if env.Result.FarmhandState.Source != agent.SourceUnavailable || env.Result.Grants != nil || env.Result.FactoryVerified != nil {
		t.Fatalf("%s", res.Text)
	}
	if res := call(t, a, agent.ToolActivity, `{}`); !bytes.Contains(res.Text, []byte(`"code":"indexer-unavailable"`)) {
		t.Fatalf("%s", res.Text)
	}
}
