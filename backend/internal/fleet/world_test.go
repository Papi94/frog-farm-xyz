package fleet

import (
	"context"
	"crypto/ecdsa"
	"errors"
	"io"
	"log/slog"
	"math/big"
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

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate/newsgatetest"
	_ "github.com/Papi94/frog-farm-xyz/backend/farmhands/trenchdigger"
	_ "github.com/Papi94/frog-farm-xyz/backend/farmhands/weathervane"
	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/testutil"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// The test world is Hedera testnet as config/hedera-testnet.json describes it: the real token, feed, and route
// configuration, a fake chain behind the executor, the snapshot reader, and the policy, and a real indexer store and
// read API over HTTP behind the fleet's discovery and settings reads.

var (
	now      = time.Date(2026, 12, 4, 12, 30, 0, 0, time.UTC)
	tUSDC    = common.HexToAddress("0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb")
	tWBTC    = common.HexToAddress("0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1")
	tWETH    = common.HexToAddress("0x5F6fCb60b25A0835C7c2e4bfaa1dE8fA440aA8b7")
	adapter  = common.HexToAddress("0x00000000000000000000000000000000000ada97")
	owner    = indexertest.Owner
	stranger = common.HexToAddress("0x00000000000000000000000000000000000000ee")
)

const (
	btcE8 = int64(50_000e8)
	ethE8 = int64(3_000e8)
	// testSecret stands in for a provider key; it must never reach a journal or an audit log.
	testSecret = "sk-or-v1-fleet-test-secret-should-never-appear"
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

type tokenInfo struct {
	decimals uint8
	feed     common.Address
	priceE8  int64
}

// world is one chain with its indexer.
type world struct {
	t     *testing.T
	chain config.Chain
	c     *testutil.Chain
	key   *ecdsa.PrivateKey
	op    common.Address

	mu     sync.Mutex
	tokens map[common.Address]tokenInfo
	grants map[common.Address]map[string]*grantTuple
	// balances is each vault's token balance.
	balances map[common.Address]map[common.Address]*big.Int
	// failLimit makes a vault's executionsRemaining fail, which fails its snapshot.
	failLimit map[common.Address]bool
	// priceOff lists tokens whose vault price check the owner turned off: priceFloor is then (false, 0).
	priceOff map[common.Address]bool
	vaults   map[common.Address]bool

	st    *store.Store
	srv   *httptest.Server
	idx   settings.IndexerClient
	vchn  *verifyChain
	block uint64
	txi   uint

	dir     string
	logs    *strings.Builder
	sources map[string]map[string]sdk.Signal
	// indexFills mines each execute in its own block, commits its Executed event to the indexer, and moves the
	// vault's token balances, as the chain and the indexer would.
	indexFills bool
	// pendNext makes the next execute's receipt unavailable, as if it had not landed within the receipt timeout; land
	// then makes it available on the chain, and indexStashed commits it to the indexer.
	pendNext bool
	stashed  *stash
}

type stash struct {
	hash    common.Hash
	receipt *types.Receipt
	raw     store.RawLog
	v       common.Address
	in, out common.Address
	amtIn   *big.Int
	amtOut  *big.Int
}

// land puts the stashed receipt on the chain and moves the balances; the indexer does not see it yet.
func (w *world) land() common.Hash {
	st := w.stashed
	w.c.Receipts[st.hash] = st.receipt
	w.mu.Lock()
	bal := w.balances[st.v]
	for _, t := range []common.Address{st.in, st.out} {
		if bal[t] == nil {
			bal[t] = new(big.Int)
		}
	}
	bal[st.in] = new(big.Int).Sub(bal[st.in], st.amtIn)
	bal[st.out] = new(big.Int).Add(bal[st.out], st.amtOut)
	w.mu.Unlock()
	return st.hash
}

// indexStashed commits the stashed fill to the indexer.
func (w *world) indexStashed() {
	w.commit(nil, []store.RawLog{w.stashed.raw})
	w.stashed = nil
}

func newWorld(t *testing.T) *world {
	t.Helper()
	chain, err := config.LoadChain("../../config/hedera-testnet.json")
	if err != nil {
		t.Fatal(err)
	}
	k, _ := crypto.GenerateKey()
	w := &world{
		t: t, chain: chain, c: testutil.New(uint64(now.Unix())), key: k, op: crypto.PubkeyToAddress(k.PublicKey),
		tokens: map[common.Address]tokenInfo{}, grants: map[common.Address]map[string]*grantTuple{},
		balances: map[common.Address]map[common.Address]*big.Int{}, failLimit: map[common.Address]bool{}, priceOff: map[common.Address]bool{},
		vaults: map[common.Address]bool{}, block: 10, dir: t.TempDir(), logs: &strings.Builder{},
		sources: map[string]map[string]sdk.Signal{},
	}
	// hashio prices gas at 182 tinybar in weibar; execute is estimated at about 256k gas.
	w.c.GasPrice = big.NewInt(1_820_000_000_000)
	w.c.Gas = 256_302
	w.c.Balances[w.op] = new(big.Int).Mul(big.NewInt(100), big.NewInt(1e18))
	for _, tk := range []struct {
		addr  common.Address
		dec   uint8
		price int64
	}{{tUSDC, 6, 1e8}, {tWBTC, 8, btcE8}, {tWETH, 18, ethE8}} {
		ct, ok := chain.Token(tk.addr)
		if !ok {
			t.Fatalf("token %s missing from hedera-testnet.json", tk.addr)
		}
		w.tokens[tk.addr] = tokenInfo{decimals: tk.dec, feed: ct.Feed, priceE8: tk.price}
		w.addToken(tk.addr)
	}
	w.c.ReceiptFor = w.receipt

	st, err := store.Open(filepath.Join(w.dir, "indexer"), store.Meta{ChainID: 296, Factory: indexertest.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	read, err := api.New(st, nil)
	if err != nil {
		t.Fatal(err)
	}
	read.SetClock(func() time.Time { return now })
	w.st, w.srv = st, httptest.NewServer(read)
	t.Cleanup(w.srv.Close)
	w.idx = settings.IndexerClient{BaseURL: w.srv.URL}
	w.vchn = &verifyChain{w: w, txs: map[common.Hash]settings.Tx{}, owners: map[common.Address]common.Address{}, missing: map[common.Hash]bool{}}
	return w
}

// addToken registers a token's ERC20 reads and its Chainlink feed, updated an hour ago.
func (w *world) addToken(addr common.Address) {
	info := w.tokens[addr]
	w.c.Return(addr, market.ERC20, "decimals", info.decimals)
	w.c.Handle(addr, market.ERC20, "balanceOf", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		w.mu.Lock()
		defer w.mu.Unlock()
		b := new(big.Int)
		if m := w.balances[args[0].(common.Address)]; m != nil && m[addr] != nil {
			b = m[addr]
		}
		return market.ERC20.Methods["balanceOf"].Outputs.Pack(b)
	})
	updated := big.NewInt(now.Add(-time.Hour).Unix())
	w.c.Return(info.feed, market.Aggregator, "latestRoundData", big.NewInt(7), big.NewInt(info.priceE8), updated, updated, big.NewInt(7))
	w.c.Return(info.feed, market.Aggregator, "decimals", uint8(8))
}

// addVault registers a vault's reads on the fake chain and its creation in the indexer.
func (w *world) addVault(v common.Address) {
	w.mu.Lock()
	if w.vaults[v] {
		w.mu.Unlock()
		return
	}
	w.vaults[v] = true
	w.grants[v] = map[string]*grantTuple{}
	w.balances[v] = map[common.Address]*big.Int{tUSDC: big.NewInt(1_000e6)}
	w.mu.Unlock()
	w.vchn.setOwner(v, owner)

	c := w.c
	c.Return(v, vault.ABI, "requireOracle", false)
	c.Return(v, vault.ABI, "grantInvalidated", false)
	c.Handle(v, vault.ABI, "getGrant", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		w.mu.Lock()
		defer w.mu.Unlock()
		g := grantTuple{MaxAmountPerTrade: new(big.Int), TotalBudget: new(big.Int), Spent: new(big.Int)}
		if p := w.grants[v][args[0].(*big.Int).String()]; p != nil {
			g = *p
		}
		return vault.ABI.Methods["getGrant"].Outputs.Pack(g)
	})
	c.Handle(v, vault.ABI, "getToken", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		info, ok := w.tokens[args[0].(common.Address)]
		tt := tokenTuple{}
		if ok {
			w.mu.Lock()
			off := w.priceOff[args[0].(common.Address)]
			w.mu.Unlock()
			tt = tokenTuple{Allowed: true, OracleCheckDisabled: off, Feed: info.feed, MaxSpreadBps: 100, MaxStaleness: 90000}
		}
		return vault.ABI.Methods["getToken"].Outputs.Pack(tt)
	})
	c.Return(v, vault.ABI, "isAdapterEnabled", true)
	c.Handle(v, vault.ABI, "executionsRemaining", func(ethereum.CallMsg, []any) ([]byte, error) {
		w.mu.Lock()
		fail := w.failLimit[v]
		w.mu.Unlock()
		if fail {
			return nil, errors.New("rpc: upstream timeout")
		}
		return vault.ABI.Methods["executionsRemaining"].Outputs.Pack(big.NewInt(1), big.NewInt(0))
	})
	c.Return(v, vault.ABI, "isRouteAllowed", true)
	// The floor is the input at the oracle prices less 1%.
	c.Handle(v, vault.ABI, "priceFloor", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		out := w.quote(v, args[0].(*big.Int), args[1].(*big.Int))
		w.mu.Lock()
		g := w.grants[v][args[0].(*big.Int).String()]
		off := w.priceOff[g.TokenIn] || w.priceOff[g.TokenOut]
		w.mu.Unlock()
		if off {
			return vault.ABI.Methods["priceFloor"].Outputs.Pack(false, new(big.Int))
		}
		floor := new(big.Int).Div(new(big.Int).Mul(out, big.NewInt(99)), big.NewInt(100))
		return vault.ABI.Methods["priceFloor"].Outputs.Pack(true, floor)
	})
	c.Handle(v, vault.ABI, "execute", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		out := w.quote(v, args[0].(*big.Int), args[1].(*big.Int))
		return vault.ABI.Methods["execute"].Outputs.Pack(new(big.Int).Div(new(big.Int).Mul(out, big.NewInt(995)), big.NewInt(1000)))
	})

	w.block++
	w.commit(nil, []store.RawLog{indexertest.VaultCreated(indexertest.Factory, owner, v, indexertest.At{Block: w.block, Time: uint64(now.Unix()) - 7200})})
}

