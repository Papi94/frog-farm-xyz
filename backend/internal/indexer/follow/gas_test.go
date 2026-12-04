package follow_test

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// A real Hedera testnet trade (testdata/gas-296-*.json, fetched read-only from Hashio and the public mirror node):
// the house operator's Trench Digger buy on vault 0xc27e…1272. The mirror node charged 40520285 tinybar, all of it
// debited from the sender's account 0.0.11718284.
var (
	hTx        = common.HexToHash("0x7abfa48a7f765f382a74e5e6bc3eac7f249f1d2ed0ffa6b157912fecc2cfde1b")
	hBlockHash = common.HexToHash("0xed3fc137b29c10fa1eb4f199cf59020cbdc6a85811eb5cc06d6eb6736073c61b")
	hVault     = common.HexToAddress("0xc27ee903d5dba3bb844a3aa15f303231ed9a1272")
	hOperator  = common.HexToAddress("0x8959ece1cc5b6b330598141d82258e96c45fd05b")
)

const hBlock = 43891195

// fakeReceipts answers eth_getTransactionReceipt from a map of raw JSON results.
type fakeReceipts struct {
	mu      sync.Mutex
	results map[common.Hash]string
	errs    map[common.Hash]error
	calls   int
}

func (f *fakeReceipts) CallContext(_ context.Context, result any, method string, args ...any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if method != "eth_getTransactionReceipt" || len(args) != 1 {
		return errors.New("unexpected call")
	}
	h := args[0].(common.Hash)
	if err := f.errs[h]; err != nil {
		return err
	}
	raw, ok := f.results[h]
	if !ok {
		raw = "null"
	}
	*(result.(*json.RawMessage)) = json.RawMessage(raw)
	return nil
}

func (f *fakeReceipts) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

// fakeMirror serves mirror node paths from a map; a missing path is a 404.
type fakeMirror struct {
	mu    sync.Mutex
	pages map[string]string
	calls int
}

func (m *fakeMirror) set(path, body string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pages[path] = body
}

func (m *fakeMirror) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.calls
}

