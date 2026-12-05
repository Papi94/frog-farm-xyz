package farmhand

import (
	"context"
	"crypto/ecdsa"
	"encoding/hex"
	"encoding/json"
	"errors"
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

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/testutil"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

const (
	apiKey = "ts_live_should_never_appear_0123456789"
	rpcURL = "https://base.example.invalid/rpc/key-should-never-appear-42"
)

var (
	now       = time.Date(2026, 12, 3, 16, 0, 0, 0, time.UTC)
	vaultAddr = common.HexToAddress("0x1000000000000000000000000000000000000001")
	adapter   = common.HexToAddress("0x3000000000000000000000000000000000000003")
	usdc      = common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
	nvdac     = common.HexToAddress("0xb20000000000000000000078ee7ce2fE4908108C")
	usdcFeed  = common.HexToAddress("0x7e860098F58bBFC8648a4311b374B1D669a2bc6B")
	nvdaFeed  = common.HexToAddress("0x04689a41629776563E6822F76f2e57D148d28513")
	buyPath   = common.FromHex("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913000bb8b20000000000000000000078ee7ce2fe4908108c")
)

type grantTuple struct {
	Operator               common.Address
	Adapter                common.Address
	TokenIn                common.Address
	TokenOut               common.Address
	MaxAmountPerTrade      *big.Int
	TotalBudget            *big.Int
	Spent                  *big.Int
	Expiry                 uint64
	Revoked                bool
	MaxExecutionsPerWindow uint32
	WindowSeconds          uint32
	WindowStart            uint64
	ExecutionsInWindow     uint32
}

type tokenTuple struct {
	Allowed             bool
	OracleCheckDisabled bool
	Feed                common.Address
	MaxSpreadBps        uint16
	MaxStaleness        uint32
}

type fixedSnapshot struct{ s market.Snapshot }

func (f fixedSnapshot) Read(context.Context, market.Request) (market.Snapshot, error) {
	return f.s, nil
}

type errProvider struct{}

func (errProvider) Name() string  { return "jev" }
func (errProvider) Model() string { return "jev-1.14.0" }
func (errProvider) Decide(context.Context, provider.Input) (provider.Answer, error) {
	return provider.Answer{}, errors.New("upstream said: bad key " + apiKey)
}

type harness struct {
	fh      *Farmhand
	chain   *testutil.Chain
	key     *ecdsa.PrivateKey
	logPath string
	// limit is what the vault's executionsRemaining returns.
	limit vault.RateLimit
}

// withSnapshotLimit makes the snapshot report rl for the buy grant.
func (h *harness) withSnapshotLimit(rl vault.RateLimit) {
	snap := h.fh.Snapshots.(fixedSnapshot).s
	g := snap.Grants[0]
	g.RateLimit = &rl
	snap.Grants = []market.Grant{g}
	h.fh.Snapshots = fixedSnapshot{snap}
}

func newHarness(t *testing.T, prov provider.Provider, simulate func() ([]byte, error)) *harness {
	t.Helper()
	k, _ := crypto.GenerateKey()
	return newHarnessWithKey(t, prov, simulate, k)
}

// newHarnessWithKey builds a harness whose operator signs with k, so two harnesses can produce identical ticks.
func newHarnessWithKey(t *testing.T, prov provider.Provider, simulate func() ([]byte, error), k *ecdsa.PrivateKey) *harness {
	t.Helper()
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "operator.key")
	if err := os.WriteFile(keyPath, []byte(hex.EncodeToString(crypto.FromECDSA(k))), 0o600); err != nil {
		t.Fatal(err)
	}
	signer, err := exec.LoadKeySigner(keyPath, big.NewInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	op := signer.Address()

	c := testutil.New(uint64(now.Unix()))
	c.Return(vaultAddr, vault.ABI, "grantInvalidated", false)
	c.Return(vaultAddr, vault.ABI, "getGrant", grantTuple{Operator: op, Adapter: adapter, TokenIn: usdc, TokenOut: nvdac,
		MaxAmountPerTrade: big.NewInt(100e6), TotalBudget: big.NewInt(300e6), Spent: new(big.Int), Expiry: uint64(now.Unix() + 86400),
		MaxExecutionsPerWindow: 4, WindowSeconds: 6 * 3600})
	cfgs := map[common.Address]tokenTuple{
		usdc:  {Allowed: true, Feed: usdcFeed, MaxSpreadBps: 100, MaxStaleness: 90000},
		nvdac: {Allowed: true, Feed: nvdaFeed, MaxSpreadBps: 100, MaxStaleness: 90000},
	}
	c.Handle(vaultAddr, vault.ABI, "getToken", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		return vault.ABI.Methods["getToken"].Outputs.Pack(cfgs[args[0].(common.Address)])
	})
	c.Return(vaultAddr, vault.ABI, "isAdapterEnabled", true)
	h := &harness{limit: vault.RateLimit{Remaining: 4}}
	c.Handle(vaultAddr, vault.ABI, "executionsRemaining", func(ethereum.CallMsg, []any) ([]byte, error) {
		return vault.ABI.Methods["executionsRemaining"].Outputs.Pack(new(big.Int).SetUint64(h.limit.Remaining),
			big.NewInt(h.limit.WindowResetsAt))
	})
	c.Return(vaultAddr, vault.ABI, "isRouteAllowed", true)
	c.Return(vaultAddr, vault.ABI, "priceFloor", true, big.NewInt(13_000_000))
	c.Handle(vaultAddr, vault.ABI, "execute", func(ethereum.CallMsg, []any) ([]byte, error) { return simulate() })
	ev := vault.ABI.Events["Executed"]
	data, _ := ev.Inputs.NonIndexed().Pack(usdc, nvdac, big.NewInt(25e6), big.NewInt(13_700_000), big.NewInt(13e6), vault.RouteHash(buyPath))
	c.ReceiptFor = func(*types.Transaction) *types.Receipt {
		return &types.Receipt{Status: types.ReceiptStatusSuccessful, BlockNumber: big.NewInt(101), Logs: []*types.Log{{
			Address: vaultAddr, Data: data,
			Topics: []common.Hash{ev.ID, common.BigToHash(big.NewInt(1)), common.BytesToHash(op.Bytes())}}}}
	}

	prm := params.StockTrader{ChainID: 8453, Vault: vaultAddr, GrantIDs: params.GrantIDs{Buy: big.NewInt(1)},
		StockToken: nvdac, QuoteToken: usdc, TradeSize: "25", CooldownSeconds: 3600, MaxTradesPerDay: 4,
		MinConfidence: 0.7, MarketHoursOnly: true, Provider: params.Provider{Name: "jev", Model: "jev-1.14.0"},
		StrategyNotes: "Accumulate NVDAc."}
	vc := vault.NewClient(c, vaultAddr)
	resolver := &route.Resolver{ChainID: 8453, Static: []route.Static{{TokenIn: usdc, TokenOut: nvdac, Encoding: route.EncodingV3Path, Path: buyPath}}}
	open := func(time.Time) bool { return true }
	pol, err := policy.New(policy.Config{ChainID: 8453, Params: prm, Operator: op, MarketOpen: open,
		ExpectedFeeds: map[common.Address]common.Address{usdc: usdcFeed, nvdac: nvdaFeed},
		DecisionTTL:   time.Minute, Deadline: 3 * time.Minute}, vc, resolver)
	if err != nil {
		t.Fatal(err)
	}
	ex, err := exec.New(c, exec.Options{ChainID: big.NewInt(8453), Vault: vaultAddr, From: op, Signer: signer, MaxFeePerGas: big.NewInt(50_000_000_000),
		ReceiptTimeout: time.Second, PollInterval: 5 * time.Millisecond, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	red := &redact.Redactor{}
	red.Add(apiKey, rpcURL)
	logPath := filepath.Join(dir, "audit.jsonl")
	log, err := audit.Open(logPath, red)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = log.Close() })

	snap := market.Snapshot{SchemaVersion: "1", ChainID: 8453, Vault: vaultAddr, BlockNumber: 100, BlockTime: now.Unix(),
		Stock: market.Token{Symbol: "NVDAc", Address: nvdac, Decimals: 8, VaultBalance: new(big.Int),
			Price: &market.Price{Feed: nvdaFeed, Answer: big.NewInt(180e8), Decimals: 8, Usable: true}},
		Quote: market.Token{Symbol: "USDC", Address: usdc, Decimals: 6, VaultBalance: big.NewInt(1_000e6),
			Price: &market.Price{Feed: usdcFeed, Answer: big.NewInt(1e8), Decimals: 8, Usable: true}},
		Sequencer: &market.Sequencer{Up: true, Ready: true},
	}
	b, _ := vc.GetGrant(context.Background(), big.NewInt(1))
	snap.Grants = []market.Grant{{Side: "buy", ID: big.NewInt(1), Grant: b, Remaining: b.Remaining(), AdapterEnabled: true,
		RateLimit: &vault.RateLimit{Remaining: 4}}}

	h.fh = &Farmhand{
		Params: prm, Snapshots: fixedSnapshot{snap}, Provider: prov, ProviderTimeout: time.Second,
		Policy: pol, Executor: ex, Audit: log, Redactor: red, MarketOpen: open, Operator: op.Hex(),
		Now: func() time.Time { return now },
	}
	h.chain, h.key, h.logPath = c, k, logPath
	return h
}

