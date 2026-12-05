package drip

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

// ---------------------------------------------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------------------------------------------

var (
	tUSDC  = common.HexToAddress("0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb")
	tWBTC  = common.HexToAddress("0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1")
	faucet = common.HexToAddress("0xc55a74307c32ba9a4E23b7DAf75536bA09e306cf")
	house  = common.HexToAddress("0x8959eCE1CC5B6B330598141D82258E96c45Fd05b")
	vault  = common.HexToAddress("0xeA9B000000000000000000000000000000Fa57")
	hbar   = new(big.Int).Exp(big.NewInt(10), big.NewInt(18), nil)
)

type fakeChain struct {
	mu        sync.Mutex
	chainID   *big.Int
	signer    types.Signer
	code      map[common.Address][]byte
	balances  map[common.Address]*big.Int
	tokens    map[common.Address]map[common.Address]*big.Int
	nonce     uint64 // the hot wallet's mined nonce
	gasPrice  *big.Int
	sent      []*types.Transaction
	receipts  map[common.Hash]*types.Receipt
	hold      bool // never mine: simulate a dropped transaction
	sendErr   error
	estimates int
	failRead  bool
	revert    map[common.Address]bool // token transfers that revert
	revertAll bool                    // every transaction reverts, native transfers too
	// hideReceipts: mined transactions have no receipt yet (a lagging relay or mirror).
	hideReceipts bool
	// lagNonce, when set, is what the nonce reads return instead of the real mined nonce.
	lagNonce *uint64
	// estimateFailFrom, when non-zero, fails every gas estimate from that call on (1-based).
	estimateFailFrom int
	// codeReads counts CodeAt calls.
	codeReads int
	// priceReads counts SuggestGasPrice calls; onPrice, when set, runs (without the lock) after each one.
	priceReads int
	onPrice    func(n int)
	// receiptReads and nonceReads count TransactionReceipt calls and the hot wallet's NonceAt calls, so a test can
	// synchronise on the worker's progress instead of on wall time.
	receiptReads, nonceReads int
	hot                      common.Address
}

func newFakeChain(hot common.Address) *fakeChain {
	c := &fakeChain{
		chainID: big.NewInt(296), code: map[common.Address][]byte{}, balances: map[common.Address]*big.Int{},
		tokens:   map[common.Address]map[common.Address]*big.Int{tUSDC: {}, tWBTC: {}},
		gasPrice: big.NewInt(1_900_000_000_000), receipts: map[common.Hash]*types.Receipt{}, revert: map[common.Address]bool{},
	}
	c.signer = types.LatestSignerForChainID(c.chainID)
	c.hot = hot
	c.balances[hot] = new(big.Int).Mul(big.NewInt(1000), hbar)
	c.tokens[tUSDC][hot] = big.NewInt(200_000_000_000)
	c.tokens[tWBTC][hot] = big.NewInt(200_000_000)
	for _, a := range []common.Address{tUSDC, tWBTC, faucet, vault} {
		c.code[a] = []byte{0x60, 0x80}
	}
	return c
}

func (c *fakeChain) CodeAt(_ context.Context, a common.Address, _ *big.Int) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.codeReads++
	if c.failRead {
		return nil, errors.New("rpc down")
	}
	return c.code[a], nil
}

func (c *fakeChain) BalanceAt(_ context.Context, a common.Address, _ *big.Int) (*big.Int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if b := c.balances[a]; b != nil {
		return new(big.Int).Set(b), nil
	}
	return new(big.Int), nil
}

func (c *fakeChain) NonceAt(_ context.Context, a common.Address, _ *big.Int) (uint64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if a == c.hot {
		c.nonceReads++ // the worker's mined-nonce reads; admission reads only the recipient's nonce
	}
	if c.lagNonce != nil {
		return *c.lagNonce, nil
	}
	return c.nonce, nil
}

func (c *fakeChain) PendingNonceAt(context.Context, common.Address) (uint64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.lagNonce != nil {
		return *c.lagNonce, nil
	}
	return c.nonce, nil
}

func (c *fakeChain) reads() (receipts, nonces int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.receiptReads, c.nonceReads
}

func (c *fakeChain) SuggestGasPrice(context.Context) (*big.Int, error) {
	c.mu.Lock()
	c.priceReads++
	n, hook, p := c.priceReads, c.onPrice, new(big.Int).Set(c.gasPrice)
	c.mu.Unlock()
	if hook != nil {
		hook(n)
	}
	return p, nil
}

func (c *fakeChain) EstimateGas(_ context.Context, msg ethereum.CallMsg) (uint64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.estimates++
	if c.estimateFailFrom > 0 && c.estimates >= c.estimateFailFrom {
		return 0, errors.New("estimate unavailable")
	}
	if len(msg.Data) == 0 {
		if c.balances[*msg.To] == nil {
			return 697_279, nil // Hedera: a transfer that creates a hollow account
		}
		return 23_970, nil
	}
	return 57_939, nil
}

func (c *fakeChain) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if *msg.To == faucet {
		m, err := faucetABI.MethodById(msg.Data[:4])
		if err != nil {
			return nil, err
		}
		switch m.Name {
		case "tokenA":
			return m.Outputs.Pack(tUSDC)
		case "tokenB":
			return m.Outputs.Pack(tWBTC)
		case "amountA":
			return m.Outputs.Pack(big.NewInt(1_000_000_000))
		default:
			return m.Outputs.Pack(big.NewInt(1_000_000))
		}
	}
	args, err := erc20ABI.Methods["balanceOf"].Inputs.Unpack(msg.Data[4:])
	if err != nil {
		return nil, err
	}
	b := c.tokens[*msg.To][args[0].(common.Address)]
	if b == nil {
		b = new(big.Int)
	}
	return erc20ABI.Methods["balanceOf"].Outputs.Pack(b)
}

func (c *fakeChain) SendTransaction(_ context.Context, tx *types.Transaction) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sent = append(c.sent, tx)
	if c.sendErr != nil {
		return c.sendErr
	}
	if c.hold {
		return nil
	}
	return c.mineLocked(tx)
}

func (c *fakeChain) mineLocked(tx *types.Transaction) error {
	from, err := types.Sender(c.signer, tx)
	if err != nil {
		return err
	}
	if tx.Nonce() != c.nonce {
		return fmt.Errorf("nonce %d, want %d", tx.Nonce(), c.nonce)
	}
	c.nonce++
	status := types.ReceiptStatusSuccessful
	if c.revertAll {
		status = types.ReceiptStatusFailed
	} else if len(tx.Data()) == 0 {
		to := *tx.To()
		if c.balances[to] == nil {
			c.balances[to] = new(big.Int)
		}
		c.balances[to].Add(c.balances[to], tx.Value())
		c.balances[from].Sub(c.balances[from], tx.Value())
	} else if c.revert[*tx.To()] {
		status = types.ReceiptStatusFailed
	} else {
		args, _ := erc20ABI.Methods["transfer"].Inputs.Unpack(tx.Data()[4:])
		to, amt := args[0].(common.Address), args[1].(*big.Int)
		bals := c.tokens[*tx.To()]
		if bals[to] == nil {
			bals[to] = new(big.Int)
		}
		bals[to].Add(bals[to], amt)
		bals[from].Sub(bals[from], amt)
	}
	c.receipts[tx.Hash()] = &types.Receipt{Status: status, GasUsed: tx.Gas() * 8 / 10, BlockNumber: big.NewInt(int64(100 + c.nonce))}
	return nil
}

func (c *fakeChain) TransactionReceipt(_ context.Context, h common.Hash) (*types.Receipt, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.receiptReads++
	if r := c.receipts[h]; r != nil && !c.hideReceipts {
		return r, nil
	}
	return nil, ethereum.NotFound
}

func (c *fakeChain) sentCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.sent)
}

type fakeVerifier struct {
	mu    sync.Mutex
	calls int
	err   error
}

func (v *fakeVerifier) Verify(_ context.Context, token, _ string) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.calls++
	if v.err != nil {
		return v.err
	}
	if token != "good" {
		return fmt.Errorf("%w: invalid-input-response", ErrTurnstileRefused)
	}
	return nil
}

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

// ---------------------------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------------------------