// quote values amountIn of the grant's input in its output at the oracle prices.
func (w *world) quote(v common.Address, id, amountIn *big.Int) *big.Int {
	w.mu.Lock()
	g := w.grants[v][id.String()]
	w.mu.Unlock()
	in, out := w.tokens[g.TokenIn], w.tokens[g.TokenOut]
	num := new(big.Int).Mul(amountIn, big.NewInt(in.priceE8))
	num.Mul(num, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(out.decimals)), nil))
	den := new(big.Int).Mul(big.NewInt(out.priceE8), new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(in.decimals)), nil))
	return num.Div(num, den)
}

// receipt mines a sent execute: an Executed event for the grant, at the simulated amounts.
func (w *world) receipt(tx *types.Transaction) *types.Receipt {
	v := *tx.To()
	if len(tx.Data()) < 4 {
		return &types.Receipt{Status: types.ReceiptStatusSuccessful, BlockNumber: big.NewInt(101)}
	}
	args, err := vault.ABI.Methods["execute"].Inputs.Unpack(tx.Data()[4:])
	if err != nil {
		return &types.Receipt{Status: types.ReceiptStatusFailed, BlockNumber: big.NewInt(101)}
	}
	id, in := args[0].(*big.Int), args[1].(*big.Int)
	w.mu.Lock()
	g := w.grants[v][id.String()]
	w.mu.Unlock()
	out := new(big.Int).Div(new(big.Int).Mul(w.quote(v, id, in), big.NewInt(995)), big.NewInt(1000))
	ev := vault.ABI.Events["Executed"]
	data, _ := ev.Inputs.NonIndexed().Pack(g.TokenIn, g.TokenOut, in, out, args[2].(*big.Int), vault.RouteHash(args[3].([]byte)))
	topics := []common.Hash{ev.ID, common.BigToHash(id), common.BytesToHash(w.op.Bytes())}
	block := big.NewInt(101)
	if w.pendNext {
		w.pendNext = false
		w.txi++
		b := w.block + 1
		w.stashed = &stash{hash: tx.Hash(), v: v, in: g.TokenIn, out: g.TokenOut, amtIn: in, amtOut: out,
			raw: store.RawLog{Address: v, Topics: topics, Data: data, Block: b, BlockHash: indexertest.BlockHash(b),
				BlockTime: uint64(now.Unix()), TxHash: tx.Hash(), TxIndex: w.txi},
			receipt: &types.Receipt{Status: types.ReceiptStatusSuccessful, BlockNumber: new(big.Int).SetUint64(b), GasUsed: 239_765,
				Logs: []*types.Log{{Address: v, Data: data, Topics: topics, TxHash: tx.Hash(), BlockNumber: b}}}}
		return nil
	}
	if w.indexFills {
		w.block++
		w.txi++
		block = new(big.Int).SetUint64(w.block)
		w.commit(nil, []store.RawLog{{Address: v, Topics: topics, Data: data, Block: w.block, BlockHash: indexertest.BlockHash(w.block),
			BlockTime: uint64(now.Unix()), TxHash: tx.Hash(), TxIndex: w.txi}})
		w.mu.Lock()
		bal := w.balances[v]
		for _, t := range []common.Address{g.TokenIn, g.TokenOut} {
			if bal[t] == nil {
				bal[t] = new(big.Int)
			}
		}
		bal[g.TokenIn] = new(big.Int).Sub(bal[g.TokenIn], in)
		bal[g.TokenOut] = new(big.Int).Add(bal[g.TokenOut], out)
		g.Spent = new(big.Int).Add(g.Spent, in)
		w.mu.Unlock()
	}
	return &types.Receipt{Status: types.ReceiptStatusSuccessful, BlockNumber: block, GasUsed: 239_765, Logs: []*types.Log{{
		Address: v, Data: data, Topics: topics, TxHash: tx.Hash(), BlockNumber: block.Uint64(),
	}}}
}

