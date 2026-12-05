package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
)

const vaultHex = "0xc27ee903d5dba3bb844a3aa15f303231ed9a1272"

type harness struct {
	chain  *agenttest.Chain
	ix     *agenttest.Indexer
	dials  int
	env    map[string]string
	stdout bytes.Buffer
	stderr bytes.Buffer
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	ix, err := agenttest.NewIndexer()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ix.Close)
	return &harness{chain: agenttest.NewChain(), ix: ix, env: map[string]string{}}
}

func (h *harness) run(stdin string, args ...string) int {
	h.stdout.Reset()
	h.stderr.Reset()
	return run(context.Background(), args, deps{
		getenv: func(k string) string { return h.env[k] },
		stdin:  strings.NewReader(stdin),
		stdout: &h.stdout,
		stderr: &h.stderr,
		now:    agenttest.Now,
		dial: func(context.Context, agent.Chain, string) (agent.ChainClient, error) {
			h.dials++
			return h.chain, nil
		},
		indexer: func(agent.Chain) *agent.Indexer { return agent.NewIndexer(h.ix.URL, h.ix.Client()) },
		pin:     agenttest.Chain296,
	})
}

// cliCase is one read-tool call as a CLI command line, with the MCP tool and arguments it must equal.
type cliCase struct {
	golden string
	argv   []string
	tool   string
	args   string
	exit   int
}

var cliCases = []cliCase{
	{"vault_status", []string{"status"}, "vault_status", `{}`, exitOK},
	{"grant_limits", []string{"limits", "--grant", "2"}, "grant_limits", `{"grantId":"2"}`, exitOK},
	{"quote_clamped", []string{"quote", "--grant", "2", "--amount", "15000000"}, "quote_within_grant", `{"grantId":"2","amountIn":"15000000"}`, exitOK},
	{"quote_unclamped", []string{"quote", "--grant", "2", "--amount", "15000000", "--clamp-to-balance=false"}, "quote_within_grant", `{"grantId":"2","amountIn":"15000000","clampToBalance":false}`, exitOK},
	{"simulate_ok", []string{"simulate", "--grant", "2", "--amount", "10000000"}, "simulate_trade", `{"grantId":"2","amountIn":"10000000"}`, exitOK},
	{"simulate_above_cap", []string{"simulate", "--grant", "2", "--amount", "15000000"}, "simulate_trade", `{"grantId":"2","amountIn":"15000000"}`, exitOK},
	{"simulate_revoked", []string{"simulate", "--grant", "1", "--amount", "10000000"}, "simulate_trade", `{"grantId":"1","amountIn":"10000000"}`, exitOK},
	{"activity", []string{"activity"}, "activity", `{}`, exitOK},
	{"unknown_grant", []string{"limits", "--grant", "9"}, "grant_limits", `{"grantId":"9"}`, exitTool},
	{"private_key_refused", []string{"call", "grant_limits", `{"grantId":"2","privateKey":"0x01"}`}, "grant_limits", `{"grantId":"2","privateKey":"0x01"}`, exitTool},
	{"execute_trade_keyless", []string{"call", "execute_trade", `{"grantId":"2","amountIn":"5000000"}`}, "execute_trade", `{"grantId":"2","amountIn":"5000000"}`, exitTool},
}