type harness struct {
	t      *testing.T
	dir    string
	cfg    Config
	key    *ecdsa.PrivateKey
	hot    common.Address
	chain  *fakeChain
	ver    *fakeVerifier
	clk    *clock
	svc    *Service
	srv    *httptest.Server
	cancel context.CancelFunc
	done   chan struct{}
	logs   *syncBuffer
	// tune, when set, adjusts the parsed settings (such as request limits) before the service starts.
	tune func(*Settings)
	// signer, when set, wraps the hot wallet signer.
	wrapSigner func(exec.Signer) exec.Signer
	// prepare, when set, adjusts the service (such as its test hooks) before Run starts.
	prepare func(*Service)
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func baseConfig(dir string) Config {
	return Config{
		ChainID: 296, RPCURL: "http://rpc.invalid", Listen: "127.0.0.1:0", StateDir: dir, Enabled: true,
		NativeAmount: "20", NativeStepWei: "10000000000", Faucet: faucet.Hex(),
		Tokens: []TokenConfig{
			{Symbol: "tUSDC", Address: tUSDC.Hex(), Decimals: 6},
			{Symbol: "tWBTC", Address: tWBTC.Hex(), Decimals: 8},
		},
		HourlyCap: "100", DailyCap: "400", MinBalance: "50",
		Refuse:      []string{house.Hex()},
		CORSOrigins: []string{"https://frogfarm.xyz", "https://ui-game-preview.frogfarm.pages.dev"},
		Turnstile:   TurnstileConfig{Required: true, SiteKey: "0x4AAAAAAAtest"}, TrustCloudflareIP: true,
		MaxFeePerGasWei: "4000000000000", ExplorerTxURL: "https://hashscan.io/testnet/transaction/",
		RespondWithinSeconds: 5, DropAfterSeconds: 240, MaxAttempts: 3,
	}
}

func newHarness(t *testing.T, mutate func(*Config)) *harness {
	t.Helper()
	// A throwaway key made for this test run only.
	key, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, dir: t.TempDir(), key: key, hot: crypto.PubkeyToAddress(key.PublicKey), ver: &fakeVerifier{},
		clk: &clock{t: time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)}}
	h.chain = newFakeChain(h.hot)
	h.cfg = baseConfig(h.dir)
	if mutate != nil {
		mutate(&h.cfg)
	}
	h.start()
	return h
}

func (h *harness) start() {
	h.t.Helper()
	set, err := h.cfg.Settings()
	if err != nil {
		h.t.Fatal(err)
	}
	set.PollInterval = 5 * time.Millisecond
	set.ResumeEvery = 20 * time.Millisecond
	// Status is read in tight loops below; TestStatusThrottle covers its limits. POST keeps the shipped defaults.
	set.StatusPerIP, set.StatusGlobal = RateLimit{}, RateLimit{}
	if h.tune != nil {
		h.tune(&set)
	}
	h.logs = &syncBuffer{}
	log := slog.New(slog.NewTextHandler(h.logs, nil))
	var signer exec.Signer = exec.NewKeySigner(h.key, big.NewInt(296))
	if h.wrapSigner != nil {
		signer = h.wrapSigner(signer)
	}
	svc, err := New(context.Background(), set, h.chain, signer, h.ver, log, h.clk.now)
	if err != nil {
		h.t.Fatal(err)
	}
	h.svc = svc
	if h.prepare != nil {
		h.prepare(svc)
	}
	ctx, cancel := context.WithCancel(context.Background())
	h.cancel, h.done = cancel, make(chan struct{})
	go func() { defer close(h.done); svc.Run(ctx) }()
	h.srv = httptest.NewServer(svc.Handler())
	h.t.Cleanup(h.stop)
}

func (h *harness) stop() {
	if h.srv == nil {
		return
	}
	h.srv.Close()
	h.cancel()
	<-h.done
	h.svc.Close()
	h.srv = nil
}

func (h *harness) restart() {
	h.stop()
	h.start()
}

type resp struct {
	code int
	hdr  http.Header
	body map[string]any
	raw  string
}

func (h *harness) do(method, path, body string, hdrs map[string]string) resp {
	h.t.Helper()
	req, err := http.NewRequest(method, h.srv.URL+path, strings.NewReader(body))
	if err != nil {
		h.t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range hdrs {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	out := resp{code: res.StatusCode, hdr: res.Header, raw: string(b)}
	_ = json.Unmarshal(b, &out.body)
	return out
}

func (h *harness) drip(addr, token, ip string, extra ...string) resp {
	h.t.Helper()
	body := fmt.Sprintf(`{"address":%q,"turnstileToken":%q`, addr, token)
	if len(extra) > 0 {
		body += fmt.Sprintf(`,"idempotencyKey":%q`, extra[0])
	}
	body += "}"
	return h.do("POST", PathDrip, body, map[string]string{"CF-Connecting-IP": ip})
}

func freshAddr(t *testing.T) common.Address {
	t.Helper()
	k, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	return crypto.PubkeyToAddress(k.PublicKey)
}

func wantErr(t *testing.T, r resp, code int, errCode string) {
	t.Helper()
	if r.code != code || r.body["error"] != errCode {
		t.Fatalf("got %d %s, want %d %s", r.code, r.raw, code, errCode)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------------------

func TestDripPaysAllThreeOnce(t *testing.T) {
	h := newHarness(t, nil)
	to := freshAddr(t)
	r := h.drip(to.Hex(), "good", "203.0.113.7")
	if r.code != 200 {
		t.Fatalf("got %d %s", r.code, r.raw)
	}
	if r.body["status"] != StatusConfirmed || r.body["newAccount"] != true {
		t.Fatalf("body %s", r.raw)
	}
	tr := r.body["transfers"].([]any)
	if len(tr) != 3 {
		t.Fatalf("transfers %v", tr)
	}
	for i, want := range []struct{ asset, amount string }{{"HBAR", "20"}, {"tUSDC", "1000"}, {"tWBTC", "0.01"}} {
		m := tr[i].(map[string]any)
		if m["asset"] != want.asset || m["amount"] != want.amount || m["status"] != LegConfirmed {
			t.Fatalf("transfer %d = %v", i, m)
		}
		if !strings.HasPrefix(m["hashscanUrl"].(string), "https://hashscan.io/testnet/transaction/0x") {
			t.Fatalf("link %v", m["hashscanUrl"])
		}
	}
	c := h.chain
	if c.balances[to].Cmp(new(big.Int).Mul(big.NewInt(20), hbar)) != 0 || c.tokens[tUSDC][to].Int64() != 1_000_000_000 || c.tokens[tWBTC][to].Int64() != 1_000_000 {
		t.Fatalf("balances: %s %s %s", c.balances[to], c.tokens[tUSDC][to], c.tokens[tWBTC][to])
	}
	for i, tx := range c.sent {
		if tx.Nonce() != uint64(i) || tx.Type() != types.LegacyTxType || tx.ChainId().Int64() != 296 {
			t.Fatalf("tx %d nonce %d type %d", i, tx.Nonce(), tx.Type())
		}
	}
	// The hollow account creation gas is covered: estimate plus the 20% buffer.
	if c.sent[0].Gas() != 697_279+697_279/5 {
		t.Fatalf("native gas %d", c.sent[0].Gas())
	}
	if !strings.Contains(h.logs.String(), "drip finished") || !strings.Contains(h.logs.String(), to.Hex()) {
		t.Fatalf("no drip log: %s", h.logs.String())
	}
}

func TestAddressCooldownPersistsAcrossRestart(t *testing.T) {
	h := newHarness(t, nil)
	to := freshAddr(t)
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 200 {
		t.Fatalf("first: %d %s", r.code, r.raw)
	}
	// Same address, another IP, lower-case form.
	r := h.drip(strings.ToLower(to.Hex()), "good", "198.51.100.9")
	wantErr(t, r, 429, "address-cooldown")
	if r.hdr.Get("Retry-After") != "86400" || r.body["drip"] == nil || r.body["nextEligibleAt"] != "2026-12-06T12:00:00Z" {
		t.Fatalf("refusal %v %s", r.hdr, r.raw)
	}
	h.restart()
	wantErr(t, h.drip(to.Hex(), "good", "198.51.100.10"), 429, "address-cooldown")
	if n := h.chain.sentCount(); n != 3 {
		t.Fatalf("sent %d transactions, want 3", n)
	}
	h.clk.add(24*time.Hour + time.Second)
	if r := h.drip(to.Hex(), "good", "198.51.100.11"); r.code != 200 {
		t.Fatalf("after cooldown: %d %s", r.code, r.raw)
	}
}

// TestNetworkLimit: the per-network limit is looser than the per-wallet one. One connection (an office or VPN) gets up
// to ipMaxClaims drips a day, each to a different wallet; the next is ip-cooldown, with the next eligible time when its
// oldest drip leaves the window. It survives a restart, groups IPv6 by /64, and never stores the raw IP.
func TestNetworkLimit(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.HourlyCap, c.DailyCap, c.MinBalance = "1000", "1000", "1" })
	if h.svc.cfg.IPMaxClaims != DefaultIPMaxClaims || DefaultIPMaxClaims != 5 {
		t.Fatalf("ipMaxClaims default %d", h.svc.cfg.IPMaxClaims)
	}
	first := h.clk.now()
	for i := 0; i < DefaultIPMaxClaims; i++ {
		if r := h.drip(freshAddr(t).Hex(), "good", "203.0.113.7"); r.code != 200 {
			t.Fatalf("claim %d from one network: %d %s", i+1, r.code, r.raw)
		}
		h.clk.add(time.Minute)
	}
	r := h.drip(freshAddr(t).Hex(), "good", "203.0.113.7")
	wantErr(t, r, 429, "ip-cooldown")
	if msg, _ := r.body["message"].(string); !strings.Contains(msg, "too many claims from this network today") {
		t.Fatalf("message %q", msg)
	}
	if next, _ := r.body["nextEligibleAt"].(string); next != first.Add(24*time.Hour).UTC().Format(time.RFC3339) {
		t.Fatalf("nextEligibleAt %q, want the first drip plus 24 h", next)
	}
	// Another network is not affected.
	if r := h.drip(freshAddr(t).Hex(), "good", "203.0.113.8"); r.code != 200 {
		t.Fatalf("other network: %d %s", r.code, r.raw)
	}
	h.restart()
	wantErr(t, h.drip(freshAddr(t).Hex(), "good", "203.0.113.7"), 429, "ip-cooldown")
	// When the first drip leaves the window, one more claim fits.
	h.clk.add(first.Add(24*time.Hour + time.Second).Sub(h.clk.now()))
	if r := h.drip(freshAddr(t).Hex(), "good", "203.0.113.7"); r.code != 200 {
		t.Fatalf("after the oldest drip left the window: %d %s", r.code, r.raw)
	}
	wantErr(t, h.drip(freshAddr(t).Hex(), "good", "203.0.113.7"), 429, "ip-cooldown")
	// The raw IP is never stored.
	b, _ := os.ReadFile(filepath.Join(h.dir, logName))
	if bytes.Contains(b, []byte("203.0.113.7")) {
		t.Fatal("raw IP in the drip log")
	}
}

// TestNetworkLimitConfig: ipMaxClaims 1 is the old one-per-connection rule, IPv6 counts per /64, and an
// out-of-range value is refused.
func TestNetworkLimitConfig(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.IPMaxClaims = 1 })
	if r := h.drip(freshAddr(t).Hex(), "good", "2001:db8:1:2::1"); r.code != 200 {
		t.Fatalf("v6: %d %s", r.code, r.raw)
	}
	wantErr(t, h.drip(freshAddr(t).Hex(), "good", "2001:db8:1:2:ffff::9"), 429, "ip-cooldown")
	b, _ := os.ReadFile(filepath.Join(h.dir, logName))
	if bytes.Contains(b, []byte("2001:db8")) {
		t.Fatal("raw IP in the drip log")
	}
	for _, n := range []int{-1, MaxIPMaxClaims + 1} {
		c := baseConfig(t.TempDir())
		c.IPMaxClaims = n
		if _, err := c.Settings(); err == nil || !strings.Contains(err.Error(), "ipMaxClaims") {
			t.Errorf("ipMaxClaims %d: %v", n, err)
		}
	}
}