// setPrice moves a token's Chainlink feed to priceE8. The round keeps the world's update time, an hour before now,
// because the fake chain's block time stays at now and a round newer than the block is not usable.
func (w *world) setPrice(token common.Address, priceE8 int64) {
	info := w.tokens[token]
	info.priceE8 = priceE8
	w.tokens[token] = info
	updated := big.NewInt(now.Add(-time.Hour).Unix())
	w.c.Return(info.feed, market.Aggregator, "latestRoundData", big.NewInt(7), big.NewInt(priceE8), updated, updated, big.NewInt(7))
}

// grant is one grant a hire creates.
type grant struct {
	id      int64
	in, out common.Address
	maxPer  *big.Int
	budget  *big.Int
	// operator defaults to the world's operator.
	operator common.Address
}

// hire mines a settings transaction on v: the owner's multicall creating grants with the settings doc as its FFS1
// suffix. It returns the transaction hash.
func (w *world) hire(v common.Address, doc string, grants ...grant) common.Hash {
	w.t.Helper()
	w.addVault(v)
	canonical, err := settings.Canonical([]byte(doc))
	if err != nil {
		w.t.Fatal(err)
	}
	suffix, err := settings.EncodeSuffix(canonical)
	if err != nil {
		w.t.Fatal(err)
	}
	inner, _ := vault.ABI.Pack("setAdapter", adapter, true)
	call, _ := vault.ABI.Pack("multicall", [][]byte{inner})
	input := append(append([]byte(nil), call...), suffix...)

	w.block++
	w.txi++
	txHash := crypto.Keccak256Hash(input, big.NewInt(int64(w.block)).Bytes())
	at := uint64(now.Unix()) - 3600
	expiry := uint64(now.Add(14 * 24 * time.Hour).Unix())
	var raws []store.RawLog
	var logs []*types.Log
	add := func(topics []common.Hash, data []byte) {
		raws = append(raws, store.RawLog{Address: v, Topics: topics, Data: data, Block: w.block, BlockHash: indexertest.BlockHash(w.block),
			BlockTime: at, TxHash: txHash, TxIndex: w.txi, Index: uint(len(raws))})
		logs = append(logs, &types.Log{Address: v, Topics: topics, Data: data})
	}
	for _, tk := range []common.Address{tUSDC, tWBTC, tWETH} {
		info := w.tokens[tk]
		w.mu.Lock()
		off := w.priceOff[tk]
		w.mu.Unlock()
		data, _ := vault.ABI.Events["TokenSet"].Inputs.NonIndexed().Pack(true, off, info.feed, uint16(100), uint32(90000))
		add([]common.Hash{vault.ABI.Events["TokenSet"].ID, common.BytesToHash(tk.Bytes())}, data)
	}
	// The multicall's setAdapter(adapter, true): the owner-only event a settings-only update binds with.
	adapterSet, _ := vault.ABI.Events["AdapterSet"].Inputs.NonIndexed().Pack(true)
	add([]common.Hash{vault.ABI.Events["AdapterSet"].ID, common.BytesToHash(adapter.Bytes())}, adapterSet)
	for _, g := range grants {
		op := g.operator
		if op == (common.Address{}) {
			op = w.op
		}
		route := append(append([]byte(nil), g.in.Bytes()...), g.out.Bytes()...)
		data, err := vault.ABI.Events["GrantCreated"].Inputs.NonIndexed().Pack(g.in, g.out, g.maxPer, g.budget, expiry,
			[][32]byte{vault.RouteHash(route)})
		if err != nil {
			w.t.Fatal(err)
		}
		add([]common.Hash{vault.ABI.Events["GrantCreated"].ID, common.BigToHash(big.NewInt(g.id)), common.BytesToHash(op.Bytes()),
			common.BytesToHash(adapter.Bytes())}, data)
		rl, _ := vault.ABI.Events["GrantRateLimitSet"].Inputs.NonIndexed().Pack(uint32(1), uint32(21600))
		add([]common.Hash{vault.ABI.Events["GrantRateLimitSet"].ID, common.BigToHash(big.NewInt(g.id))}, rl)
		w.mu.Lock()
		w.grants[v][big.NewInt(g.id).String()] = &grantTuple{Operator: op, Adapter: adapter, TokenIn: g.in, TokenOut: g.out,
			MaxAmountPerTrade: g.maxPer, TotalBudget: g.budget, Spent: new(big.Int), Expiry: expiry,
			MaxExecutionsPerWindow: 1, WindowSeconds: 21600}
		w.mu.Unlock()
	}
	to := v
	w.vchn.addTx(settings.Tx{Hash: txHash, From: owner, To: &to, Input: input, Status: 1, Block: w.block,
		BlockHash: indexertest.BlockHash(w.block), Logs: logs})
	w.commit([]store.TxFact{{Vault: v, Hash: txHash, Block: w.block, TxIndex: w.txi, From: owner, To: &to, Status: 1, Suffix: suffix}}, raws)
	return txHash
}