func golden(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "internal", "agent", "testdata", "golden", name+".json"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

type mcpCall struct {
	Content []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
	Structured json.RawMessage `json:"structuredContent"`
	IsError    bool            `json:"isError"`
}

// mcpSession runs one MCP session with the given tools/call requests and returns each call's result by id.
func mcpSession(t *testing.T, h *harness, calls []string) map[int]json.RawMessage {
	t.Helper()
	lines := []string{
		`{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"0"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
	}
	lines = append(lines, calls...)
	if code := h.run(strings.Join(lines, "\n")+"\n", "mcp", "--chain", "296", "--vault", vaultHex); code != exitOK {
		t.Fatalf("mcp exit %d: %s", code, h.stderr.String())
	}
	out := map[int]json.RawMessage{}
	for _, line := range strings.Split(strings.TrimSpace(h.stdout.String()), "\n") {
		var resp struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		}
		if err := json.Unmarshal([]byte(line), &resp); err != nil {
			t.Fatalf("bad line %q", line)
		}
		if resp.Error != nil {
			t.Fatalf("id %d: error %s", resp.ID, resp.Error)
		}
		out[resp.ID] = resp.Result
	}
	return out
}

// CLI stdout and the MCP text content are byte-equal for every case, and both equal the golden envelope.
func TestCLIAndMCPByteEqual(t *testing.T) {
	var calls []string
	for i, c := range cliCases {
		calls = append(calls, fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":{"name":%q,"arguments":%s}}`, i+1, c.tool, c.args))
	}
	// One session for all calls stays under the read rate limit.
	results := mcpSession(t, newHarness(t), calls)
	for i, c := range cliCases {
		t.Run(c.golden, func(t *testing.T) {
			h := newHarness(t)
			argv := append(append([]string{}, c.argv...), "--chain", "296", "--vault", vaultHex)
			if code := h.run("", argv...); code != c.exit {
				t.Fatalf("exit %d, want %d: %s", code, c.exit, h.stderr.String())
			}
			cli := h.stdout.String()
			if want := golden(t, c.golden); cli != want {
				t.Fatalf("CLI differs from golden\ngot  %s\nwant %s", cli, want)
			}
			var r mcpCall
			if err := json.Unmarshal(results[i+1], &r); err != nil {
				t.Fatal(err)
			}
			if len(r.Content) != 1 || r.Content[0].Type != "text" {
				t.Fatalf("content = %s", results[i+1])
			}
			if r.Content[0].Text+"\n" != cli {
				t.Fatalf("MCP text differs from CLI\nmcp %s\ncli %s", r.Content[0].Text, cli)
			}
			if string(r.Structured) != r.Content[0].Text {
				t.Fatalf("structuredContent differs from text")
			}
			if r.IsError != (c.exit == exitTool) {
				t.Fatalf("isError = %v", r.IsError)
			}
			if h.chain.Calls["eth_sendRawTransaction"] != 0 {
				t.Fatal("sent a transaction")
			}
		})
	}
}

func TestToolsListMatches(t *testing.T) {
	h := newHarness(t)
	if code := h.run("", "tools"); code != exitOK {
		t.Fatal(code)
	}
	cli := strings.TrimSpace(h.stdout.String())
	res := mcpSession(t, newHarness(t), []string{`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`})
	var a, b any
	_ = json.Unmarshal([]byte(cli), &a)
	_ = json.Unmarshal(res[1], &b)
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	if string(ja) != string(jb) {
		t.Fatalf("tools differ\ncli %s\nmcp %s", ja, jb)
	}
	var list struct {
		Tools []struct {
			Name string `json:"name"`
		} `json:"tools"`
	}
	_ = json.Unmarshal(res[1], &list)
	if len(list.Tools) != 12 {
		t.Fatalf("%d tools", len(list.Tools))
	}
	if h.dials != 0 {
		t.Fatal("tools dialed the RPC")
	}
}

func TestRefusedStartup(t *testing.T) {
	cases := [][]string{
		{"mcp", "--chain", "8453", "--vault", vaultHex},
		{"mcp", "--chain", "8453", "--vault", vaultHex, "--testnet-only=false"},
		{"mcp", "--chain", "295", "--vault", vaultHex},
		{"mcp", "--chain", "295", "--vault", vaultHex, "--testnet-only=false"},
		{"mcp", "--chain", "1", "--vault", vaultHex},
		{"status", "--chain", "8453", "--vault", vaultHex},
		{"mcp", "--chain", "296"},
		{"mcp", "--chain", "296", "--vault", "0x0000000000000000000000000000000000000000"},
		{"mcp", "--chain", "296", "--vault", vaultHex, "--practice", "--live"},
		{"mcp", "--chain", "296", "--vault", vaultHex, "--practice=false"},
		{"mcp", "--chain", "296", "--vault", vaultHex, "--rpc", "https://evil.example/rpc"},
		{"mcp", "--chain", "296", "--vault", vaultHex, "--private-key", "0x01"},
		{"mcp", "--chain", "296", "--vault", vaultHex, "extra"},
		{"call", "--chain", "296", "--vault", vaultHex},
		{"call", "grant_limits", "not-json", "--chain", "296", "--vault", vaultHex},
		{"call", "withdraw", "{}", "--chain", "296", "--vault", vaultHex},
		{"nope"},
		{},
	}
	for _, argv := range cases {
		h := newHarness(t)
		if code := h.run("", argv...); code == exitOK {
			t.Errorf("%v: exit 0, want non-zero", argv)
		}
		if strings.Contains(strings.Join(argv, " "), "8453") && h.dials != 0 {
			t.Errorf("%v: dialed an RPC before refusing the chain", argv)
		}
	}
}