func okSim() ([]byte, error) {
	return vault.ABI.Methods["execute"].Outputs.Pack(big.NewInt(13_700_000))
}

func readLog(t *testing.T, path string) (string, []audit.Record) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var recs []audit.Record
	for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		var r audit.Record
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("bad audit line: %v", err)
		}
		recs = append(recs, r)
	}
	return string(b), recs
}

func assertNoSecrets(t *testing.T, text string, k *ecdsa.PrivateKey) {
	t.Helper()
	priv := hex.EncodeToString(crypto.FromECDSA(k))
	for _, s := range []string{priv, strings.ToUpper(priv), apiKey, rpcURL, "key-should-never-appear"} {
		if strings.Contains(text, s) {
			t.Fatalf("audit log contains secret material %q", s[:8]+"...")
		}
	}
}

func TestTickBuySubmitsAndAudits(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), okSim)
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.Execution == nil || rec.Execution.Status != exec.StatusConfirmed || len(h.chain.Sent) != 1 {
		t.Fatalf("execution %+v", rec.Execution)
	}
	if len(h.fh.Trades) != 1 {
		t.Fatal("trade not recorded")
	}
	text, recs := readLog(t, h.logPath)
	assertNoSecrets(t, text, h.key)
	r := recs[0]
	if r.Strategy.Version != params.StrategyVersion || r.SnapshotHash == "" || r.Answer == nil || r.Policy == nil ||
		r.Execution.TxHash == "" || len(r.Execution.Executed) != 1 {
		t.Fatalf("incomplete audit record: %s", text)
	}
	d, err := decision.Decode(r.Decision, now)
	if err != nil || d.Kind != decision.KindSwap || d.AmountIn.Int64() != 25e6 || d.MinAmountOut.Int64() != 13e6 {
		t.Fatalf("audited decision %v %+v", err, d)
	}
	trades, err := audit.Trades(h.logPath)
	if err != nil || len(trades) != 1 || !trades[0].Equal(now) {
		t.Fatalf("trades from log: %v %v", trades, err)
	}

	// The next tick is inside the cooldown, so it holds without asking the provider.
	mock := h.fh.Provider.(*provider.Mock)
	rec, _ = h.fh.Tick(context.Background())
	if rec.Policy.Kind != decision.KindHold || mock.Calls != 1 || len(h.chain.Sent) != 1 {
		t.Fatalf("cooldown not enforced: %+v calls=%d", rec.Policy, mock.Calls)
	}
}