func (w *world) commit(txs []store.TxFact, logs []store.RawLog) {
	w.t.Helper()
	cur := w.st.Status().IndexedBlock
	from := uint64(1)
	if cur != nil {
		from = *cur + 1
	}
	to := max(w.block, from)
	w.block = to
	if err := w.st.CommitChain(store.ChainBatch{From: from, To: to, ToHash: indexertest.BlockHash(to), Logs: logs, Txs: txs}, true); err != nil {
		w.t.Fatal(err)
	}
}

func (w *world) editGrant(v common.Address, id int64, edit func(g *grantTuple)) {
	w.mu.Lock()
	defer w.mu.Unlock()
	edit(w.grants[v][big.NewInt(id).String()])
}

// signals makes calm, fresh signals for a market with a 24-hour drop of dropPct percent, so Trench Digger's
// drop24hPct trigger fires at 5%.
func (w *world) signals(market string, priceE8 int64, dropPct int64) {
	w.signalsAt(now, market, priceE8, dropPct)
}

// signalsAt is signals as of at.
func (w *world) signalsAt(at time.Time, market string, priceE8 int64, dropPct int64) {
	h := make([]int64, 48)
	for i := range h {
		h[i] = priceE8
	}
	h[48-25] = priceE8 * 100 / (100 - dropPct)
	d := make([]int64, 40)
	for i := range d {
		d[i] = priceE8
	}
	b := newsgatetest.Calm(sdktest.New(at, priceE8).Ticker(priceE8, time.Minute).Round(priceE8, time.Hour).Hourly(h...).Daily(d...))
	out := map[string]sdk.Signal{}
	for k, s := range b.Build().Signals {
		k = strings.Replace(k, "/"+sdktest.Market, "/"+market, 1)
		s.Source = k
		out[k] = s
	}
	w.mu.Lock()
	w.sources[market] = out
	w.mu.Unlock()
}