// TestWalletLimitIsPrimary: a wallet gets one drip a day whatever network it asks from, and the refusal says the
// wallet limit hit.
func TestWalletLimitIsPrimary(t *testing.T) {
	h := newHarness(t, nil)
	to := freshAddr(t).Hex()
	if r := h.drip(to, "good", "203.0.113.7"); r.code != 200 {
		t.Fatalf("first: %d %s", r.code, r.raw)
	}
	for _, ip := range []string{"203.0.113.7", "198.51.100.20"} {
		r := h.drip(to, "good", ip)
		wantErr(t, r, 429, "address-cooldown")
		if msg, _ := r.body["message"].(string); !strings.Contains(msg, "this wallet already received test funds today") {
			t.Fatalf("message %q", msg)
		}
	}
	h.restart()
	wantErr(t, h.drip(to, "good", "198.51.100.21"), 429, "address-cooldown")
}

func TestIgnoresSpoofedIPHeaderWhenNotTrusted(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.TrustCloudflareIP = false; c.IPMaxClaims = 1 })
	if r := h.drip(freshAddr(t).Hex(), "good", "203.0.113.7"); r.code != 200 {
		t.Fatalf("first: %d %s", r.code, r.raw)
	}
	// Every test request comes from 127.0.0.1; a forged header does not make it a new client.
	wantErr(t, h.drip(freshAddr(t).Hex(), "good", "203.0.113.8"), 429, "ip-cooldown")
}

func TestCaps(t *testing.T) {
	// Each drip to an existing account reserves 20 HBAR plus gas (about 0.37 HBAR at 1900 gwei).
	h := newHarness(t, func(c *Config) { c.HourlyCap = "41"; c.DailyCap = "62" })
	dripN := func(i int) resp {
		to := freshAddr(t)
		h.chain.mu.Lock()
		h.chain.balances[to] = big.NewInt(1) // existing account: no hollow creation gas
		h.chain.mu.Unlock()
		return h.drip(to.Hex(), "good", fmt.Sprintf("203.0.113.%d", i))
	}
	for i := 1; i <= 2; i++ {
		if r := dripN(i); r.code != 200 {
			t.Fatalf("drip %d: %d %s", i, r.code, r.raw)
		}
	}
	r := dripN(3)
	wantErr(t, r, 429, "cap-reached")
	if r.hdr.Get("Retry-After") != "3600" || !strings.Contains(r.raw, "hourly") {
		t.Fatalf("hourly refusal %v %s", r.hdr, r.raw)
	}
	h.clk.add(time.Hour)
	if r := dripN(4); r.code != 200 {
		t.Fatalf("drip 4: %d %s", r.code, r.raw)
	}
	h.restart()
	h.clk.add(time.Hour)
	r = dripN(5)
	wantErr(t, r, 429, "cap-reached")
	if !strings.Contains(r.raw, "daily") {
		t.Fatalf("daily refusal %s", r.raw)
	}
	if n := h.chain.sentCount(); n != 9 {
		t.Fatalf("sent %d, want 9", n)
	}
}

func TestRefusals(t *testing.T) {
	h := newHarness(t, nil)
	cases := []struct {
		addr       string
		code       int
		errCode    string
		turnstiled bool
	}{
		{"0x123", 400, "invalid-address", false},
		{"8959eCE1CC5B6B330598141D82258E96c45Fd05b", 400, "invalid-address", false},
		{"0x8959ECE1CC5B6B330598141D82258E96c45Fd05b", 400, "invalid-address", false}, // bad checksum
		{house.Hex(), 403, "refused-address", false},
		{strings.ToLower(house.Hex()), 403, "refused-address", false},
		{h.hot.Hex(), 403, "refused-address", false},
		{tUSDC.Hex(), 403, "refused-address", false},
		{faucet.Hex(), 403, "refused-address", false},
		{"0x0000000000000000000000000000000000000000", 403, "refused-address", false},
		{"0x0000000000000000000000000000000000000167", 403, "refused-address", false}, // HTS precompile
		{vault.Hex(), 403, "contract-address", true},
	}
	for _, c := range cases {
		before := h.ver.calls
		wantErr(t, h.drip(c.addr, "good", "203.0.113.50"), c.code, c.errCode)
		if got := h.ver.calls > before; got != c.turnstiled {
			t.Fatalf("%s: turnstile called %v", c.addr, got)
		}
	}
	if n := h.chain.sentCount(); n != 0 {
		t.Fatalf("sent %d", n)
	}
	// A long-zero address above the reserved range is a normal account.
	if r := h.drip("0x0000000000000000000000000000000000b2e8e0", "good", "203.0.113.51"); r.code != 200 {
		t.Fatalf("long-zero account: %d %s", r.code, r.raw)
	}
}

