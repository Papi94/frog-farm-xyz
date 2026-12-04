package farmhand

import (
	"context"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/preflight"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// TestPreflightHoldNeverReachesTheExecutor runs a tick whose operator has no gas: it holds with the
// operator-gas-low reason before simulation, and the next tick trades once the operator is funded.
func TestPreflightHoldNeverReachesTheExecutor(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), okSim)
	op := common.HexToAddress(h.fh.Operator)
	ex := h.fh.Executor.(*exec.Executor)
	checker, err := preflight.New(preflight.Config{Operator: op, MaxGas: ex.MaxGas(), GasTrades: 5}, h.chain, ex)
	if err != nil {
		t.Fatal(err)
	}
	resolver := &route.Resolver{ChainID: 8453, Static: []route.Static{{TokenIn: usdc, TokenOut: nvdac, Encoding: route.EncodingV3Path, Path: buyPath}}}
	pol, err := policy.New(policy.Config{ChainID: 8453, Params: h.fh.Params, Operator: op, MarketOpen: h.fh.MarketOpen,
		ExpectedFeeds: map[common.Address]common.Address{usdc: usdcFeed, nvdac: nvdaFeed},
		DecisionTTL:   time.Minute, Deadline: 3 * time.Minute, Preflight: checker}, vault.NewClient(h.chain, vaultAddr), resolver)
	if err != nil {
		t.Fatal(err)
	}
	h.fh.Policy = pol

	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.Execution != nil || len(h.chain.Sent) != 0 || rec.Policy.Kind != decision.KindHold ||
		!strings.HasPrefix(rec.Policy.Reason, "operator-gas-low: operator holds 0 wei") {
		t.Fatalf("unfunded operator: kind %s reason %q execution %+v", rec.Policy.Kind, rec.Policy.Reason, rec.Execution)
	}
	d, err := decision.Decode(rec.Decision, now)
	if err != nil || d.Kind != decision.KindHold {
		t.Fatalf("audited decision %v %+v", err, d)
	}

	// maxGas 1,000,000 x (2 x base fee 1,000,000 + tip 1,000) x 5 trades.
	h.chain.Balances[op] = big.NewInt(10_005_000_000_000)
	rec, err = h.fh.Tick(context.Background())
	if err != nil || rec.Execution == nil || rec.Execution.Status != exec.StatusConfirmed || len(h.chain.Sent) != 1 {
		t.Fatalf("funded operator: %v %+v %q", err, rec.Execution, rec.Policy.Reason)
	}
}