// sourceFactory serves the prepared signals for each market the engine needs; a market without them serves nothing,
// so its required signals are stale.
func (w *world) sourceFactory(eng *sdk.Engine, market string, _ common.Address) ([]sdk.AnySource, error) {
	var out []sdk.AnySource
	for k := range w.sources[market] {
		out = append(out, liveSource{w: w, market: market, key: k})
	}
	return out, nil
}

// liveSource serves the world's current signal for its key, so a test can move the market between ticks.
type liveSource struct {
	w           *world
	market, key string
}

func (s liveSource) Name() string { return s.key }
func (s liveSource) FetchSignal(context.Context) (sdk.Signal, error) {
	s.w.mu.Lock()
	defer s.w.mu.Unlock()
	sig, ok := s.w.sources[s.market][s.key]
	if !ok {
		return sdk.Signal{}, errors.New("no signal")
	}
	return sig, nil
}

// fleetConfig is a live fleet on the world's operator key.
func (w *world) fleetConfig() Config {
	signer := exec.NewKeySigner(w.key, big.NewInt(296))
	resolver := &route.Resolver{ChainID: 296}
	for _, s := range w.chain.Uniswap.StaticRoutes {
		r, err := s.Route()
		if err != nil {
			w.t.Fatal(err)
		}
		resolver.Static = append(resolver.Static, r)
	}
	red := &redact.Redactor{}
	red.Add(testSecret)
	return Config{
		Chain: w.chain, Operator: w.op, Signer: signer, StateDir: filepath.Join(w.dir, "state"), MaxVaults: 50,
		Window: 5 * time.Minute, VaultReserve: time.Minute, Sources: w.sourceFactory, MarketFor: marketFor,
		Resolver: resolver, Redactor: red, Logger: slog.New(slog.NewTextHandler(io.MultiWriter(w.logs), nil)),
		Now: func() time.Time { return now }, PollInterval: time.Millisecond,
	}
}