func TestTurnstileFailures(t *testing.T) {
	h := newHarness(t, nil)
	to := freshAddr(t)
	wantErr(t, h.drip(to.Hex(), "bad-token", "203.0.113.7"), 403, "turnstile-failed")
	wantErr(t, h.drip(to.Hex(), "", "203.0.113.7"), 403, "turnstile-failed")
	h.ver.err = errors.New("network down")
	wantErr(t, h.drip(to.Hex(), "good", "203.0.113.7"), 503, "turnstile-unavailable")
	if n := h.chain.sentCount(); n != 0 {
		t.Fatalf("sent %d", n)
	}
	// None of these count toward the cooldowns.
	h.ver.err = nil
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 200 {
		t.Fatalf("after failures: %d %s", r.code, r.raw)
	}
}

func TestTurnstileSiteverify(t *testing.T) {
	var got []string
	cf := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		got = append(got, r.Form.Get("secret")+"|"+r.Form.Get("response")+"|"+r.Form.Get("remoteip"))
		switch r.Form.Get("response") {
		case "ok":
			fmt.Fprint(w, `{"success":true,"hostname":"frogfarm.xyz","action":"drip"}`)
		case "other-host":
			fmt.Fprint(w, `{"success":true,"hostname":"evil.example","action":"drip"}`)
		case "other-action":
			fmt.Fprint(w, `{"success":true,"hostname":"frogfarm.xyz","action":"login"}`)
		case "500":
			w.WriteHeader(500)
		default:
			fmt.Fprint(w, `{"success":false,"error-codes":["timeout-or-duplicate"]}`)
		}
	}))
	defer cf.Close()
	// The well-known Turnstile test secret, not a real one.
	v := NewTurnstile(redact.NewSecret("1x0000000000000000000000000000000AA"), TurnstileConfig{VerifyURL: cf.URL, Hostnames: []string{"frogfarm.xyz"}, Action: "drip"})
	ctx := context.Background()
	if err := v.Verify(ctx, "ok", "203.0.113.7"); err != nil {
		t.Fatal(err)
	}
	for _, tok := range []string{"used", "other-host", "other-action", ""} {
		if err := v.Verify(ctx, tok, ""); !errors.Is(err, ErrTurnstileRefused) {
			t.Fatalf("%q: %v", tok, err)
		}
	}
	if err := v.Verify(ctx, "500", ""); err == nil || errors.Is(err, ErrTurnstileRefused) {
		t.Fatalf("500: %v", err)
	}
	if got[0] != "1x0000000000000000000000000000000AA|ok|203.0.113.7" {
		t.Fatalf("form %v", got[0])
	}
}

func TestKillSwitches(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.Enabled = false })
	wantErr(t, h.drip(freshAddr(t).Hex(), "good", "203.0.113.7"), 503, "disabled")
	st := h.do("GET", PathStatus, "", nil)
	if st.body["enabled"] != false || st.body["reason"] != "disabled" {
		t.Fatalf("status %s", st.raw)
	}

	pause := filepath.Join(t.TempDir(), "drip.pause")
	h2 := newHarness(t, func(c *Config) { c.PauseFile = pause })
	if err := os.WriteFile(pause, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	wantErr(t, h2.drip(freshAddr(t).Hex(), "good", "203.0.113.7"), 503, "paused")
	os.Remove(pause)
	if r := h2.drip(freshAddr(t).Hex(), "good", "203.0.113.7"); r.code != 200 {
		t.Fatalf("unpaused: %d %s", r.code, r.raw)
	}

	// A pause file that cannot be checked counts as present.
	locked := filepath.Join(t.TempDir(), "locked")
	if err := os.Mkdir(locked, 0o700); err != nil {
		t.Fatal(err)
	}
	h5 := newHarness(t, func(c *Config) { c.PauseFile = filepath.Join(locked, "pause") })
	if err := os.Chmod(locked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(locked, 0o700) })
	if os.Geteuid() != 0 {
		wantErr(t, h5.drip(freshAddr(t).Hex(), "good", "203.0.113.7"), 503, "paused")
	}

	// Balance floor: 1000 HBAR, floor 990: one 20 HBAR drip would cross it.
	h3 := newHarness(t, func(c *Config) { c.MinBalance = "990" })
	wantErr(t, h3.drip(freshAddr(t).Hex(), "good", "203.0.113.7"), 503, "low-balance")
	if st := h3.do("GET", PathStatus, "", nil); st.body["enabled"] != false || st.body["reason"] != "low-balance" {
		t.Fatalf("status %s", st.raw)
	}

	h4 := newHarness(t, nil)
	h4.chain.tokens[tWBTC][h4.hot] = big.NewInt(999_999)
	wantErr(t, h4.drip(freshAddr(t).Hex(), "good", "203.0.113.7"), 503, "pool-empty")
	for _, hh := range []*harness{h, h2, h3, h4} {
		if n := hh.chain.sentCount(); hh != h2 && n != 0 {
			t.Fatalf("sent %d", n)
		}
	}
}

func TestIdempotentReplay(t *testing.T) {
	h := newHarness(t, nil)
	to := freshAddr(t)
	retryID := "4b1c0b1e-8d2a-4f0e-9a51-3c2f0e1d7a66"
	first := h.drip(to.Hex(), "good", "203.0.113.7", retryID)
	if first.code != 200 {
		t.Fatalf("first %d %s", first.code, first.raw)
	}
	// A retry with the same key (and a used Turnstile token) returns the same drip and sends nothing.
	calls := h.ver.calls
	again := h.drip(to.Hex(), "spent-token", "203.0.113.7", retryID)
	if again.code != 200 || again.body["id"] != first.body["id"] || again.hdr.Get("Idempotent-Replay") != "true" || h.ver.calls != calls {
		t.Fatalf("replay %d %s", again.code, again.raw)
	}
	wantErr(t, h.drip(freshAddr(t).Hex(), "good", "203.0.113.8", retryID), 409, "idempotency-mismatch")
	h.restart()
	if again := h.drip(to.Hex(), "x", "203.0.113.7", retryID); again.code != 200 || again.body["id"] != first.body["id"] {
		t.Fatalf("replay after restart %d %s", again.code, again.raw)
	}
	if n := h.chain.sentCount(); n != 3 {
		t.Fatalf("sent %d", n)
	}
}

func TestConcurrentRequestsPayOnce(t *testing.T) {
	h := newHarness(t, nil)
	to := freshAddr(t)
	var wg sync.WaitGroup
	codes := make([]int, 8)
	for i := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = h.drip(to.Hex(), "good", fmt.Sprintf("203.0.113.%d", 10+i)).code
		}()
	}
	wg.Wait()
	ok := 0
	for _, c := range codes {
		if c == 200 {
			ok++
		} else if c != 429 {
			t.Fatalf("code %d", c)
		}
	}
	if ok != 1 || h.chain.sentCount() != 3 {
		t.Fatalf("ok=%d sent=%d", ok, h.chain.sentCount())
	}
}

func TestConcurrentAddressesSerializeNonces(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.HourlyCap = "1000"; c.DailyCap = "1000"; c.MinBalance = "1" })
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if r := h.drip(freshAddr(t).Hex(), "good", fmt.Sprintf("203.0.113.%d", 10+i)); r.code != 200 {
				t.Errorf("drip %d: %d %s", i, r.code, r.raw)
			}
		}()
	}
	wg.Wait()
	for i, tx := range h.chain.sent {
		if tx.Nonce() != uint64(i) {
			t.Fatalf("tx %d has nonce %d", i, tx.Nonce())
		}
	}
	if len(h.chain.sent) != 18 {
		t.Fatalf("sent %d", len(h.chain.sent))
	}
}