func TestLiveFlagSetsPracticeOff(t *testing.T) {
	h := newHarness(t)
	if code := h.run("", "limits", "--grant", "2", "--live", "--chain", "296", "--vault", vaultHex); code != exitOK {
		t.Fatal(h.stderr.String())
	}
	if !strings.Contains(h.stdout.String(), `"practiceMode":false`) {
		t.Fatalf("%s", h.stdout.String())
	}
}

func TestKeysFromEnvOnly(t *testing.T) {
	dir := t.TempDir()
	op, _ := crypto.GenerateKey()
	path := filepath.Join(dir, "operator.key")
	if err := os.WriteFile(path, []byte(fmt.Sprintf("%x\n", crypto.FromECDSA(op))), 0o600); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t)
	h.env["OPERATOR_KEY_FILE"] = path
	if code := h.run("", "status", "--chain", "296", "--vault", vaultHex); code != exitOK {
		t.Fatal(h.stderr.String())
	}
	addr := strings.ToLower(crypto.PubkeyToAddress(op.PublicKey).Hex())
	if !strings.Contains(h.stdout.String(), `"agentOperator":{"address":"`+addr+`"`) {
		t.Fatalf("%s", h.stdout.String())
	}
	if strings.Contains(h.stdout.String(), path) || strings.Contains(h.stdout.String(), fmt.Sprintf("%x", crypto.FromECDSA(op))) {
		t.Fatal("output carries the key path or key")
	}
	// The vault owner's key: refused at startup, before any tool runs.
	h.chain.Owner = crypto.PubkeyToAddress(op.PublicKey)
	if code := h.run("", "status", "--chain", "296", "--vault", vaultHex); code != exitUsage || h.stdout.Len() != 0 {
		t.Fatalf("owner key: exit %d, stdout %q", code, h.stdout.String())
	}
	h.chain.Owner = agenttest.Owner
	// Same key as reporter: refused at startup.
	h.env["REPORTER_KEY_FILE"] = path
	if code := h.run("", "status", "--chain", "296", "--vault", vaultHex); code != exitUsage {
		t.Fatalf("exit %d", code)
	}
	// A group-readable key file is refused.
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	delete(h.env, "REPORTER_KEY_FILE")
	if code := h.run("", "status", "--chain", "296", "--vault", vaultHex); code != exitUsage {
		t.Fatalf("exit %d", code)
	}
	if strings.Contains(h.stderr.String(), fmt.Sprintf("%x", crypto.FromECDSA(op))) {
		t.Fatal("stderr carries the key")
	}
}

func TestVersionAndManifest(t *testing.T) {
	h := newHarness(t)
	if code := h.run("", "version"); code != exitOK || !strings.Contains(h.stdout.String(), agent.Version) {
		t.Fatal(h.stdout.String())
	}
	if code := h.run("", "manifest"); code != exitOK {
		t.Fatal(code)
	}
	var m agent.PublishedManifest
	if err := json.Unmarshal(h.stdout.Bytes(), &m); err != nil || m.Version != agent.ManifestVersion || m.Chains["296"].Factory == nil {
		t.Fatalf("%v %s", err, h.stdout.String())
	}
}

// The MCP server stops cleanly at EOF and on a cancelled context.
func TestMCPStopsAtEOF(t *testing.T) {
	h := newHarness(t)
	done := make(chan int, 1)
	go func() { done <- h.run("", "mcp", "--chain", "296", "--vault", vaultHex) }()
	select {
	case code := <-done:
		if code != exitOK {
			t.Fatalf("exit %d: %s", code, h.stderr.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("mcp did not stop at EOF")
	}
}

// The production RPC client refuses a redirect away from the pinned URL and never reaches the target.
func TestRPCRedirectRefused(t *testing.T) {
	hit := 0
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hit++
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":"0x128"}`))
	}))
	defer target.Close()
	for _, status := range []int{http.StatusMovedPermanently, http.StatusFound, http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL, status)
		}))
		chain, _ := agent.Pinned().Select(296, true)
		if _, err := dialRPC(context.Background(), chain, redirect.URL); err == nil {
			t.Errorf("%d: dial succeeded through a redirect", status)
		}
		redirect.Close()
	}
	if hit != 0 {
		t.Fatalf("the redirect target was reached %d times", hit)
	}
}
