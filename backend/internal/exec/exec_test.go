package exec

import (
	"context"
	"crypto/ecdsa"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/testutil"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

var (
	now       = time.Unix(1_800_000_000, 0)
	vaultAddr = common.HexToAddress("0x1000000000000000000000000000000000000001")
	usdc      = common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
	nvdac     = common.HexToAddress("0xb20000000000000000000078ee7ce2fE4908108C")
	route     = common.FromHex("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913000bb8b20000000000000000000078ee7ce2fe4908108c")
)

func swap() decision.Decision {
	return decision.Decision{
		Kind: decision.KindSwap, ChainID: 8453, Vault: vaultAddr,
		GrantID: big.NewInt(1), AmountIn: big.NewInt(25e6), MinAmountOut: big.NewInt(13e6), Route: route,
		Deadline: now.Add(3 * time.Minute).Unix(), ExpiresAt: now.Add(time.Minute).Unix(),
		Provider: &decision.Provider{Name: "mock", Model: "mock-1", Answer: decision.Answer{Choice: decision.ChoiceBuy, Confidence: 0.9}},
		Strategy: decision.Strategy{Name: "stock-trader", Version: "1.0.0"},
	}
}

func keyFile(t *testing.T, mode os.FileMode) (string, *ecdsa.PrivateKey) {
	t.Helper()
	k, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "operator.key")
	if err := os.WriteFile(p, []byte("0x"+hex.EncodeToString(crypto.FromECDSA(k))+"\n"), mode); err != nil {
		t.Fatal(err)
	}
	return p, k
}