func TestTickSimulationFailureDoesNotSubmit(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), func() ([]byte, error) {
		return nil, testutil.Revert(vault.ABI, "GrantRevokedError", big.NewInt(1))
	})
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.Execution.Status != exec.StatusSimulationFailed || rec.Execution.Submitted || len(h.chain.Sent) != 0 {
		t.Fatalf("submitted after failed simulation: %+v", rec.Execution)
	}
	if !strings.Contains(rec.Execution.Simulation.Error, "GrantRevokedError") || len(h.fh.Trades) != 0 {
		t.Fatalf("simulation error %q", rec.Execution.Simulation.Error)
	}
}

func TestTickProviderErrorHoldsAndRedacts(t *testing.T) {
	h := newHarness(t, errProvider{}, okSim)
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.Policy.Kind != decision.KindHold || rec.Execution != nil || len(h.chain.Sent) != 0 {
		t.Fatalf("provider error must hold: %+v", rec.Policy)
	}
	text, _ := readLog(t, h.logPath)
	assertNoSecrets(t, text, h.key)
	if !strings.Contains(text, redact.Placeholder) {
		t.Fatal("provider error was not redacted")
	}
}

func TestTickLowConfidenceHolds(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.5), okSim)
	rec, err := h.fh.Tick(context.Background())
	if err != nil || rec.Policy.Kind != decision.KindHold || len(h.chain.Sent) != 0 {
		t.Fatalf("low confidence: %v %+v", err, rec.Policy)
	}
}