func TestRestartWaitsForRecordedTransaction(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.RespondWithinSeconds = 1 })
	h.chain.hold = true // the node accepts but nothing is mined yet
	to := freshAddr(t)
	r := h.drip(to.Hex(), "good", "203.0.113.7")
	if r.code != 202 || r.body["status"] != StatusPending {
		t.Fatalf("pending: %d %s", r.code, r.raw)
	}
	h.stop()
	// While down, the network mines the recorded transaction.
	h.chain.mu.Lock()
	first := h.chain.sent[0]
	h.chain.hold = false
	if err := h.chain.mineLocked(first); err != nil {
		t.Fatal(err)
	}
	h.chain.mu.Unlock()
	h.start()
	waitFor(t, func() bool { return h.status(to)["lastDrip"].(map[string]any)["status"] == StatusConfirmed })
	// The native transfer was never signed again: one native transaction, then the two tokens.
	if n := h.chain.sentCount(); n != 3 {
		t.Fatalf("sent %d", n)
	}
	if h.chain.balances[to].Cmp(new(big.Int).Mul(big.NewInt(20), hbar)) != 0 {
		t.Fatalf("paid %s", h.chain.balances[to])
	}
	wantErr(t, h.drip(to.Hex(), "good", "203.0.113.8"), 429, "address-cooldown")
}

func TestDroppedTransactionIsSignedAgainOnce(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.RespondWithinSeconds = 1; c.DropAfterSeconds = 240 })
	h.chain.hold = true
	h.chain.sendErr = errors.New("relay timeout")
	to := freshAddr(t)
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 202 {
		t.Fatalf("pending: %d %s", r.code, r.raw)
	}
	time.Sleep(50 * time.Millisecond)
	if n := h.chain.sentCount(); n != 1 {
		t.Fatalf("re-sent before the drop window: %d", n)
	}
	h.chain.mu.Lock()
	h.chain.hold, h.chain.sendErr = false, nil
	h.chain.mu.Unlock()
	h.clk.add(241 * time.Second)
	waitFor(t, func() bool { return h.status(to)["lastDrip"].(map[string]any)["status"] == StatusConfirmed })
	if n := h.chain.sentCount(); n != 4 {
		t.Fatalf("sent %d, want 4 (dropped native + 3)", n)
	}
	// The dropped transaction and its replacement share the nonce: at most one could ever execute.
	if h.chain.sent[0].Nonce() != h.chain.sent[1].Nonce() {
		t.Fatalf("nonces %d %d", h.chain.sent[0].Nonce(), h.chain.sent[1].Nonce())
	}
	if h.chain.balances[to].Cmp(new(big.Int).Mul(big.NewInt(20), hbar)) != 0 {
		t.Fatalf("paid %s", h.chain.balances[to])
	}
}

// A drip none of whose transfers was ever broadcast is failed: it paid nothing and does not count.
func TestFailedDripDoesNotCount(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxAttempts = 1 })
	h.chain.estimateFailFrom = 4 // admission's three estimates pass; every worker estimate fails
	to := freshAddr(t)
	r := h.drip(to.Hex(), "good", "203.0.113.7")
	wantErr(t, r, 502, "drip-failed")
	if h.chain.sentCount() != 0 {
		t.Fatal("broadcast something")
	}
	h.chain.set(func() { h.chain.estimateFailFrom = 0 })
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 200 {
		t.Fatalf("retry after failure: %d %s", r.code, r.raw)
	}
}

// Transfers that were broadcast but never seen executing, through the whole attempt budget, are unknown (possibly
// paid), never failed: the drip counts toward the cooldown and is replayed, so lagging reads cannot cause a second
// payment. When the receipt finally shows, the reconciler records it.
func TestLaggingReadsForWholeBudgetNeverRepay(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.RespondWithinSeconds = 1 })
	h.chain.hold = true
	to := freshAddr(t)
	retryID := "lag-0001-abcdef"
	first := h.drip(to.Hex(), "good", "203.0.113.7", retryID)
	if first.code != 202 {
		t.Fatalf("pending: %d %s", first.code, first.raw)
	}
	zero := uint64(0)
	h.chain.set(func() {
		// The native transfer executes, but no read shows it.
		h.chain.hold, h.chain.hideReceipts, h.chain.lagNonce = false, true, &zero
		_ = h.chain.mineLocked(h.chain.sent[0])
	})
	waitFor(t, func() bool {
		h.clk.add(241 * time.Second)
		return h.lastStatus(to) == StatusUnknown
	})
	for _, tx := range h.chain.nativeSent() {
		if tx.Nonce() != 0 {
			t.Fatalf("native transfer re-signed at nonce %d", tx.Nonce())
		}
	}
	if n := len(h.chain.nativeSent()); n != 3 {
		t.Fatalf("native signatures %d, want maxAttempts 3", n)
	}
	wantErr(t, h.drip(to.Hex(), "good", "203.0.113.8"), 429, "address-cooldown")
	again := h.drip(to.Hex(), "x", "203.0.113.7", retryID)
	if again.code != 502 || again.body["error"] != "drip-unknown" {
		t.Fatalf("replay: %d %s", again.code, again.raw)
	}
	// Every signature of the unknown transfer is exposed with its link, and txHash is the latest one.
	// An identical re-signature at the same nonce is byte-identical (deterministic ECDSA), so it has the same hash:
	// the list holds each distinct signed hash once, oldest first.
	native := again.body["drip"].(map[string]any)["transfers"].([]any)[0].(map[string]any)
	signed, _ := native["signed"].([]any)
	var sentHashes []string
	seen := map[string]bool{}
	for _, tx := range h.chain.nativeSent() {
		if hx := tx.Hash().Hex(); !seen[hx] {
			seen[hx] = true
			sentHashes = append(sentHashes, hx)
		}
	}
	if native["status"] != LegUnknown || len(signed) != len(sentHashes) || len(sentHashes) < 2 {
		t.Fatalf("unknown transfer view %v (distinct signed hashes %d)", native, len(sentHashes))
	}
	for i, sg := range signed {
		m := sg.(map[string]any)
		if m["txHash"] != sentHashes[i] || m["hashscanUrl"] != "https://hashscan.io/testnet/transaction/"+sentHashes[i] {
			t.Fatalf("signed[%d] = %v, want %s", i, m, sentHashes[i])
		}
	}
	last := sentHashes[len(sentHashes)-1]
	if native["txHash"] != last || native["hashscanUrl"] != "https://hashscan.io/testnet/transaction/"+last {
		t.Fatalf("txHash %v, want the latest signature %s", native["txHash"], last)
	}
	sent := h.chain.sentCount()
	h.chain.set(func() { h.chain.hideReceipts, h.chain.lagNonce = false, nil })
	waitFor(t, func() bool { return h.lastStatus(to) == StatusPartial })
	d := h.status(to)["lastDrip"].(map[string]any)
	if tr := d["transfers"].([]any)[0].(map[string]any); tr["status"] != LegConfirmed || tr["txHash"] != h.chain.sent[0].Hash().Hex() || len(tr["signed"].([]any)) != len(sentHashes) {
		t.Fatalf("reconciled native %v", tr)
	}
	h.chain.mu.Lock()
	paid := new(big.Int).Set(h.chain.balances[to])
	h.chain.mu.Unlock()
	if paid.Cmp(new(big.Int).Mul(big.NewInt(20), hbar)) != 0 || h.chain.sentCount() != sent {
		t.Fatalf("paid %s, sent %d -> %d", paid, sent, h.chain.sentCount())
	}
}

func TestRevertedTokenIsPartial(t *testing.T) {
	h := newHarness(t, nil)
	h.chain.revert[tWBTC] = true
	to := freshAddr(t)
	r := h.drip(to.Hex(), "good", "203.0.113.7")
	if r.code != 200 || r.body["status"] != StatusPartial {
		t.Fatalf("%d %s", r.code, r.raw)
	}
	wantErr(t, h.drip(to.Hex(), "good", "203.0.113.8"), 429, "address-cooldown")
}

func TestStatus(t *testing.T) {
	h := newHarness(t, nil)
	st := h.do("GET", PathStatus, "", nil)
	if st.code != 200 || st.body["enabled"] != true || st.body["turnstileSiteKey"] != "0x4AAAAAAAtest" || st.body["cooldownSeconds"].(float64) != 86400 {
		t.Fatalf("%s", st.raw)
	}
	am := st.body["amounts"].([]any)
	if len(am) != 3 || am[1].(map[string]any)["amount"] != "1000" || am[2].(map[string]any)["rawAmount"] != "1000000" {
		t.Fatalf("amounts %v", am)
	}
	to := freshAddr(t)
	if s := h.status(to); s["eligible"] != true {
		t.Fatalf("%v", s)
	}
	h.drip(to.Hex(), "good", "203.0.113.7")
	s := h.status(to)
	if s["eligible"] != false || s["eligibleReason"] != "address-cooldown" || s["nextEligibleAt"] != "2026-12-06T12:00:00Z" || s["lastDrip"] == nil {
		t.Fatalf("%v", s)
	}
	if s := h.status(vault); s["eligible"] != false || s["eligibleReason"] != "contract-address" {
		t.Fatalf("%v", s)
	}
	wantErr(t, h.do("GET", PathStatus+"?address=0xnope", "", nil), 400, "invalid-address")
}

