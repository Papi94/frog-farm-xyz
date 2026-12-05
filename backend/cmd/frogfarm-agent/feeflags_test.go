package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
)

// The fee flags and their environment fallbacks can only lower the pinned cap: a value above it, zero, or not a
// number is a usage error before any dial. A lowered cap below the quoted gas price holds execute_trade.
func TestFeeFlags(t *testing.T) {
	h := newHarness(t)
	for _, args := range [][]string{
		{"--max-fee-per-gas-wei", "4000000000001"},
		{"--max-trade-fee-wei", "1280000000000000001"},
		{"--max-fee-per-gas-wei", "0"},
		{"--max-fee-per-gas-wei", "1e9"},
	} {
		if code := h.run("", append([]string{"status", "--vault", vaultHex}, args...)...); code != exitUsage || h.dials != 0 {
			t.Fatalf("%v: exit %d dials %d: %s", args, code, h.dials, h.stderr.String())
		}
	}
	h.env[EnvMaxFeePerGasWei] = "4000000000001"
	if code := h.run("", "status", "--vault", vaultHex); code != exitUsage || !strings.Contains(h.stderr.String(), EnvMaxFeePerGasWei) {
		t.Fatalf("env above the cap: exit %d: %s", code, h.stderr.String())
	}
	delete(h.env, EnvMaxFeePerGasWei)

	op, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "operator.key")
	if err := os.WriteFile(path, []byte(fmt.Sprintf("%x\n", crypto.FromECDSA(op))), 0o600); err != nil {
		t.Fatal(err)
	}
	g := h.chain.Grants[2]
	g.Operator = crypto.PubkeyToAddress(op.PublicKey)
	h.chain.Grants[2] = g
	h.env["OPERATOR_KEY_FILE"] = path
	h.env[EnvStateDir] = filepath.Join(dir, "state")
	h.env[EnvMaxFeePerGasWei] = fmt.Sprint(agenttest.GasPrice - 1)
	if code := h.run("", "call", "execute_trade", `{"grantId":"2","amountIn":"5000000"}`, "--vault", vaultHex); code != exitOK ||
		!strings.Contains(h.stdout.String(), `"holdReason":"gas-price-above-cap"`) {
		t.Fatalf("exit %d: %s %s", code, h.stdout.String(), h.stderr.String())
	}
}
