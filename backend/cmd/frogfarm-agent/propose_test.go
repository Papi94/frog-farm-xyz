package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
)

// adapterHarness has an operator key, a fresh state directory, and a deployed adapter at 0xada0…01.
func adapterHarness(t *testing.T) *harness {
	t.Helper()
	dir := t.TempDir()
	op, _ := crypto.GenerateKey()
	path := filepath.Join(dir, "operator.key")
	if err := os.WriteFile(path, []byte(fmt.Sprintf("%x\n", crypto.FromECDSA(op))), 0o600); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t)
	h.env["OPERATOR_KEY_FILE"] = path
	h.env[EnvStateDir] = filepath.Join(dir, "state")
	h.chain.Code = map[common.Address][]byte{common.HexToAddress("0xada0000000000000000000000000000000000001"): {0x60, 0x00, 0x60, 0x00, 0xfd}}
	return h
}

// TestProposeAdapterCLI: frogfarm-agent propose adapter prints exactly what call propose_adapter prints for the same
// arguments, in practice mode, without sending anything; flag mistakes are usage errors.
func TestProposeAdapterCLI(t *testing.T) {
	adapter := "0xada0000000000000000000000000000000000001"
	source := "https://repo.sourcify.dev/contracts/full_match/296/" + adapter + "/"
	pair := agenttest.TUSDC.Hex() + ":" + agenttest.TWBTC.Hex()
	purpose := "Swap tUSDC for tWBTC through my adapter."
	argv := []string{"propose", "adapter", "--adapter", adapter, "--source", source, "--route-encoding", "uniswap-v3-path",
		"--pair", pair, "--purpose", purpose, "--chain", "296", "--vault", vaultHex}
	h := adapterHarness(t)
	if code := h.run("", argv...); code != exitOK {
		t.Fatalf("exit %d: %s %s", code, h.stderr.String(), h.stdout.String())
	}
	cli := h.stdout.String()
	var env struct {
		PracticeMode bool                        `json:"practiceMode"`
		Result       agent.AdapterProposalResult `json:"result"`
	}
	if err := json.Unmarshal([]byte(cli), &env); err != nil {
		t.Fatal(err)
	}
	if !env.PracticeMode || !env.Result.DryRun || env.Result.Submission.Status != agent.SubmitPracticeSkipped {
		t.Fatalf("%s", cli)
	}
	frag := env.Result.Link[strings.Index(env.Result.Link, "#")+1:]
	b, err := byo.DecodeFragment(frag)
	if err != nil {
		t.Fatal(err)
	}
	v, err := byo.VerifyProposalRequest(b, 296)
	if err != nil || v.Parsed.Adapter == nil || v.Parsed.Adapter.Purpose != purpose || v.Parsed.Adapter.SourceURL != source {
		t.Fatalf("link request: %v %+v", err, v.Parsed.Adapter)
	}

	args, _ := json.Marshal(map[string]any{"adapter": adapter, "sourceUrl": source, "routeEncoding": "uniswap-v3-path",
		"pairs": []map[string]string{{"tokenIn": agenttest.TUSDC.Hex(), "tokenOut": agenttest.TWBTC.Hex()}}, "purpose": purpose})
	h2 := adapterHarness(t)
	h2.env["OPERATOR_KEY_FILE"] = h.env["OPERATOR_KEY_FILE"]
	if code := h2.run("", "call", agent.ToolProposeAdapter, string(args), "--chain", "296", "--vault", vaultHex); code != exitOK {
		t.Fatalf("call exit %d: %s", code, h2.stderr.String())
	}
	if h2.stdout.String() != cli {
		t.Fatalf("CLI differs from call\ncli  %s\ncall %s", cli, h2.stdout.String())
	}

	for name, bad := range map[string][]string{
		"pair without colon":     {"propose", "adapter", "--adapter", adapter, "--pair", "0x01"},
		"propose permission":     {"propose", "permission"},
		"propose without kind":   {"propose"},
		"adapter flag on status": {"status", "--adapter", adapter},
		"adapter flag on call":   {"call", agent.ToolProposeAdapter, "{}", "--purpose", "x"},
	} {
		h := adapterHarness(t)
		if code := h.run("", append(bad, "--chain", "296", "--vault", vaultHex)...); code != exitUsage || h.dials != 0 {
			t.Errorf("%s: exit %d, dials %d", name, code, h.dials)
		}
	}
	// A refusal is a tool error envelope: no code at the address.
	h = adapterHarness(t)
	noCode := append([]string{}, argv...)
	noCode[3] = "0xada0000000000000000000000000000000000009"
	if code := h.run("", noCode...); code != exitTool || !strings.Contains(h.stdout.String(), `"code":"adapter-no-code"`) {
		t.Fatalf("no code: exit %d %s", code, h.stdout.String())
	}
}