func TestHTTPSurface(t *testing.T) {
	h := newHarness(t, nil)
	good := map[string]string{"Origin": "https://frogfarm.xyz", "Access-Control-Request-Method": "POST"}
	r := h.do("OPTIONS", PathDrip, "", good)
	if r.code != 204 || r.hdr.Get("Access-Control-Allow-Origin") != "https://frogfarm.xyz" || r.hdr.Get("Access-Control-Allow-Methods") != "POST" {
		t.Fatalf("preflight %d %v", r.code, r.hdr)
	}
	wantErr(t, h.do("OPTIONS", PathDrip, "", map[string]string{"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"}), 403, "cors-not-allowed")
	wantErr(t, h.do("POST", PathDrip, `{"address":"`+freshAddr(t).Hex()+`","turnstileToken":"good"}`, map[string]string{"Origin": "https://evil.example"}), 403, "cors-not-allowed")
	wantErr(t, h.do("GET", PathDrip, "", nil), 405, "method-not-allowed")
	wantErr(t, h.do("POST", PathStatus, "{}", nil), 405, "method-not-allowed")
	wantErr(t, h.do("GET", "/v1/other", "", nil), 404, "not-found")
	wantErr(t, h.do("POST", PathDrip, `{"address":"0x1","turnstileToken":"good","extra":1}`, nil), 400, "bad-request")
	wantErr(t, h.do("POST", PathDrip, strings.Repeat(" ", maxBody+1)+"{}", nil), 400, "bad-request")
	st := h.do("GET", PathStatus, "", map[string]string{"Origin": "https://ui-game-preview.frogfarm.pages.dev"})
	if st.hdr.Get("Access-Control-Allow-Origin") != "https://ui-game-preview.frogfarm.pages.dev" || st.hdr.Get("Cache-Control") != "no-store" {
		t.Fatalf("status headers %v", st.hdr)
	}
}

func TestConfigRefusesMainnetAndMissingFeeCap(t *testing.T) {
	c := baseConfig(t.TempDir())
	c.ChainID = 295
	if _, err := c.Settings(); err == nil {
		t.Fatal("accepted Hedera mainnet")
	}
	c = baseConfig(t.TempDir())
	c.MaxFeePerGasWei = ""
	if _, err := c.Settings(); err == nil {
		t.Fatal("accepted no fee cap")
	}
	c = baseConfig(t.TempDir())
	c.DropAfterSeconds = 200
	if _, err := c.Settings(); err == nil {
		t.Fatal("accepted a drop window inside Hedera's validity window plus margin")
	}
	c.DropAfterSeconds = 210
	if _, err := c.Settings(); err != nil {
		t.Fatal(err)
	}
	c = baseConfig(t.TempDir())
	c.NativeAmount = "0.000000000000000001"
	if _, err := c.Settings(); err == nil {
		t.Fatal("accepted a sub-tinybar amount")
	}
}

func TestStoreDropsTornLastLine(t *testing.T) {
	h := newHarness(t, nil)
	to := freshAddr(t)
	h.drip(to.Hex(), "good", "203.0.113.7")
	h.stop()
	f, err := os.OpenFile(filepath.Join(h.dir, logName), os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	f.WriteString(`{"id":"drip_x","addr`)
	f.Close()
	h.start()
	wantErr(t, h.drip(to.Hex(), "good", "203.0.113.8"), 429, "address-cooldown")
}

func (h *harness) status(a common.Address) map[string]any {
	h.t.Helper()
	return h.do("GET", PathStatus+"?address="+a.Hex(), "", nil).body
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	// Only an upper bound on waiting for the worker; generous so heavy parallel -race runs cannot time out.
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("condition not reached")
}

func TestShippedConfigLoads(t *testing.T) {
	s, err := LoadConfig("../../config/drip.hedera-testnet.json")
	if err != nil {
		t.Fatal(err)
	}
	if s.ChainID != 296 || s.NativeAmount.Cmp(new(big.Int).Mul(big.NewInt(20), hbar)) != 0 || !s.Turnstile.Required || !s.TrustCFIP ||
		s.DailyCap.Cmp(new(big.Int).Mul(big.NewInt(400), hbar)) != 0 || !s.Refuse[house] || !s.Refuse[faucet] || !s.Refuse[tUSDC] {
		t.Fatalf("%+v", s)
	}
	if strings.HasPrefix(s.Listen, "0.0.0.0") || !strings.HasPrefix(s.Listen, "127.0.0.1:") {
		t.Fatal("the shipped config must listen on loopback")
	}
}

func (c *fakeChain) set(f func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	f()
}

func (h *harness) lastStatus(a common.Address) string {
	d, _ := h.status(a)["lastDrip"].(map[string]any)
	if d == nil {
		return ""
	}
	return d["status"].(string)
}

func (c *fakeChain) nativeSent() []*types.Transaction {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []*types.Transaction
	for _, tx := range c.sent {
		if len(tx.Data()) == 0 {
			out = append(out, tx)
		}
	}
	return out
}

// A transaction that was mined but whose receipt lags past the drop window is never signed again while its nonce
// reads as used; once the receipt shows, the drip completes having paid once.
func TestDroppedThenMinedIsNeverSignedAgain(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.RespondWithinSeconds = 1 })
	h.chain.hold = true
	to := freshAddr(t)
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 202 {
		t.Fatalf("pending: %d %s", r.code, r.raw)
	}
	h.chain.set(func() {
		h.chain.hideReceipts, h.chain.hold = true, false
		if err := h.chain.mineLocked(h.chain.sent[0]); err != nil {
			t.Fatal(err)
		}
	})
	for i := 0; i < 20; i++ {
		h.clk.add(241 * time.Second) // well past the drop window, still under the 30 min give-up
		if i%5 == 4 {
			h.clk.add(-241 * 5 * time.Second)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if n := len(h.chain.nativeSent()); n != 1 {
		t.Fatalf("native transfer signed %d times", n)
	}
	h.chain.set(func() { h.chain.hideReceipts = false })
	waitFor(t, func() bool { return h.lastStatus(to) == StatusConfirmed })
	if n := h.chain.sentCount(); n != 3 || h.chain.balances[to].Cmp(new(big.Int).Mul(big.NewInt(20), hbar)) != 0 {
		t.Fatalf("sent %d, paid %s", n, h.chain.balances[to])
	}
}

// With the nonce used and no receipt for 30 minutes, the transfer is marked unknown (possibly paid), never re-signed,
// and the drip still counts toward the cooldown.
func TestNonceUsedWithoutReceiptBecomesUnknown(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.RespondWithinSeconds = 1 })
	h.chain.hold = true
	to := freshAddr(t)
	h.drip(to.Hex(), "good", "203.0.113.7")
	h.chain.set(func() {
		h.chain.hold = false
		_ = h.chain.mineLocked(h.chain.sent[0])
		delete(h.chain.receipts, h.chain.sent[0].Hash()) // the receipt never shows
	})
	// Deterministic on the injected clock: wall time only bounds how long we wait for the worker.
	// Before the drop window nothing is concluded. Let the worker poll for the receipt several times, then check
	// that it never read the nonce and the transfer is still sent.
	r0, _ := h.chain.reads()
	waitFor(t, func() bool { r, _ := h.chain.reads(); return r >= r0+5 })
	if _, n := h.chain.reads(); n != 0 {
		t.Fatalf("nonce read %d times inside the drop window", n)
	}
	if tr := h.status(to)["lastDrip"].(map[string]any)["transfers"].([]any)[0].(map[string]any); tr["status"] != LegSent {
		t.Fatalf("inside the drop window: %v", tr)
	}
	// Step the clock once, just past the drop window, and never again: the queue must clear without more time
	// passing (not after 30 minutes). The tokens then go out at the next nonces.
	h.clk.add(241 * time.Second)
	stepped := h.clk.now()
	waitFor(t, func() bool { return h.lastStatus(to) == StatusPartial })
	if !h.clk.now().Equal(stepped) {
		t.Fatal("clock moved; the test must not depend on it")
	}
	if _, n := h.chain.reads(); n < 2 {
		t.Fatalf("became unknown after %d nonce reads, want two consistent reads", n)
	}
	other := freshAddr(t)
	if r := h.drip(other.Hex(), "good", "203.0.113.9"); r.code != 200 || r.body["status"] != StatusConfirmed {
		t.Fatalf("next drip: %d %s", r.code, r.raw)
	}
	d := h.status(to)["lastDrip"].(map[string]any)
	if tr := d["transfers"].([]any)[0].(map[string]any); tr["status"] != LegUnknown {
		t.Fatalf("native transfer %v", tr)
	}
	n := 0
	for _, tx := range h.chain.nativeSent() {
		if *tx.To() == to {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("native transfer signed %d times", n)
	}
	wantErr(t, h.drip(to.Hex(), "good", "203.0.113.8"), 429, "address-cooldown")
}