func (w *world) fleet(cfg Config) *Fleet {
	w.t.Helper()
	f, err := New(cfg, w.c, w.idx, w.vchn)
	if err != nil {
		w.t.Fatal(err)
	}
	w.t.Cleanup(f.Close)
	return f
}

func marketFor(symbol string) (string, bool) {
	switch symbol {
	case "tWBTC":
		return "BTC-USD", true
	case "tWETH":
		return "ETH-USD", true
	}
	return "", false
}

// verifyChain is settings.Chain over the world: transactions from the hires, the vault owner, and a permit read from
// the fake chain at its head, exactly as settings.EthChain reads it.
type verifyChain struct {
	w      *world
	mu     sync.Mutex
	txs    map[common.Hash]settings.Tx
	owners map[common.Address]common.Address
	// missing are transactions the RPC cannot serve.
	missing map[common.Hash]bool
}

func (c *verifyChain) addTx(tx settings.Tx) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.txs[tx.Hash] = tx
}

func (c *verifyChain) setOwner(v, o common.Address) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.owners[v] = o
}

func (c *verifyChain) ChainID(context.Context) (uint64, error) { return 296, nil }
func (c *verifyChain) Transaction(_ context.Context, h common.Hash) (settings.Tx, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	tx, ok := c.txs[h]
	if !ok || c.missing[h] {
		return settings.Tx{}, ethereum.NotFound
	}
	return tx, nil
}
func (c *verifyChain) Owner(_ context.Context, v common.Address) (common.Address, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.owners[v], nil
}
func (c *verifyChain) OperatorAddress() common.Address { return c.w.op }