func executor(t *testing.T, chain *testutil.Chain, dryRun bool) (*Executor, *KeySigner) {
	t.Helper()
	path, _ := keyFile(t, 0o600)
	s, err := LoadKeySigner(path, big.NewInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	e, err := New(chain, Options{ChainID: big.NewInt(8453), Vault: vaultAddr, From: s.Address(), Signer: s, DryRun: dryRun, MaxFeePerGas: big.NewInt(50_000_000_000),
		ReceiptTimeout: time.Second, PollInterval: 10 * time.Millisecond, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	return e, s
}

func executedReceipt(s *KeySigner, amountOut *big.Int) func(tx *types.Transaction) *types.Receipt {
	ev := vault.ABI.Events["Executed"]
	data, _ := ev.Inputs.NonIndexed().Pack(usdc, nvdac, big.NewInt(25e6), amountOut, big.NewInt(13e6), vault.RouteHash(route))
	return func(tx *types.Transaction) *types.Receipt {
		return &types.Receipt{Status: types.ReceiptStatusSuccessful, GasUsed: 180_000, BlockNumber: big.NewInt(101),
			Logs: []*types.Log{{Address: vaultAddr, Data: data, Topics: []common.Hash{
				ev.ID, common.BigToHash(big.NewInt(1)), common.BytesToHash(s.Address().Bytes())}}}}
	}
}

func TestSimulationFailurePreventsSubmission(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	e, _ := executor(t, chain, false)
	chain.Handle(vaultAddr, vault.ABI, "execute", func(ethereum.CallMsg, []any) ([]byte, error) {
		return nil, testutil.Revert(vault.ABI, "RouteNotAllowed", vault.RouteHash(route))
	})
	res := e.Run(context.Background(), swap())
	if res.Status != StatusSimulationFailed || res.Submitted || len(chain.Sent) != 0 {
		t.Fatalf("submitted after failed simulation: %+v", res)
	}
	if res.Simulation == nil || res.Simulation.OK || res.Simulation.Error == "" {
		t.Fatalf("simulation result %+v", res.Simulation)
	}
	t.Log(res.Simulation.Error)
}

// A guarded adapter's pool check bubbles up through execute: the simulation names it with its error code, and the
// trade is never signed.
func TestSimulationGuardRevertHasErrorCode(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	e, _ := executor(t, chain, false)
	pool := common.HexToAddress("0x00000000000000000000000000000000000000aa")
	chain.Handle(vaultAddr, vault.ABI, "execute", func(ethereum.CallMsg, []any) ([]byte, error) {
		return nil, testutil.Revert(vault.GuardedAdapterABI, "PoolSpotTwapDeviation", pool, big.NewInt(-500),
			big.NewInt(0), big.NewInt(512), big.NewInt(200))
	})
	res := e.Run(context.Background(), swap())
	if res.Status != StatusSimulationFailed || res.Submitted || res.Signed || len(chain.Sent) != 0 {
		t.Fatalf("guard revert reached submission: %+v", res)
	}
	if res.Simulation == nil || res.Simulation.ErrorCode != vault.CodePoolSpotTwapDeviation ||
		!strings.Contains(res.Simulation.Error, "PoolSpotTwapDeviation(") {
		t.Fatalf("simulation %+v", res.Simulation)
	}
	chain.Handle(vaultAddr, vault.ABI, "execute", func(ethereum.CallMsg, []any) ([]byte, error) {
		return nil, testutil.Revert(vault.ABI, "BudgetExceeded")
	})
	if res := e.Run(context.Background(), swap()); res.Simulation.ErrorCode != "" {
		t.Fatalf("BudgetExceeded error code %q", res.Simulation.ErrorCode)
	}
}

// Another instance can use the grant's last execution after policy read executionsRemaining. The vault then reverts
// the simulation with RateLimited, which must surface as a readable reason with the reset time and never submit.
func TestSimulationRateLimitedRevertIsDecoded(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	e, _ := executor(t, chain, false)
	resetsAt := now.Add(4 * time.Hour).Unix()
	chain.Handle(vaultAddr, vault.ABI, "execute", func(ethereum.CallMsg, []any) ([]byte, error) {
		return nil, testutil.Revert(vault.ABI, "RateLimited", big.NewInt(resetsAt))
	})
	res := e.Run(context.Background(), swap())
	if res.Status != StatusSimulationFailed || res.Submitted || res.Signed || len(chain.Sent) != 0 {
		t.Fatalf("rate-limited simulation reached submission: %+v", res)
	}
	if res.RateLimitedUntil != resetsAt {
		t.Fatalf("rateLimitedUntil %d, want %d", res.RateLimitedUntil, resetsAt)
	}
	want := "grant rate limited until " + time.Unix(resetsAt, 0).UTC().Format(time.RFC3339)
	if res.Simulation == nil || !strings.HasPrefix(res.Simulation.Error, want) ||
		!strings.Contains(res.Simulation.Error, fmt.Sprintf("RateLimited(%d)", resetsAt)) {
		t.Fatalf("simulation error %q, want prefix %q", res.Simulation.Error, want)
	}
	b, _ := json.Marshal(res)
	if !strings.Contains(string(b), fmt.Sprintf(`"rateLimitedUntil":%d`, resetsAt)) {
		t.Fatalf("result JSON lacks rateLimitedUntil: %s", b)
	}

	// Other reverts carry no reset time.
	chain.Handle(vaultAddr, vault.ABI, "execute", func(ethereum.CallMsg, []any) ([]byte, error) {
		return nil, testutil.Revert(vault.ABI, "BudgetExceeded")
	})
	if res := e.Run(context.Background(), swap()); res.RateLimitedUntil != 0 || strings.Contains(res.Simulation.Error, "rate limited") {
		t.Fatalf("non-rate-limit revert: %+v %q", res, res.Simulation.Error)
	}
}

func TestSimulatedOutputBelowMinPreventsSubmission(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	e, _ := executor(t, chain, false)
	chain.Return(vaultAddr, vault.ABI, "execute", big.NewInt(12e6))
	if res := e.Run(context.Background(), swap()); res.Submitted || len(chain.Sent) != 0 {
		t.Fatalf("submitted with low simulated output: %+v", res)
	}
}

func TestRejectsInvalidDecisionsBeforeSimulation(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	e, _ := executor(t, chain, false)
	chain.Return(vaultAddr, vault.ABI, "execute", big.NewInt(14e6))
	expired := swap()
	expired.ExpiresAt = now.Unix()
	otherVault := swap()
	otherVault.Vault = usdc
	hold := decision.Decision{Kind: decision.KindHold, ChainID: 8453, Vault: vaultAddr, ExpiresAt: now.Add(time.Minute).Unix(),
		Strategy: swap().Strategy}
	zero := swap()
	zero.MinAmountOut = new(big.Int)
	for name, d := range map[string]decision.Decision{"expired": expired, "other vault": otherVault, "hold": hold, "zero min": zero} {
		res := e.Run(context.Background(), d)
		if res.Status != StatusRejected || res.Simulation != nil {
			t.Errorf("%s: %+v", name, res)
		}
	}
	if chain.Calls != 0 || len(chain.Sent) != 0 {
		t.Fatalf("invalid decisions reached the chain: calls=%d sent=%d", chain.Calls, len(chain.Sent))
	}
}

func TestDryRunNeverSubmits(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	e, _ := executor(t, chain, true)
	chain.Return(vaultAddr, vault.ABI, "execute", big.NewInt(14e6))
	res := e.Run(context.Background(), swap())
	if res.Status != StatusDryRun || !res.Simulation.OK || res.Submitted || len(chain.Sent) != 0 {
		t.Fatalf("dry run: %+v", res)
	}
	// A failed dry-run simulation still records the calldata it tried; live runs never record calldata.
	chain.Return(vaultAddr, vault.ABI, "execute", big.NewInt(12e6))
	if res := e.Run(context.Background(), swap()); res.Status != StatusSimulationFailed || res.Calldata == "" || res.Fee != nil {
		t.Fatalf("failed dry run: %+v", res)
	}
	live, _ := executor(t, chain, false)
	if res := live.Run(context.Background(), swap()); res.Calldata != "" {
		t.Fatal("live run recorded calldata")
	}
}

func TestSubmitsAfterSimulationAndParsesExecuted(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	e, s := executor(t, chain, false)
	var from common.Address
	chain.Handle(vaultAddr, vault.ABI, "execute", func(msg ethereum.CallMsg, args []any) ([]byte, error) {
		from = msg.From
		return vault.ABI.Methods["execute"].Outputs.Pack(big.NewInt(14e6))
	})
	chain.ReceiptFor = executedReceipt(s, big.NewInt(14e6))
	res := e.Run(context.Background(), swap())
	if res.Status != StatusConfirmed || !res.Submitted || len(chain.Sent) != 1 {
		t.Fatalf("result %+v", res)
	}
	if from != s.Address() {
		t.Fatal("simulation must run from the operator address")
	}
	tx := chain.Sent[0]
	if *tx.To() != vaultAddr || tx.ChainId().Int64() != 8453 || tx.Gas() != 360_000 {
		t.Fatalf("tx to=%s chain=%s gas=%d", tx.To(), tx.ChainId(), tx.Gas())
	}
	sender, err := types.Sender(types.LatestSignerForChainID(big.NewInt(8453)), tx)
	if err != nil || sender != s.Address() {
		t.Fatalf("signed by %s", sender)
	}
	want, _ := vault.PackExecute(big.NewInt(1), big.NewInt(25e6), big.NewInt(13e6), route, big.NewInt(swap().Deadline))
	if string(tx.Data()) != string(want) {
		t.Fatal("calldata differs from the decision")
	}
	if len(res.Executed) != 1 || res.Executed[0].AmountOut.Int64() != 14e6 || res.Executed[0].GrantID.Int64() != 1 {
		t.Fatalf("executed %+v", res.Executed)
	}
}

func TestRevertedAndPendingReceipts(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	e, _ := executor(t, chain, false)
	chain.Return(vaultAddr, vault.ABI, "execute", big.NewInt(14e6))
	chain.ReceiptFor = func(*types.Transaction) *types.Receipt { return &types.Receipt{Status: types.ReceiptStatusFailed} }
	if res := e.Run(context.Background(), swap()); res.Status != StatusReverted || !res.Submitted {
		t.Fatalf("reverted: %+v", res)
	}
	chain.ReceiptFor = nil
	chain.Nonce = 1
	if res := e.Run(context.Background(), swap()); res.Status != StatusPending || !res.Submitted {
		t.Fatalf("pending: %+v", res)
	}
}

func TestGasAndFeeCaps(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	path, _ := keyFile(t, 0o600)
	s, _ := LoadKeySigner(path, big.NewInt(8453))
	e, err := New(chain, Options{ChainID: big.NewInt(8453), Vault: vaultAddr, From: s.Address(), Signer: s, MaxGas: 200_000,
		Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	chain.Return(vaultAddr, vault.ABI, "execute", big.NewInt(14e6))
	if res := e.Run(context.Background(), swap()); res.Status != StatusSubmitFailed || len(chain.Sent) != 0 {
		t.Fatalf("gas cap ignored: %+v", res)
	}
	e.o.MaxGas = 1_000_000
	e.o.MaxFeePerGas = big.NewInt(1) // below the base fee
	if res := e.Run(context.Background(), swap()); res.Status != StatusSubmitFailed || len(chain.Sent) != 0 {
		t.Fatalf("fee cap ignored: %+v", res)
	}
}

func TestSubmitRefusesWithoutFeeCap(t *testing.T) {
	chain := testutil.New(uint64(now.Unix()))
	path, _ := keyFile(t, 0o600)
	s, _ := LoadKeySigner(path, big.NewInt(8453))
	e, err := New(chain, Options{ChainID: big.NewInt(8453), Vault: vaultAddr, From: s.Address(), Signer: s,
		Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	chain.Return(vaultAddr, vault.ABI, "execute", big.NewInt(14e6))
	res := e.Run(context.Background(), swap())
	if res.Status != StatusSubmitFailed || res.Signed || len(chain.Sent) != 0 {
		t.Fatalf("signed without a fee cap: %+v", res)
	}
}

func TestNewRequiresSignerUnlessDryRun(t *testing.T) {
	chain := testutil.New(1)
	from := common.HexToAddress("0x2000000000000000000000000000000000000002")
	if _, err := New(chain, Options{ChainID: big.NewInt(8453), Vault: vaultAddr, From: from}); err == nil {
		t.Fatal("live executor without signer accepted")
	}
	path, _ := keyFile(t, 0o600)
	s, _ := LoadKeySigner(path, big.NewInt(8453))
	if _, err := New(chain, Options{ChainID: big.NewInt(8453), Vault: vaultAddr, From: from, Signer: s}); err == nil {
		t.Fatal("signer/operator mismatch accepted")
	}
}

func TestKeyFileChecks(t *testing.T) {
	path, k := keyFile(t, 0o644)
	if _, err := LoadKeySigner(path, big.NewInt(8453)); err == nil {
		t.Fatal("world-readable key file accepted")
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := LoadKeySigner(path, big.NewInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	if s.Address() != crypto.PubkeyToAddress(k.PublicKey) {
		t.Fatal("wrong address")
	}
	if got := s.String(); got != "KeySigner("+s.Address().Hex()+")" {
		t.Fatalf("String() = %q", got)
	}
	bad := filepath.Join(t.TempDir(), "bad.key")
	_ = os.WriteFile(bad, []byte("not-a-key"), 0o600)
	if _, err := LoadKeySigner(bad, big.NewInt(8453)); err == nil {
		t.Fatal("garbage key accepted")
	}
}
