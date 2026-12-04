package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
)

// The binary in practice mode, with an operator key from the environment, runs execute_trade to dry-run-ok and
// never sends; reset-breaker closes a latched breaker from the same state directory.
func TestPracticeTradeAndResetBreaker(t *testing.T) {
	dir := t.TempDir()
	op, _ := crypto.GenerateKey()
	path := filepath.Join(dir, "operator.key")
	if err := os.WriteFile(path, []byte(fmt.Sprintf("%x\n", crypto.FromECDSA(op))), 0o600); err != nil {
		t.Fatal(err)
	}
	opAddr := crypto.PubkeyToAddress(op.PublicKey)
	h := newHarness(t)
	g := h.chain.Grants[2]
	g.Operator = opAddr
	h.chain.Grants[2] = g
	state := filepath.Join(dir, "state")
	h.env["OPERATOR_KEY_FILE"] = path
	h.env[EnvStateDir] = state
	if code := h.run("", "call", "execute_trade", `{"grantId":"2","amountIn":"15000000"}`, "--vault", vaultHex); code != exitOK {
		t.Fatalf("exit %d: %s %s", code, h.stdout.String(), h.stderr.String())
	}
	out := h.stdout.String()
	if !strings.Contains(out, `"status":"dry-run-ok"`) || !strings.Contains(out, `"effectiveAmountIn":"10000000"`) || !strings.Contains(out, `"broadcast":false`) {
		t.Fatal(out)
	}
	if h.chain.Calls["eth_sendRawTransaction"] != 0 {
		t.Fatal("practice sent a transaction")
	}

	b := agent.Breaker{SchemaVersion: "1", ConsecutiveReverts: 2, Latched: true}
	if err := os.WriteFile(agent.BreakerPath(state, 296, opAddr), []byte(fmt.Sprintf(`{"schemaVersion":%q,"consecutiveReverts":%d,"latched":%t}`, b.SchemaVersion, b.ConsecutiveReverts, b.Latched)), 0o600); err != nil {
		t.Fatal(err)
	}
	if code := h.run("", "call", "execute_trade", `{"grantId":"2","amountIn":"5000000"}`, "--vault", vaultHex); code != exitOK ||
		!strings.Contains(h.stdout.String(), `"holdReason":"breaker-open"`) {
		t.Fatalf("latched: %s", h.stdout.String())
	}
	if code := h.run("", "reset-breaker", "--chain", "296"); code != exitOK {
		t.Fatal(h.stderr.String())
	}
	got, err := agent.ReadBreaker(state, 296, opAddr)
	if err != nil || got.Latched || got.ConsecutiveReverts != 0 {
		t.Fatalf("%+v %v", got, err)
	}
}

// manifest prints the published shape; manifest --check passes on the hosted manifest.json and fails, listing the
// path, on a changed one. --app-url accepts only a pinned app origin.
func TestManifestCheckAndAppURL(t *testing.T) {
	h := newHarness(t)
	hosted := filepath.Join("..", "..", "..", "apps", "web", "public", "agents", "v1", "manifest.json")
	if code := h.run("", "manifest", "--check", hosted); code != exitOK || !strings.Contains(h.stdout.String(), `"match":true`) {
		t.Fatalf("exit %d: %s %s", code, h.stdout.String(), h.stderr.String())
	}
	b, _ := os.ReadFile(hosted)
	bad := filepath.Join(t.TempDir(), "manifest.json")
	_ = os.WriteFile(bad, []byte(strings.Replace(string(b), "https://testnet.hashio.io/api", "https://rpc.example", 1)), 0o600)
	if code := h.run("", "manifest", "--check", bad); code != exitTool || !strings.Contains(h.stdout.String(), `"/chains/296/rpcUrls"`) {
		t.Fatalf("exit %d: %s", code, h.stdout.String())
	}
	if code := h.run("", "status", "--vault", vaultHex, "--app-url", "https://evil.example"); code != exitUsage {
		t.Fatalf("unpinned app url: exit %d", code)
	}
	if code := h.run("", "status", "--vault", vaultHex, "--app-url", "https://frogfarm.xyz"); code != exitOK {
		t.Fatalf("pinned app url: exit %d %s", code, h.stderr.String())
	}
}