// AccountEVMAddress answers like a mirror node that knows no alias: the test owners are small numbers, which on
// Hedera are long-zero addresses.
func (c *verifyChain) AccountEVMAddress(context.Context, uint64) (common.Address, error) {
	return common.Address{}, settings.ErrAccountUnresolved
}
func (c *verifyChain) Permit(ctx context.Context, v common.Address, tokens []common.Address, ids []*big.Int) (*settings.Permit, error) {
	dec := c.w.tokens[tokens[0]].decimals
	p := &settings.Permit{ChainID: 296, Now: uint64(now.Unix()), StableDecimals: &dec, Tokens: []settings.PermitToken{}}
	vc := vault.NewClient(c.w.c, v)
	var err error
	p.RequireOracle, err = vc.RequireOracle(ctx)
	if err != nil {
		return nil, err
	}
	for _, t := range tokens {
		cfg, err := vc.GetToken(ctx, t)
		if err != nil {
			return nil, err
		}
		pt := settings.PermitToken{Address: t, Allowed: cfg.Allowed, OracleCheckDisabled: cfg.OracleCheckDisabled, Feed: cfg.Feed,
			MaxSpreadBps: cfg.MaxSpreadBps, MaxStaleness: cfg.MaxStaleness}
		if info, ok := c.w.tokens[t]; ok {
			pt.FeedRead, pt.FeedAnswer, pt.FeedUpdatedAt = true, big.NewInt(info.priceE8), uint64(now.Add(-time.Hour).Unix())
		}
		p.Tokens = append(p.Tokens, pt)
	}
	for _, id := range ids {
		g, err := vc.GetGrant(ctx, id)
		if err != nil {
			return nil, err
		}
		if g.Operator != c.w.op {
			continue
		}
		p.Grants = append(p.Grants, settings.PermitGrant{GrantID: new(big.Int).Set(id), In: g.TokenIn, Out: g.TokenOut,
			MaxAmountPerTrade: g.MaxAmountPerTrade, TotalBudget: g.TotalBudget, Expiry: g.Expiry, Revoked: g.Revoked, Invalidated: g.Invalidated,
			MaxExecutionsPerWindow: g.MaxExecutionsPerWindow, WindowSeconds: g.WindowSeconds})
	}
	return p, nil
}

// Settings documents.

func tdDoc(asset common.Address, buySize string) string {
	return `{"schemaVersion":"1","farmhand":"trench-digger","rulebook":"trench-digger-1.0.0","chainId":296,` +
		`"stable":"` + lower(tUSDC) + `","assets":["` + lower(asset) + `"],"triggers":[{"kind":"drop24hPct","pct":5}],` +
		`"buySize":"` + buySize + `","cooldownHours":12,"maxBuysPerDay":2,"priceSource":"coinbase","maxSourceGapPct":2}`
}

func wvDoc(asset common.Address, model string) string {
	return `{"schemaVersion":"2","farmhand":"weathervane","rulebook":"regime-switch-2.0.0","chainId":296,` +
		`"stable":"` + lower(tUSDC) + `","asset":"` + lower(asset) + `","maDays":50,"hysteresisPct":3,"riskOnSharePct":60,` +
		`"rebalanceBandPct":10,"lossParkPct":12,"onPark":"hold","resumeNonce":0,"decisionModel":"` + model + `","newsGate":"on"}`
}

func lower(a common.Address) string { return strings.ToLower(a.Hex()) }

func usdc(v int64) *big.Int { return new(big.Int).Mul(big.NewInt(v), big.NewInt(1e6)) }

// buyGrant is a stable → asset grant of 20 tUSDC per trade and 200 in total.
func buyGrant(id int64, asset common.Address) grant {
	return grant{id: id, in: tUSDC, out: asset, maxPer: usdc(20), budget: usdc(200)}
}

// sellGrant is an asset → stable grant.
func sellGrant(id int64, asset common.Address) grant {
	return grant{id: id, in: asset, out: tUSDC, maxPer: big.NewInt(1e17), budget: big.NewInt(1e18)}
}

func vaultAddr(i byte) common.Address { return common.BytesToAddress([]byte{0xfa, 0x17, i}) }

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func newTx(nonce uint64) *types.Transaction {
	to := stranger
	return types.NewTx(&types.LegacyTx{Nonce: nonce, GasPrice: big.NewInt(1), Gas: 21000, To: &to, Value: new(big.Int)})
}

// fairOut values amountIn of tokenIn in tokenOut at the oracle prices.
func (w *world) fairOut(in, out common.Address, amountIn *big.Int) *big.Int {
	ti, to := w.tokens[in], w.tokens[out]
	num := new(big.Int).Mul(amountIn, big.NewInt(ti.priceE8))
	num.Mul(num, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(to.decimals)), nil))
	den := new(big.Int).Mul(big.NewInt(to.priceE8), new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(ti.decimals)), nil))
	return num.Div(num, den)
}