// An RPC failure while reading the oracle floor puts net/http error text, which includes the RPC URL, into the hold
// reason. The URL (here with a query key and an "&" that JSON escapes) must not reach the audit log or the result,
// and a long reason must still produce a valid hold decision.
func TestTickRPCErrorInHoldReasonIsRedactedAndBounded(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), okSim)
	keyedURL := "https://rpc.example.invalid/ogrpc?network=base&dkey=" + strings.Repeat("k", 24)
	h.fh.Redactor.Add(keyedURL)
	h.chain.Handle(vaultAddr, vault.ABI, "priceFloor", func(ethereum.CallMsg, []any) ([]byte, error) {
		return nil, errors.New(`Post "` + keyedURL + `": dial tcp 192.0.2.1:443: i/o timeout ` + strings.Repeat("x", 300))
	})
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatalf("tick: %v", err)
	}
	if rec.Policy == nil || rec.Policy.Kind != decision.KindHold || len(h.chain.Sent) != 0 || rec.Execution != nil {
		t.Fatalf("RPC error must hold without execution: %+v", rec.Policy)
	}
	d, err := decision.Decode(rec.Decision, now)
	if err != nil || d.Kind != decision.KindHold || !strings.HasPrefix(d.Reason, "oracle-floor") {
		t.Fatalf("hold decision %v %+v", err, d)
	}
	text, _ := readLog(t, h.logPath)
	assertNoSecrets(t, text, h.key)
	key := strings.Repeat("k", 24)
	inResult, _ := json.Marshal(rec.Policy)
	for _, s := range []string{text, rec.Policy.Reason, d.Reason, string(inResult)} {
		if strings.Contains(s, key) {
			t.Fatalf("RPC key leaked: %s", s)
		}
	}
	if !strings.Contains(text, redact.Placeholder) {
		t.Fatal("RPC URL was not redacted")
	}
}

// A send error does not prove the node dropped a signed transaction, so it still counts toward the cooldown.
func TestTickSignedButSendFailedCountsTowardCooldown(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), okSim)
	h.chain.SendErr = errors.New("context deadline exceeded")
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.Execution == nil || rec.Execution.Status != exec.StatusSubmitFailed || rec.Execution.Submitted ||
		!rec.Execution.Signed || rec.Execution.TxHash == "" {
		t.Fatalf("execution %+v", rec.Execution)
	}
	if len(h.fh.Trades) != 1 {
		t.Fatal("signed transaction not counted")
	}
	if trades, err := audit.Trades(h.logPath); err != nil || len(trades) != 1 {
		t.Fatalf("trades from log: %v %v", trades, err)
	}
	h.chain.SendErr = nil
	rec, _ = h.fh.Tick(context.Background())
	if rec.Policy.Kind != decision.KindHold || len(h.chain.Sent) != 1 {
		t.Fatalf("cooldown not enforced after a failed send: %+v", rec.Policy)
	}
}