// Even when the receipt and nonce reads both lag (the old signature did execute), a re-signature reuses the same
// nonce, so it cannot also execute: the address is paid exactly once.
func TestResignReusesNonceSoLaggingReadsCannotPayTwice(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.RespondWithinSeconds = 1 })
	h.chain.hold = true
	to := freshAddr(t)
	h.drip(to.Hex(), "good", "203.0.113.7")
	zero := uint64(0)
	h.chain.set(func() {
		h.chain.hold, h.chain.hideReceipts, h.chain.lagNonce = false, true, &zero
		_ = h.chain.mineLocked(h.chain.sent[0])
	})
	waitFor(t, func() bool {
		h.clk.add(241 * time.Second)
		return len(h.chain.nativeSent()) >= 2
	})
	for _, tx := range h.chain.nativeSent() {
		if tx.Nonce() != 0 {
			t.Fatalf("native transfer re-signed at nonce %d", tx.Nonce())
		}
	}
	h.chain.mu.Lock()
	paid := new(big.Int).Set(h.chain.balances[to])
	h.chain.mu.Unlock()
	if paid.Cmp(new(big.Int).Mul(big.NewInt(20), hbar)) != 0 {
		t.Fatalf("paid %s", paid)
	}
}

// Reverted transfers spent gas: the drip counts toward the cooldown and the caps, so reverts cannot be farmed.
func TestRevertedDripCountsTowardCooldownAndCaps(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.HourlyCap = "30" })
	h.chain.revertAll = true
	to := freshAddr(t)
	r := h.drip(to.Hex(), "good", "203.0.113.7")
	wantErr(t, r, 502, "drip-reverted")
	if r.body["drip"].(map[string]any)["status"] != StatusReverted {
		t.Fatalf("%s", r.raw)
	}
	wantErr(t, h.drip(to.Hex(), "good", "203.0.113.8"), 429, "address-cooldown")
	wantErr(t, h.drip(freshAddr(t).Hex(), "good", "203.0.113.9"), 429, "cap-reached")
	h.restart()
	wantErr(t, h.drip(to.Hex(), "good", "203.0.113.10"), 429, "address-cooldown")
}

// Pausing after a drip was accepted stops the worker from signing its remaining transfers; it resumes when unpaused.
func TestPauseStopsQueuedWork(t *testing.T) {
	pause := filepath.Join(t.TempDir(), "pause")
	h := newHarness(t, func(c *Config) { c.PauseFile = pause; c.RespondWithinSeconds = 1 })
	h.chain.hold = true
	to := freshAddr(t)
	if r := h.drip(to.Hex(), "good", "203.0.113.7"); r.code != 202 {
		t.Fatalf("pending: %d %s", r.code, r.raw)
	}
	if err := os.WriteFile(pause, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// The transfer already broadcast is still followed to its receipt.
	h.chain.set(func() {
		h.chain.hold = false
		_ = h.chain.mineLocked(h.chain.sent[0])
	})
	time.Sleep(200 * time.Millisecond)
	if n := h.chain.sentCount(); n != 1 {
		t.Fatalf("signed %d transfers while paused", n)
	}
	d := h.status(to)["lastDrip"].(map[string]any)
	if d["status"] != StatusPending || d["transfers"].([]any)[0].(map[string]any)["status"] != LegConfirmed {
		t.Fatalf("while paused: %v", d)
	}
	// A restart while paused does not send either.
	h.restart()
	time.Sleep(100 * time.Millisecond)
	if n := h.chain.sentCount(); n != 1 {
		t.Fatalf("signed %d transfers after a paused restart", n)
	}
	os.Remove(pause)
	waitFor(t, func() bool { return h.lastStatus(to) == StatusConfirmed })
	if n := h.chain.sentCount(); n != 3 {
		t.Fatalf("sent %d", n)
	}
}

// A failed drip is not replayed: a retry with the same key is a new attempt, and once that one exists the key replays
// it. One key never pays twice.
func TestReplayAfterFailure(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxAttempts = 1 })
	h.chain.estimateFailFrom = 4
	to := freshAddr(t)
	retryID := "retry-0001-abcdef"
	first := h.drip(to.Hex(), "good", "203.0.113.7", retryID)
	wantErr(t, first, 502, "drip-failed")
	firstID := first.body["drip"].(map[string]any)["id"]
	// The key still belongs to its address after a failure.
	wantErr(t, h.drip(freshAddr(t).Hex(), "good", "203.0.113.9", retryID), 409, "idempotency-mismatch")
	h.chain.set(func() { h.chain.estimateFailFrom = 0 })
	calls := h.ver.calls
	again := h.drip(to.Hex(), "good", "203.0.113.7", retryID)
	if again.code != 200 || again.body["id"] == firstID || h.ver.calls != calls+1 {
		t.Fatalf("retry after failure: %d %s (turnstile calls %d)", again.code, again.raw, h.ver.calls-calls)
	}
	third := h.drip(to.Hex(), "spent", "203.0.113.7", retryID)
	if third.code != 200 || third.body["id"] != again.body["id"] || third.hdr.Get("Idempotent-Replay") != "true" {
		t.Fatalf("replay: %d %s", third.code, third.raw)
	}
	wantErr(t, h.drip(freshAddr(t).Hex(), "good", "203.0.113.9", retryID), 409, "idempotency-mismatch")
	h.chain.mu.Lock()
	paid := new(big.Int).Set(h.chain.balances[to])
	h.chain.mu.Unlock()
	if paid.Cmp(new(big.Int).Mul(big.NewInt(20), hbar)) != 0 || h.chain.sentCount() != 3 {
		t.Fatalf("paid %s, sent %d", paid, h.chain.sentCount())
	}
}

// Records written before nonces were pinned are migrated on load: a recorded signature pins its own nonce, and a
// dropped transfer whose earlier nonce was lost becomes unknown instead of being signed again.
func TestMigratesUnpinnedRecords(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.RespondWithinSeconds = 1 })
	h.chain.hold = true
	a, b := freshAddr(t), freshAddr(t)
	h.drip(a.Hex(), "good", "203.0.113.7")
	h.stop()
	h.chain.set(func() { h.chain.hold = false })
	path := filepath.Join(h.dir, logName)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	var recA Record
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &recA); err != nil {
		t.Fatal(err)
	}
	recA.Legs[0].PinnedNonce = nil // as written before the fix: a sent transfer with no pin
	// A second, older-format drip whose native transfer was dropped and is waiting to be signed again.
	recB := *recA.clone()
	recB.ID, recB.Address, recB.IPHash = "drip_legacy_b", b, "other"
	recB.Legs[0].Dropped = []string{recB.Legs[0].TxHash}
	recB.Legs[0].Status, recB.Legs[0].Nonce, recB.Legs[0].TxHash, recB.Legs[0].RawTx = LegPlanned, nil, "", ""
	recB.Legs[0].PinnedNonce = nil
	var buf bytes.Buffer
	for _, r := range []*Record{&recA, &recB} {
		j, _ := json.Marshal(r)
		buf.Write(j)
		buf.WriteByte('\n')
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	h.cfg.Enabled = false // load and migrate without the worker signing anything
	h.start()
	h.svc.mu.Lock()
	gotA, gotB := h.svc.store.Get(recA.ID).Legs[0], h.svc.store.Get("drip_legacy_b").Legs[0]
	pinA, statusB := gotA.PinnedNonce, gotB.Status
	h.svc.mu.Unlock()
	if pinA == nil || *pinA != 0 || statusB != LegUnknown {
		t.Fatalf("migration: pinA=%v statusB=%s", pinA, statusB)
	}
	if n := len(h.chain.nativeSent()); n != 1 {
		t.Fatalf("native signatures %d", n)
	}
}

