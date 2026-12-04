package follow_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Anvil accounts 0 (owner, the forge script sender) and 1 (operator). anvil unlocks them, so no key is needed here.
var (
	anvilOwner    = common.HexToAddress("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266")
	anvilOperator = common.HexToAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8")
	anvilOther    = common.HexToAddress("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC")
)

func foundryTool(t *testing.T, name string) string {
	t.Helper()
	if dir := os.Getenv("FOUNDRY_BIN"); dir != "" {
		return filepath.Join(dir, name)
	}
	p, err := exec.LookPath(name)
	if err != nil {
		t.Skipf("%s not found; set FOUNDRY_BIN", name)
	}
	return p
}

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// TestFollowerAgainstAnvil deploys the factory and a vault on a local anvil chain with the HederaDemo script, which
// sets tokens, creates a rate-limited grant, executes a swap, and revokes the grant. The test then adds an owner
// call, follows the chain, and checks every indexed fact, the on-chain grant read, and revocation-time ingest.
//
// It needs anvil and forge (FOUNDRY_BIN or PATH) and runs only with INDEXER_ANVIL_TEST=1. The script's broadcast
// files and the local deployment record are gitignored.
func TestFollowerAgainstAnvil(t *testing.T) {
	if os.Getenv("INDEXER_ANVIL_TEST") != "1" {
		t.Skip("set INDEXER_ANVIL_TEST=1 to run against a local anvil chain")
	}
	anvil, forge := foundryTool(t, "anvil"), foundryTool(t, "forge")
	port := freePort(t)
	url := fmt.Sprintf("http://127.0.0.1:%d", port)
	cmd := exec.Command(anvil, "--port", fmt.Sprint(port), "--silent")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	var rc *rpc.Client
	for i := 0; ; i++ {
		var err error
		if rc, err = rpc.DialContext(ctx, url); err == nil {
			var n hexutil.Uint64
			if err = rc.CallContext(ctx, &n, "eth_blockNumber"); err == nil {
				break
			}
			rc.Close()
		}
		if i > 100 {
			t.Fatalf("anvil did not start: %v", err)
		}
		time.Sleep(100 * time.Millisecond)
	}
	defer rc.Close()

	script := exec.CommandContext(ctx, forge, "script", "script/HederaDemo.s.sol", "--rpc-url", url, "--broadcast",
		"--unlocked", "--sender", anvilOwner.Hex())
	script.Dir = filepath.Join(indexertest.SchemasDir, "..", "contracts")
	script.Env = append(os.Environ(), "DEMO_OPERATOR="+anvilOperator.Hex())
	out, err := script.CombinedOutput()
	if err != nil {
		t.Fatalf("forge script: %v\n%s", err, out)
	}
	find := func(name string) common.Address {
		m := regexp.MustCompile(name + `\s+(0x[0-9a-fA-F]{40})`).FindSubmatch(out)
		if m == nil {
			t.Fatalf("no %s address in the forge output", name)
		}
		return common.HexToAddress(string(m[1]))
	}
	factory, vaultAddr := find("FrogVaultFactory"), find(`FrogVault\b`)

	// An owner call: a plain transfer of 0 to another account.
	type call struct {
		Target common.Address
		Value  *big.Int
		Data   []byte
	}
	data, err := vault.ABI.Pack("ownerExecute", []call{{Target: anvilOther, Value: new(big.Int), Data: []byte{}}})
	if err != nil {
		t.Fatal(err)
	}
	var txHash common.Hash
	if err := rc.CallContext(ctx, &txHash, "eth_sendTransaction", map[string]any{
		"from": anvilOwner, "to": vaultAddr, "data": hexutil.Bytes(data),
	}); err != nil {
		t.Fatal(err)
	}
	// Settings transactions on the real chain. A: a settings-only update (multicall setAdapter) whose asset has no
	// live buy grant, because the demo revoked grant 1. B: a hire multicall creating a new buy grant, valid. C: an
	// ownerExecute carrying a suffix, which emits no GrantCreated or AdapterSet and so is not a settings transaction.
	tUSDC, tWBTC, adapter := find("tUSDC"), find("tWBTC"), find("OracleSwapAdapter")
	doc := func(buySize string) []byte {
		c, err := settings.Canonical([]byte(`{"schemaVersion":"1","farmhand":"trench-digger","rulebook":"trench-digger-1.0.0",` +
			`"chainId":31337,"stable":"` + strings.ToLower(tUSDC.Hex()) + `","assets":["` + strings.ToLower(tWBTC.Hex()) +
			`"],"triggers":[{"kind":"drop24hPct","pct":5}],"buySize":"` + buySize + `","cooldownHours":6,` +
			`"maxBuysPerDay":4,"priceSource":"coinbase","maxSourceGapPct":2}`))
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	send := func(call, canonical []byte) common.Hash {
		t.Helper()
		input, err := settings.AppendSuffix(call, canonical)
		if err != nil {
			t.Fatal(err)
		}
		var h common.Hash
		if err := rc.CallContext(ctx, &h, "eth_sendTransaction", map[string]any{
			"from": anvilOwner, "to": vaultAddr, "data": hexutil.Bytes(input),
		}); err != nil {
			t.Fatal(err)
		}
		return h
	}
	setAdapter, _ := vault.ABI.Pack("setAdapter", adapter, true)
	updateCall, _ := vault.ABI.Pack("multicall", [][]byte{setAdapter})
	txA := send(updateCall, doc("5"))
	type grantParams struct {
		Operator               common.Address
		Adapter                common.Address
		TokenIn                common.Address
		TokenOut               common.Address
		MaxAmountPerTrade      *big.Int
		TotalBudget            *big.Int
		Expiry                 uint64
		MaxExecutionsPerWindow uint32
		WindowSeconds          uint32
		RouteHashes            [][32]byte
	}
	route := crypto.Keccak256Hash(append(tUSDC.Bytes(), tWBTC.Bytes()...))
	grantInner, err := vault.ABI.Pack("grant", []grantParams{{anvilOperator, adapter, tUSDC, tWBTC, big.NewInt(100e6),
		big.NewInt(300e6), uint64(time.Now().Add(48 * time.Hour).Unix()), 4, 6 * 3600, [][32]byte{route}}})
	if err != nil {
		t.Fatal(err)
	}
	hireCall, _ := vault.ABI.Pack("multicall", [][]byte{grantInner})
	hireDoc := doc("10")
	txB := send(hireCall, hireDoc)
	executeCall, _ := vault.ABI.Pack("ownerExecute", []call{{Target: anvilOther, Value: new(big.Int), Data: []byte{}}})
	send(executeCall, doc("7"))
	if err := rc.CallContext(ctx, nil, "anvil_mine", hexutil.Uint64(3)); err != nil {
		t.Fatal(err)
	}

	eth := follow.EthRPC{C: rc}
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: 31337, Factory: factory, StartBlock: 0}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	f, err := follow.New(eth, st, follow.Config{
		Factory: factory, Confirmations: 2, MaxBlockRange: 5, AddressesPerQuery: 10,
		PollInterval: 10 * time.Millisecond, PersistEvery: time.Minute,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	drain(t, f)
	head, _ := eth.BlockNumber(ctx)
	if c, _ := st.Cursor(); c.Block != head-2 {
		t.Fatalf("cursor %d, head %d", c.Block, head)
	}

	vs, _, _ := st.VaultsByOwner(anvilOwner, store.OwnerPage{Limit: 10})
	if len(vs) != 1 || vs[0].Address != vaultAddr || vs[0].Creator != anvilOwner {
		t.Fatalf("vaults: %+v", vs)
	}
	toks, _, _ := st.Tokens(vaultAddr, store.Page{Limit: 10})
	if len(toks) != 2 || !toks[0].Allowed || toks[0].MaxSpreadBps != 100 || toks[0].OracleCheckDisabled {
		t.Fatalf("tokens: %+v", toks)
	}
	g, ok := st.Grant(vaultAddr, "1")
	if !ok || g.Operator != anvilOperator || g.MaxExecutionsPerWindow != 4 || g.WindowSeconds != 6*3600 ||
		!g.Revoked || g.Executions != 1 || g.Spent != "50000000" {
		t.Fatalf("grant: %+v", g)
	}
	revBlock, err := eth.BlockByNumber(ctx, g.RevokedBlock)
	if err != nil || g.RevokedAt != revBlock.Time || g.RevokedAt == 0 {
		t.Fatalf("revocation time %d, block time %d (%v)", g.RevokedAt, revBlock.Time, err)
	}
	ex, _, _ := st.Executions(vaultAddr, "", store.Page{Limit: 10})
	if len(ex) != 1 || ex[0].Operator != anvilOperator || ex[0].AmountIn != "50000000" || ex[0].AmountOut != "49750" {
		t.Fatalf("executions: %+v", ex)
	}
	calls, _, _ := st.OwnerCalls(vaultAddr, store.Page{Limit: 10})
	if len(calls) != 2 || calls[0].Target != anvilOther || calls[0].Selector != "0x00000000" || calls[0].TxHash != txHash {
		t.Fatalf("owner calls: %+v", calls)
	}

	// The real eth_getLogs topic filter returned the AdapterSet and GrantCreated transactions; the demo's own setup
	// multicall carries no suffix and the ownerExecute is not a settings transaction, so neither is recorded.
	sv, _ := st.Settings(vaultAddr, store.Page{Limit: 10})
	if len(sv.History) != 2 || sv.History[0].TxHash != txA || sv.History[0].Error != settings.CodeBuyNotGranted ||
		sv.History[1].TxHash != txB || sv.History[1].Status != settings.StatusValid {
		t.Fatalf("settings history: %+v", sv.History)
	}
	if cur := sv.Current[settings.FarmhandTrenchDigger]; cur.TxHash != txB || *cur.SettingsHash != settings.Hash(hireDoc) {
		t.Fatalf("current settings: %+v", cur)
	}
	// The runner's check against the same chain and the read API: getToken, the feeds, and the operator's grants.
	readAPI, err := api.New(st, nil)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(readAPI)
	defer srv.Close()
	idx := settings.IndexerClient{BaseURL: srv.URL}
	got, h, err := settings.LoadAndVerify(ctx, settings.EthChain{RPC: rc, Operator: anvilOperator}, idx, vaultAddr,
		settings.FarmhandTrenchDigger)
	if err != nil || h != settings.Hash(hireDoc) || got.TrenchDigger.BuySize != "10" {
		t.Fatalf("LoadAndVerify: %v %s", err, h)
	}
	_, _, err = settings.LoadAndVerify(ctx, settings.EthChain{RPC: rc, Operator: anvilOther}, idx, vaultAddr,
		settings.FarmhandTrenchDigger)
	var ue *settings.UnverifiedError
	if !errors.As(err, &ue) || ue.Reason != settings.CodeBuyNotGranted {
		t.Fatalf("another operator: %v", err)
	}

	// Ingest against the same chain: getGrant on-chain, and the revocation time from the follower.
	grants := ingest.ChainGrants{Caller: ethclient.NewClient(rc)}
	onchain, err := grants.GetGrant(ctx, vaultAddr, big.NewInt(1))
	if err != nil || onchain.Operator != anvilOperator || !onchain.Revoked {
		t.Fatalf("getGrant: %+v %v", onchain, err)
	}
	now := time.Unix(int64(g.RevokedAt)+60, 0)
	ing, err := ingest.New(ingest.Config{ChainID: 31337, ReporterPerMinute: 60, ReporterBurst: 10, GlobalPerMinute: 60,
		GlobalBurst: 10, Now: func() time.Time { return now }}, st, grants, slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)))
	if err != nil {
		t.Fatal(err)
	}
	post := func(path string, v any) string {
		b, _ := json.Marshal(v)
		rec := httptest.NewRecorder()
		ing.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, path, bytes.NewReader(b)))
		var resp struct {
			Code string `json:"code"`
		}
		json.Unmarshal(rec.Body.Bytes(), &resp)
		return resp.Code
	}
	auth, err := report.SignAuthorization(31337, report.Authorization{Vault: vaultAddr, GrantID: big.NewInt(1),
		Operator: anvilOperator, Reporter: indexertest.DevAddress(t, 2), Nonce: 1, ExpiresAt: g.RevokedAt + 3600},
		indexertest.DevKey(t, 1))
	if err != nil {
		t.Fatal(err)
	}
	if code := post(ingest.PathAuthorizations, auth); code != ingest.CodeAccepted {
		t.Fatalf("authorization: %s", code)
	}
	payload := []byte(indexertest.LoadVectors(t).Reports[0].Payload)
	sign := func(seq, issued uint64) report.ReportRequest {
		r, err := report.SignReport(31337, report.Report{Vault: vaultAddr, GrantID: big.NewInt(1), Operator: anvilOperator,
			Reporter: indexertest.DevAddress(t, 2), Sequence: seq, IssuedAt: issued, Kind: report.KindDecision}, payload,
			indexertest.DevKey(t, 2))
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	if code := post(ingest.PathReports, sign(1, g.RevokedAt-1)); code != ingest.CodeAccepted {
		t.Fatalf("report issued before the revocation: %s", code)
	}
	if code := post(ingest.PathReports, sign(2, g.RevokedAt)); code != ingest.CodeGrantRevoked {
		t.Fatalf("report issued at the revocation: %s", code)
	}

	// A deep reorg onto a shorter chain: index more blocks, then revert anvil to a snapshot below the new cursor.
	// The node answers null for the dropped cursor block, and the follower stops instead of retrying.
	var snap hexutil.Big
	if err := rc.CallContext(ctx, &snap, "evm_snapshot"); err != nil {
		t.Fatal(err)
	}
	if err := rc.CallContext(ctx, nil, "anvil_mine", hexutil.Uint64(10)); err != nil {
		t.Fatal(err)
	}
	drain(t, f)
	cur, _ := st.Cursor()
	var reverted bool
	if err := rc.CallContext(ctx, &reverted, "evm_revert", &snap); err != nil || !reverted {
		t.Fatalf("evm_revert: %v %v", reverted, err)
	}
	if head, _ := eth.BlockNumber(ctx); head >= cur.Block {
		t.Fatalf("head %d after the revert, cursor %d", head, cur.Block)
	}
	if _, err := eth.BlockByNumber(ctx, cur.Block); !errors.Is(err, ethereum.NotFound) {
		t.Fatalf("dropped cursor block: %v, want ethereum.NotFound", err)
	}
	if _, err := f.Step(ctx); !errors.Is(err, follow.ErrDeepReorg) {
		t.Fatalf("step after the chain shrank below the cursor: %v", err)
	}
	if c, _ := st.Cursor(); c != cur {
		t.Fatalf("cursor moved from %+v to %+v", cur, c)
	}
}