func (m *fakeMirror) server(t *testing.T) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.mu.Lock()
		defer m.mu.Unlock()
		m.calls++
		body, ok := m.pages[r.URL.RequestURI()]
		if !ok {
			http.Error(w, `{"_status":{"messages":[{"message":"Not found"}]}}`, http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func readTestdata(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// executedStore opens a store on chainID with one vault and one execution per tx, each in its own block from first.
func executedStore(t *testing.T, dir string, chainID uint64, v common.Address, first uint64, blockHashes map[uint64]common.Hash,
	txs ...common.Hash) *store.Store {
	t.Helper()
	st, err := store.Open(dir, store.Meta{ChainID: chainID, Factory: it.Factory, StartBlock: first - 5}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	if _, ok := st.Cursor(); ok {
		return st
	}
	tokenIn, tokenOut := common.Address{0xa1}, common.Address{0xb2}
	logs := []store.RawLog{it.VaultCreated(it.Factory, it.Owner, v, it.At{Block: first - 1, Tx: common.Hash{0xcc}})}
	for i, h := range txs {
		l := it.Executed(t, v, 1, hOperator, tokenIn, tokenOut, 100, it.At{Block: first + uint64(i), Time: 1000, Tx: h})
		if bh, ok := blockHashes[l.Block]; ok {
			l.BlockHash = bh
		}
		logs = append(logs, l)
	}
	to := first + uint64(len(txs)) + 5
	if err := st.CommitChain(store.ChainBatch{From: first - 5, To: to, ToHash: it.BlockHash(to), Logs: logs}, true); err != nil {
		t.Fatal(err)
	}
	return st
}

type clock struct{ now time.Time }

func (c *clock) Now() time.Time { return c.now }

// TestGasHederaMirrorFee: on Hedera the stored fee is the mirror node's debit of the sender, in weibar, not the
// receipt's gasUsed × effectiveGasPrice. A mirror node that has not imported the transaction yet (404) backs off;
// once stored, the fee is never asked for again, also after a restart.
func TestGasHederaMirrorFee(t *testing.T) {
	dir := t.TempDir()
	st := executedStore(t, dir, 296, hVault, hBlock, map[uint64]common.Hash{hBlock: hBlockHash}, hTx)
	rpc := &fakeReceipts{results: map[common.Hash]string{hTx: readTestdata(t, "gas-296-receipt.json")}}
	mirror := &fakeMirror{pages: map[string]string{}}
	srv := mirror.server(t)
	clk := &clock{now: time.Unix(1796330000, 0)}
	g, err := follow.NewGasFetcher(rpc, st, follow.GasConfig{ChainID: 296, Mirror: &follow.HederaFees{BaseURL: srv.URL},
		Now: clk.Now}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// The mirror node lags: 404, nothing stored, backed off.
	if n, err := g.Sync(ctx); n != 0 || err != nil {
		t.Fatalf("lagging sync %d %v", n, err)
	}
	if _, ok := st.TxGasOf(hTx); ok {
		t.Fatal("stored a fee without the mirror node")
	}
	mirror.set("/api/v1/contracts/results/"+strings.ToLower(hTx.Hex()), readTestdata(t, "gas-296-contract-result.json"))
	mirror.set("/api/v1/transactions?timestamp=1796328134.547362104", readTestdata(t, "gas-296-transaction.json"))
	// Within the backoff: no call at all.
	calls := rpc.count()
	clk.now = clk.now.Add(30 * time.Second)
	if n, _ := g.Sync(ctx); n != 0 || rpc.count() != calls {
		t.Fatalf("asked again within the backoff: %d stored, %d calls", n, rpc.count()-calls)
	}
	clk.now = clk.now.Add(time.Minute)
	if n, err := g.Sync(ctx); n != 1 || err != nil {
		t.Fatalf("sync %d %v", n, err)
	}
	f, ok := st.TxGasOf(hTx)
	if !ok || f.Status != store.GasExact || f.Source != store.GasSourceMirror || f.Payer != hOperator ||
		f.FeeWei != "405202850000000000" || f.ChargedTinybar != "40520285" || f.PaidTinybar != "40520285" ||
		f.GasUsed != "239765" || f.EffectiveGasPrice != "1690000000000" {
		t.Fatalf("fact %+v", f)
	}

	// Fetched once: later syncs and a restart ask nothing.
	rpcCalls, mirrorCalls := rpc.count(), mirror.count()
	clk.now = clk.now.Add(24 * time.Hour)
	if n, _ := g.Sync(ctx); n != 0 {
		t.Fatalf("refetched %d", n)
	}
	st.Close()
	st2 := executedStore(t, dir, 296, hVault, hBlock, nil)
	g2, _ := follow.NewGasFetcher(rpc, st2, follow.GasConfig{ChainID: 296, Mirror: &follow.HederaFees{BaseURL: srv.URL}}, nil)
	if n, _ := g2.Sync(ctx); n != 0 || rpc.count() != rpcCalls || mirror.count() != mirrorCalls {
		t.Fatalf("restart refetched: %d stored, %d rpc, %d mirror calls", n, rpc.count()-rpcCalls, mirror.count()-mirrorCalls)
	}
	if f2, ok := st2.TxGasOf(hTx); !ok || f2 != f {
		t.Fatalf("replayed %+v", f2)
	}
}

// TestGasHederaChargedAboveReceipt: when Hedera charges more than gasUsed × price (at least 80% of the gas limit),
// the stored fee is the charged debit; a debit above the charged fee is not trusted.
func TestGasHederaChargedAboveReceipt(t *testing.T) {
	st := executedStore(t, t.TempDir(), 296, hVault, hBlock, map[uint64]common.Hash{hBlock: hBlockHash}, hTx)
	rpc := &fakeReceipts{results: map[common.Hash]string{hTx: readTestdata(t, "gas-296-receipt.json")}}
	mirror := &fakeMirror{pages: map[string]string{}}
	srv := mirror.server(t)
	mirror.set("/api/v1/contracts/results/"+strings.ToLower(hTx.Hex()), readTestdata(t, "gas-296-contract-result.json"))
	tx := strings.NewReplacer(`40520285`, `52988000`, `-40520285`, `-52988000`).Replace(readTestdata(t, "gas-296-transaction.json"))
	mirror.set("/api/v1/transactions?timestamp=1796328134.547362104", tx)
	g, _ := follow.NewGasFetcher(rpc, st, follow.GasConfig{ChainID: 296, Mirror: &follow.HederaFees{BaseURL: srv.URL}}, nil)
	if n, err := g.Sync(context.Background()); n != 1 || err != nil {
		t.Fatalf("sync %d %v", n, err)
	}
	if f, _ := st.TxGasOf(hTx); f.FeeWei != "529880000000000000" || f.PaidTinybar != "52988000" {
		t.Fatalf("fact %+v", f)
	}
}

// TestGasHederaPayerUnresolved: a sender debit larger than the charged fee is a mismatch, asked again
// MismatchTries times and then stored as unavailable with gas-payer-unresolved.
func TestGasHederaPayerUnresolved(t *testing.T) {
	st := executedStore(t, t.TempDir(), 296, hVault, hBlock, map[uint64]common.Hash{hBlock: hBlockHash}, hTx)
	rpc := &fakeReceipts{results: map[common.Hash]string{hTx: readTestdata(t, "gas-296-receipt.json")}}
	mirror := &fakeMirror{pages: map[string]string{}}
	srv := mirror.server(t)
	mirror.set("/api/v1/contracts/results/"+strings.ToLower(hTx.Hex()), readTestdata(t, "gas-296-contract-result.json"))
	tx := strings.Replace(readTestdata(t, "gas-296-transaction.json"), `-40520285`, `-50000000`, 1)
	mirror.set("/api/v1/transactions?timestamp=1796328134.547362104", tx)
	clk := &clock{now: time.Unix(1796330000, 0)}
	g, _ := follow.NewGasFetcher(rpc, st, follow.GasConfig{ChainID: 296, Mirror: &follow.HederaFees{BaseURL: srv.URL},
		MismatchTries: 2, Now: clk.Now}, nil)
	if n, _ := g.Sync(context.Background()); n != 0 {
		t.Fatalf("first mismatch stored %d", n)
	}
	clk.now = clk.now.Add(time.Hour)
	if n, err := g.Sync(context.Background()); n != 1 || err != nil {
		t.Fatalf("second mismatch %d %v", n, err)
	}
	if f, _ := st.TxGasOf(hTx); f.Status != store.GasUnavailable || f.Reason != store.ReasonGasPayerUnresolved ||
		f.FeeWei != "" || f.Payer != hOperator {
		t.Fatalf("fact %+v", f)
	}
}

func receiptJSON(h common.Hash, block uint64, blockHash common.Hash, extra string) string {
	return `{"transactionHash":"` + h.Hex() + `","blockHash":"` + blockHash.Hex() + `","blockNumber":"0x` +
		new(big.Int).SetUint64(block).Text(16) + `","status":"0x1","from":"` + hOperator.Hex() +
		`","type":"0x2","gasUsed":"0x3a895","effectiveGasPrice":"0x5b8d80"` + extra + `}`
}

// TestGasEVMReceipt: on an EVM chain the fee is gasUsed × effectiveGasPrice plus the OP-stack l1Fee. A receipt
// with an operator fee is unsupported, and a receipt from another block is a mismatch; both end unavailable after
// MismatchTries, never as an estimate. A transport error only backs off.
func TestGasEVMReceipt(t *testing.T) {
	v := common.HexToAddress("0x00000000000000000000000000000000000000ee")
	tOK, tL1, tOp, tFork, tDown := common.Hash{1}, common.Hash{2}, common.Hash{3}, common.Hash{4}, common.Hash{5}
	st := executedStore(t, t.TempDir(), 84532, v, 100, nil, tOK, tL1, tOp, tFork, tDown)
	rpc := &fakeReceipts{results: map[common.Hash]string{
		tOK:   receiptJSON(tOK, 100, it.BlockHash(100), ""),
		tL1:   receiptJSON(tL1, 101, it.BlockHash(101), `,"l1Fee":"0x39bcaf13f8e","l1GasUsed":"0x2bd1"`),
		tOp:   receiptJSON(tOp, 102, it.BlockHash(102), `,"operatorFeeScalar":"0x1","operatorFeeConstant":"0x0"`),
		tFork: receiptJSON(tFork, 103, common.Hash{0xff}, ""),
	}, errs: map[common.Hash]error{tDown: errors.New("connection refused")}}
	clk := &clock{now: time.Unix(1796330000, 0)}
	g, err := follow.NewGasFetcher(rpc, st, follow.GasConfig{ChainID: 84532, Now: clk.Now}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < follow.DefaultGasMismatchTries; i++ {
		if _, err := g.Sync(context.Background()); err != nil {
			t.Fatal(err)
		}
		clk.now = clk.now.Add(2 * time.Hour)
	}
	base := new(big.Int).Mul(big.NewInt(0x3a895), big.NewInt(0x5b8d80))
	if f, _ := st.TxGasOf(tOK); f.Status != store.GasExact || f.Source != store.GasSourceReceipt || f.FeeWei != base.String() ||
		f.L1FeeWei != "" || f.Payer != hOperator {
		t.Errorf("plain %+v", f)
	}
	withL1 := new(big.Int).Add(base, big.NewInt(0x39bcaf13f8e))
	if f, _ := st.TxGasOf(tL1); f.FeeWei != withL1.String() || f.L1FeeWei != big.NewInt(0x39bcaf13f8e).String() {
		t.Errorf("l1 %+v", f)
	}
	if f, _ := st.TxGasOf(tOp); f.Status != store.GasUnavailable || f.Reason != store.ReasonGasFeeUnsupported {
		t.Errorf("operator fee %+v", f)
	}
	if f, _ := st.TxGasOf(tFork); f.Status != store.GasUnavailable || f.Reason != store.ReasonGasMismatch {
		t.Errorf("fork %+v", f)
	}
	if _, ok := st.TxGasOf(tDown); ok {
		t.Error("stored a fee for an unreachable RPC")
	}
	if p := st.GasPending(10, nil); len(p) != 1 || p[0].TxHash != tDown {
		t.Errorf("pending %+v", p)
	}
}

// TestGasFetcherNeedsMirrorOnHedera: Hedera without a mirror client is a configuration error.
func TestGasFetcherNeedsMirrorOnHedera(t *testing.T) {
	st := executedStore(t, t.TempDir(), 296, hVault, hBlock, nil)
	if _, err := follow.NewGasFetcher(&fakeReceipts{}, st, follow.GasConfig{ChainID: 296}, nil); err == nil {
		t.Fatal("accepted Hedera without a mirror node")
	}
	if follow.NewHederaFees(84532, "") != nil || follow.NewHederaFees(296, "").BaseURL != "https://testnet.mirrornode.hedera.com" {
		t.Fatal("NewHederaFees defaults")
	}
}