// With no executions left on the grant, the tick holds before asking the provider. The hold names the reset time
// and the audit record carries the vault's executionsRemaining reading.
func TestTickHoldsOnRateLimit(t *testing.T) {
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), okSim)
	resetsAt := now.Add(90 * time.Minute)
	h.limit = vault.RateLimit{Remaining: 0, WindowResetsAt: resetsAt.Unix()}
	h.withSnapshotLimit(h.limit)
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	mock := h.fh.Provider.(*provider.Mock)
	if rec.Policy == nil || rec.Policy.Kind != decision.KindHold || rec.Execution != nil || mock.Calls != 0 ||
		len(h.chain.Sent) != 0 {
		t.Fatalf("rate limit not enforced: %+v calls=%d", rec.Policy, mock.Calls)
	}
	want := "rate-limit: buy grant 1: 0 executions left, window resets at " + resetsAt.UTC().Format(time.RFC3339) +
		" (in 1h30m0s)"
	if rec.Policy.Reason != want {
		t.Fatalf("reason %q, want %q", rec.Policy.Reason, want)
	}
	text, recs := readLog(t, h.logPath)
	g := recs[0].Snapshot.Grants[0]
	if g.RateLimit == nil || g.RateLimit.Remaining != 0 || g.RateLimit.WindowResetsAt != resetsAt.Unix() {
		t.Fatalf("audit snapshot lacks the rate limit: %s", text)
	}
	d, err := decision.Decode(recs[0].Decision, now)
	if err != nil || d.Kind != decision.KindHold || d.Reason != want {
		t.Fatalf("audited hold %v %+v", err, d)
	}

	// With an execution left the tick trades, and the audit record shows how many remained before it.
	h.limit = vault.RateLimit{Remaining: 1, WindowResetsAt: resetsAt.Unix()}
	h.withSnapshotLimit(h.limit)
	rec, err = h.fh.Tick(context.Background())
	if err != nil || rec.Execution == nil || rec.Execution.Status != exec.StatusConfirmed {
		t.Fatalf("allowed tick: %v %+v", err, rec.Execution)
	}
	_, recs = readLog(t, h.logPath)
	if rl := recs[1].Policy.RateLimit; rl == nil || rl.Remaining != 1 {
		t.Fatalf("audit policy lacks executions remaining: %+v", recs[1].Policy)
	}
}

// When another instance uses the last execution between the policy read and the simulation, the vault reverts with
// RateLimited. The tick records a readable reason with the reset time and does not count a trade.
func TestTickRateLimitedSimulationIsReadable(t *testing.T) {
	resetsAt := now.Add(3 * time.Hour).Unix()
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), func() ([]byte, error) {
		return nil, testutil.Revert(vault.ABI, "RateLimited", big.NewInt(resetsAt))
	})
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.Execution == nil || rec.Execution.Status != exec.StatusSimulationFailed || rec.Execution.Signed ||
		len(h.chain.Sent) != 0 || len(h.fh.Trades) != 0 {
		t.Fatalf("execution %+v", rec.Execution)
	}
	want := "grant rate limited until " + time.Unix(resetsAt, 0).UTC().Format(time.RFC3339)
	if !strings.HasPrefix(rec.Execution.Simulation.Error, want) || rec.Execution.RateLimitedUntil != resetsAt {
		t.Fatalf("simulation error %q until %d", rec.Execution.Simulation.Error, rec.Execution.RateLimitedUntil)
	}
	text, _ := readLog(t, h.logPath)
	if !strings.Contains(text, want) || !strings.Contains(text, `"rateLimitedUntil":`) {
		t.Fatalf("audit log lacks the rate-limit reason: %s", text)
	}
}