func TestRedactsLoggedErrors(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.RespondWithinSeconds = 1 })
	red := &redact.Redactor{}
	red.Add("https://rpc.example/key-abc123")
	h.svc.SetRedactor(red)
	h.chain.set(func() {
		h.chain.sendErr = errors.New("post https://rpc.example/key-abc123: timeout")
		h.chain.hold = true
	})
	h.drip(freshAddr(t).Hex(), "good", "203.0.113.7")
	if strings.Contains(h.logs.String(), "key-abc123") {
		t.Fatal("RPC URL in logs")
	}
	b, _ := os.ReadFile(filepath.Join(h.dir, logName))
	if bytes.Contains(b, []byte("key-abc123")) {
		t.Fatal("RPC URL in the drip log")
	}
}

// reconcile mutates records that HTTP readers return. Run several reconcilers (the worker's own ticker plus extra
// goroutines calling it directly) while status reads, replays and Status() calls hammer the same records. Run under
// -race, this proves every mutation and read goes through the service lock or a clone.
func TestReconcileConcurrentWithStatusReads(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.RespondWithinSeconds = 1 })
	h.chain.hold = true
	to := freshAddr(t)
	retryID := "race-0001-abcdef"
	h.drip(to.Hex(), "good", "203.0.113.7", retryID)
	zero := uint64(0)
	h.chain.set(func() {
		h.chain.hold, h.chain.hideReceipts, h.chain.lagNonce = false, true, &zero
		_ = h.chain.mineLocked(h.chain.sent[0])
	})
	waitFor(t, func() bool {
		h.clk.add(241 * time.Second)
		return h.lastStatus(to) == StatusUnknown
	})

	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	for g := 0; g < 3; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ctx.Err() == nil {
				h.svc.reconcile(ctx)
			}
		}()
	}
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ctx.Err() == nil {
				st := h.svc.Status(ctx, &to, "203.0.113.7")
				if st.LastDrip != nil {
					_ = h.svc.view(st.LastDrip) // read every field of the copy
				}
				req, _ := http.NewRequest("GET", h.srv.URL+PathStatus+"?address="+to.Hex(), nil)
				if res, err := http.DefaultClient.Do(req); err == nil {
					io.Copy(io.Discard, res.Body)
					res.Body.Close()
				}
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for ctx.Err() == nil {
			body := fmt.Sprintf(`{"address":%q,"turnstileToken":"x","idempotencyKey":%q}`, to.Hex(), retryID)
			req, _ := http.NewRequest("POST", h.srv.URL+PathDrip, strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			if res, err := http.DefaultClient.Do(req); err == nil {
				io.Copy(io.Discard, res.Body)
				res.Body.Close()
			}
		}
	}()
	time.Sleep(50 * time.Millisecond)
	// The receipts appear while everything above is running: reconcile now writes.
	h.chain.set(func() { h.chain.hideReceipts, h.chain.lagNonce = false, nil })
	waitFor(t, func() bool { return h.lastStatus(to) == StatusPartial })
	time.Sleep(50 * time.Millisecond)
	cancel()
	wg.Wait()

	d := h.status(to)["lastDrip"].(map[string]any)
	if tr := d["transfers"].([]any)[0].(map[string]any); tr["status"] != LegConfirmed {
		t.Fatalf("native %v", tr)
	}
	// Applied once, however many reconcilers raced: one "reconciled" log line for the native transfer.
	if n := strings.Count(h.logs.String(), `msg="drip transfer reconciled"`); n != 1 {
		t.Fatalf("reconciled %d times", n)
	}
}

// Records finished by older builds are relabelled on load: a broadcast transfer that ended failed becomes unknown,
// and the drip takes today's status, so the API and replay no longer call it "nothing paid".
func TestMigratesLegacyFailedShapes(t *testing.T) {
	h := newHarness(t, nil)
	a, b := freshAddr(t), freshAddr(t)
	h.drip(a.Hex(), "good", "203.0.113.7")
	h.stop()
	path := filepath.Join(h.dir, logName)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	var base Record
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &base); err != nil {
		t.Fatal(err)
	}
	idem := hashHex([]byte("idem\x00legacy-key-0001"))
	// Shape 1 (dbb54ec / 375e027): every attempt dropped, transfer "failed", drip "failed".
	broadcastFailed := base.clone()
	broadcastFailed.ID, broadcastFailed.IdemHash = "drip_legacy_failed", idem
	for i, l := range broadcastFailed.Legs {
		// Hashes that were never mined: the reconciler must find nothing, so the drip stays unknown. (Reusing the first
		// drip's mined hashes would let the reconciler correctly upgrade it within one tick.)
		l.Dropped = []string{common.BytesToHash([]byte(fmt.Sprintf("never-mined-%d", i))).Hex()}
		l.Status, l.Nonce, l.TxHash, l.RawTx, l.PinnedNonce = LegFailed, nil, "", "", nil
	}
	broadcastFailed.Status = StatusFailed
	// Shape 2 (dbb54ec): every transfer reverted, drip "failed".
	reverted := base.clone()
	reverted.ID, reverted.Address, reverted.IPHash = "drip_legacy_reverted", b, "other"
	for _, l := range reverted.Legs {
		l.Status = LegReverted
	}
	reverted.Status = StatusFailed
	var buf bytes.Buffer
	for _, r := range []*Record{broadcastFailed, reverted} {
		j, _ := json.Marshal(r)
		buf.Write(j)
		buf.WriteByte('\n')
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	h.start()
	if got := h.lastStatus(a); got != StatusUnknown {
		t.Fatalf("legacy broadcast-failed drip is %q", got)
	}
	if got := h.lastStatus(b); got != StatusReverted {
		t.Fatalf("legacy all-reverted drip is %q", got)
	}
	// The key replays the relabelled drip (possibly paid), never starting a new payment.
	r := h.drip(a.Hex(), "x", "203.0.113.20", "legacy-key-0001")
	if r.code != 502 || r.body["error"] != "drip-unknown" {
		t.Fatalf("replay: %d %s", r.code, r.raw)
	}
	wantErr(t, h.drip(a.Hex(), "good", "203.0.113.21"), 429, "address-cooldown")
	wantErr(t, h.drip(b.Hex(), "good", "203.0.113.22"), 429, "address-cooldown")
	if n := h.chain.sentCount(); n != 3 {
		t.Fatalf("sent %d", n)
	}
}

// An unknown transfer in a drip that is still pending (held by the pause switch) is reconciled too.
func TestReconcilesUnknownWhilePaused(t *testing.T) {
	pause := filepath.Join(t.TempDir(), "pause")
	h := newHarness(t, func(c *Config) { c.PauseFile = pause; c.RespondWithinSeconds = 1 })
	h.chain.hold = true
	to := freshAddr(t)
	h.drip(to.Hex(), "good", "203.0.113.7")
	if err := os.WriteFile(pause, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	h.chain.set(func() {
		h.chain.hold, h.chain.hideReceipts = false, true
		_ = h.chain.mineLocked(h.chain.sent[0]) // executed; nonce read shows it used, receipt hidden
	})
	waitFor(t, func() bool {
		h.clk.add(241 * time.Second)
		d, _ := h.status(to)["lastDrip"].(map[string]any)
		return d != nil && d["transfers"].([]any)[0].(map[string]any)["status"] == LegUnknown
	})
	if st := h.lastStatus(to); st != StatusPending {
		t.Fatalf("drip %s, want pending while paused", st)
	}
	h.chain.set(func() { h.chain.hideReceipts = false })
	waitFor(t, func() bool {
		d := h.status(to)["lastDrip"].(map[string]any)
		return d["transfers"].([]any)[0].(map[string]any)["status"] == LegConfirmed
	})
	if st := h.lastStatus(to); st != StatusPending || h.chain.sentCount() != 1 {
		t.Fatalf("drip %s, sent %d: paused drips must not sign", st, h.chain.sentCount())
	}
	os.Remove(pause)
	waitFor(t, func() bool { return h.lastStatus(to) == StatusConfirmed })
}
