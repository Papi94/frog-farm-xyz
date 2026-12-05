// Package agenttest is a deterministic fake chain and read API for frogfarm-agent tests: one Hedera testnet vault
// with a revoked house grant and a live BYO buy grant, pinned tokens, Chainlink feeds, and the demo adapter.
package agenttest

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Fixture addresses and values.
var (
	Vault       = common.HexToAddress("0xc27ee903d5dba3bb844a3aa15f303231ed9a1272")
	Owner       = common.HexToAddress("0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9")
	House       = common.HexToAddress("0x8959eCE1CC5B6B330598141D82258E96c45Fd05b")
	BYOOperator = crypto.PubkeyToAddress(OperatorKey.PublicKey)
	Adapter     = common.HexToAddress("0xcfe85927E3A426608A8a69B5e907aF6349E172Ee")
	// The fixture tokens are low-entropy stand-ins for the pinned tUSDC and tWBTC, as in the S0 fixtures:
	// the secret scanner flags real addresses under token keys in committed files.
	TUSDC = common.HexToAddress("0x600d000000000000000000000000000000000001")
	TWBTC = common.HexToAddress("0x9a65000000000000000000000000000000000002")
	// UUSDC and AUSDC stand in for an unpinned lending pair (Aave USDC and aUSDC): the vault allows both, priced by
	// the USDC feed, and CustomAdapter trades them 1:1 as an owner-enabled agent-built adapter.
	UUSDC         = common.HexToAddress("0xaa5d000000000000000000000000000000000004")
	AUSDC         = common.HexToAddress("0xa05d000000000000000000000000000000000003")
	CustomAdapter = common.HexToAddress("0xada0000000000000000000000000000000000005")
	FeedUSDC      = common.HexToAddress("0xb632a7e7e02d76c0Ce99d9C62c7a2d1B5F92B6B5")
	FeedBTC       = common.HexToAddress("0x058fE79CB5775d4b167920Ca6036B824805A9ABd")
)

// Fixture agent keys, derived from fixed labels so that signatures, and so the golden files, are deterministic.
var (
	OperatorKey = fixtureKey("frogfarm-agent fixture operator")
	ReporterKey = fixtureKey("frogfarm-agent fixture reporter")
)

func fixtureKey(label string) *ecdsa.PrivateKey {
	k, err := crypto.ToECDSA(crypto.Keccak256([]byte(label)))
	if err != nil {
		panic(err)
	}
	return k
}

// Block is the fake head.
const (
	BlockNumber = 43922302
	BlockTime   = 1796388600
	GasPrice    = 1_830_000_000_000
)

// Chain is a fake ChainClient. It counts calls by method so tests can prove what was read.
type Chain struct {
	mu     sync.Mutex
	Grants map[int64]vault.Grant
	// Calls counts CallContract by 4-byte selector name, and "eth_sendRawTransaction" if anything ever sends.
	Calls map[string]int
	// Targets counts CallContract by target address.
	Targets map[common.Address]int
	// Owner is the vault's owner().
	Owner common.Address
	// NoDeadline counts header reads whose context had no deadline.
	NoDeadline int
	// PriceCheckOff lists tokens whose vault price check the owner turned off: priceFloor then returns (false, 0) for
	// a grant with one, and execute requires a non-zero minimum, as FrogVault does.
	PriceCheckOff map[common.Address]bool
	// QuoteReverts makes OracleSwapAdapter.quote revert, as with a feed missing on the adapter.
	QuoteReverts bool
	// OracleRequired is the adapter's oracleRequired() answer, as a guarded adapter in its production profile gives.
	OracleRequired bool
	// Guards lists other addresses that answer oracleRequired() as Adapter does, as a pinned guarded adapter.
	Guards []common.Address
	// FloorZero makes priceFloor return an oracle-checked zero floor, and FloorReverts makes it revert with
	// StalePrice, as with a stale feed.
	FloorZero, FloorReverts bool
	// Code is eth_getCode by account; an account missing from it has no code.
	Code map[common.Address][]byte
	// Enabled lists adapters enabled on the vault besides the pinned Adapter.
	Enabled map[common.Address]bool
	// EnabledFails makes isAdapterEnabled fail for these adapters, as an RPC error would.
	EnabledFails map[common.Address]bool
	// AllowedRoutes lists route hashes a grant allows besides its token-pair route.
	AllowedRoutes map[int64][]common.Hash
	// TokenConfigs replaces the vault's getToken answer for a token.
	TokenConfigs map[common.Address]vault.TokenConfig
}

func (c *Chain) routeAllowed(id int64, g vault.Grant, h common.Hash) bool {
	return h == vault.RouteHash(route.TokenPair(g.TokenIn, g.TokenOut)) || slices.Contains(c.AllowedRoutes[id], h)
}

// CodeAt returns an account's runtime code from Code.
func (c *Chain) CodeAt(_ context.Context, a common.Address, _ *big.Int) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]byte(nil), c.Code[a]...), nil
}

// Unpinned is a token no manifest pins. Grant 3 buys it.
var Unpinned = common.HexToAddress("0xbad0000000000000000000000000000000000003")

// NewChain returns the fixture chain.
func NewChain() *Chain {
	exp := uint64(BlockTime + 3*86400)
	return &Chain{
		Calls:   map[string]int{},
		Targets: map[common.Address]int{},
		Owner:   Owner,
		Grants: map[int64]vault.Grant{
			1: {Operator: House, Adapter: Adapter, TokenIn: TUSDC, TokenOut: TWBTC, MaxAmountPerTrade: big.NewInt(100_000_000),
				TotalBudget: big.NewInt(300_000_000), Spent: big.NewInt(50_000_000), Expiry: exp, Revoked: true,
				MaxExecutionsPerWindow: 4, WindowSeconds: 21600},
			2: {Operator: BYOOperator, Adapter: Adapter, TokenIn: TUSDC, TokenOut: TWBTC, MaxAmountPerTrade: big.NewInt(10_000_000),
				TotalBudget: big.NewInt(30_000_000), Spent: big.NewInt(10_000_000), Expiry: exp,
				MaxExecutionsPerWindow: 2, WindowSeconds: 21600, WindowStart: BlockTime - 600, ExecutionsInWindow: 1},
			3: {Operator: BYOOperator, Adapter: Adapter, TokenIn: TUSDC, TokenOut: Unpinned, MaxAmountPerTrade: big.NewInt(10_000_000),
				TotalBudget: big.NewInt(30_000_000), Spent: new(big.Int), Expiry: exp, MaxExecutionsPerWindow: 2, WindowSeconds: 21600},
		},
	}
}

var balances = map[common.Address]map[common.Address]*big.Int{
	TUSDC: {Vault: big.NewInt(25_000_000), Adapter: big.NewInt(0)},
	TWBTC: {Vault: big.NewInt(4871), Adapter: big.NewInt(1_000_000_000)},
	UUSDC: {Vault: big.NewInt(25_000_000)},
}

var prices = map[common.Address]*big.Int{FeedUSDC: big.NewInt(99_982_956), FeedBTC: big.NewInt(6_000_000_000_000)}

// RevertError mimics an RPC error that carries revert data.
type RevertError struct{ Data string }

func (e *RevertError) Error() string          { return "execution reverted" }
func (e *RevertError) ErrorData() interface{} { return e.Data }

func revert(name string, args ...any) error {
	e := vault.ABI.Errors[name]
	data, err := e.Inputs.Pack(args...)
	if err != nil {
		panic(err)
	}
	return &RevertError{Data: "0x" + hex.EncodeToString(append(e.ID[:4], data...))}
}

func pack(m abi.Method, vals ...any) []byte {
	b, err := m.Outputs.Pack(vals...)
	if err != nil {
		panic(fmt.Sprintf("pack %s: %v", m.Name, err))
	}
	return b
}

func find(a abi.ABI, data []byte) (abi.Method, []any, error) {
	if len(data) < 4 {
		return abi.Method{}, nil, errors.New("short calldata")
	}
	m, err := a.MethodById(data[:4])
	if err != nil {
		return abi.Method{}, nil, err
	}
	args, err := m.Inputs.Unpack(data[4:])
	return *m, args, err
}

var oracleSwap = func() abi.ABI {
	a, err := abi.JSON(strings.NewReader(`[{"type":"function","name":"quote","stateMutability":"view","inputs":[{"name":"tokenIn","type":"address"},{"name":"tokenOut","type":"address"},{"name":"amountIn","type":"uint256"}],"outputs":[{"name":"amountOut","type":"uint256"}]}]`))
	if err != nil {
		panic(err)
	}
	return a
}()

// fair converts amountIn of tokenIn to tokenOut at the feed prices, rounded down, then takes bps off.
func fair(in, out common.Address, amount *big.Int, offBps int64) *big.Int {
	dec := map[common.Address]int64{TUSDC: 6, TWBTC: 8, UUSDC: 6, AUSDC: 6}
	feed := map[common.Address]common.Address{TUSDC: FeedUSDC, TWBTC: FeedBTC, UUSDC: FeedUSDC, AUSDC: FeedUSDC}
	n := new(big.Int).Mul(amount, prices[feed[in]])
	n.Mul(n, new(big.Int).Exp(big.NewInt(10), big.NewInt(dec[out]), nil))
	d := new(big.Int).Mul(prices[feed[out]], new(big.Int).Exp(big.NewInt(10), big.NewInt(dec[in]), nil))
	n.Quo(n, d)
	n.Mul(n, big.NewInt(10_000-offBps))
	return n.Quo(n, big.NewInt(10_000))
}

func (c *Chain) count(name string) {
	c.mu.Lock()
	c.Calls[name]++
	c.mu.Unlock()
}

// CallContract answers view calls and simulates execute.
func (c *Chain) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	if msg.To == nil {
		return nil, errors.New("no target")
	}
	to := *msg.To
	c.mu.Lock()
	c.Targets[to]++
	c.mu.Unlock()
	switch {
	case to == Vault:
		m, args, err := find(vault.ABI, msg.Data)
		if err != nil {
			return nil, err
		}
		c.count(m.Name)
		return c.vaultCall(m, args, msg.From)
	case to == FeedUSDC || to == FeedBTC:
		m, _, err := find(market.Aggregator, msg.Data)
		if err != nil {
			return nil, err
		}
		c.count(m.Name)
		round, _ := new(big.Int).SetString("18446744073709552229", 10)
		return pack(m, round, prices[to], big.NewInt(BlockTime-400), big.NewInt(BlockTime-400), round), nil
	case (to == Adapter || slices.Contains(c.Guards, to)) && bytes.Equal(msg.Data[:4], minout.ABI.Methods["oracleRequired"].ID):
		c.count("oracleRequired")
		return minout.ABI.Methods["oracleRequired"].Outputs.Pack(c.OracleRequired)
	case to == Adapter:
		m, args, err := find(oracleSwap, msg.Data)
		if err != nil {
			return nil, err
		}
		c.count(m.Name)
		if c.QuoteReverts {
			return nil, revert("MinOutputRequired") // any custom error: the adapter's own errors are not in the vault ABI
		}
		return pack(m, fair(args[0].(common.Address), args[1].(common.Address), args[2].(*big.Int), 50)), nil
	default:
		// Any other address answers as an ERC-20; pinned tokens outside the fixture hold nothing.
		m, args, err := find(market.ERC20, msg.Data)
		if err != nil {
			return nil, err
		}
		c.count(m.Name)
		b := balances[to][args[0].(common.Address)]
		if b == nil {
			b = new(big.Int)
		}
		return pack(m, b), nil
	}
}

func (c *Chain) vaultCall(m abi.Method, args []any, from common.Address) ([]byte, error) {
	grant := func(i int) (vault.Grant, bool) {
		id := args[i].(*big.Int)
		g, ok := c.Grants[id.Int64()]
		return g, ok && id.IsInt64()
	}
	switch m.Name {
	case "owner":
		return pack(m, c.Owner), nil
	case "grantInvalidated":
		g, _ := grant(0)
		return pack(m, g.Invalidated), nil
	case "requireOracle":
		return nil, nil // Older fixture vault.
	case "getGrant":
		g, _ := grant(0)
		if g.MaxAmountPerTrade == nil {
			g = vault.Grant{MaxAmountPerTrade: new(big.Int), TotalBudget: new(big.Int), Spent: new(big.Int)}
		}
		return pack(m, g), nil
	case "executionsRemaining":
		g, _ := grant(0)
		if g.WindowStart == 0 {
			return pack(m, new(big.Int).SetUint64(uint64(g.MaxExecutionsPerWindow)), new(big.Int)), nil
		}
		return pack(m, big.NewInt(int64(g.MaxExecutionsPerWindow-g.ExecutionsInWindow)), new(big.Int).SetUint64(g.WindowStart+uint64(g.WindowSeconds))), nil
	case "isAdapterEnabled":
		if c.EnabledFails[args[0].(common.Address)] {
			return nil, errors.New("isAdapterEnabled: upstream unavailable")
		}
		return pack(m, args[0].(common.Address) == Adapter || c.Enabled[args[0].(common.Address)]), nil
	case "getToken":
		t := args[0].(common.Address)
		feed := map[common.Address]common.Address{TUSDC: FeedUSDC, TWBTC: FeedBTC, UUSDC: FeedUSDC, AUSDC: FeedUSDC}[t]
		cfg := vault.TokenConfig{Allowed: feed != (common.Address{}), Feed: feed, MaxSpreadBps: 100, MaxStaleness: 90000,
			OracleCheckDisabled: c.PriceCheckOff[t]}
		if o, ok := c.TokenConfigs[t]; ok {
			cfg = o
		}
		return pack(m, cfg), nil
	case "priceFloor":
		g, _ := grant(0)
		if c.PriceCheckOff[g.TokenIn] || c.PriceCheckOff[g.TokenOut] {
			return pack(m, false, new(big.Int)), nil
		}
		if c.FloorReverts {
			return nil, revert("StalePrice", FeedBTC)
		}
		if c.FloorZero {
			return pack(m, true, new(big.Int)), nil
		}
		return pack(m, true, fair(g.TokenIn, g.TokenOut, args[1].(*big.Int), 100)), nil
	case "isRouteAllowed":
		g, _ := grant(0)
		return pack(m, c.routeAllowed(args[0].(*big.Int).Int64(), g, args[1].([32]byte))), nil
	case "execute":
		g, ok := grant(0)
		amountIn, minOut := args[1].(*big.Int), args[2].(*big.Int)
		switch {
		case !ok:
			return nil, revert("UnknownGrant", args[0])
		case !c.routeAllowed(args[0].(*big.Int).Int64(), g, vault.RouteHash(args[3].([]byte))):
			return nil, revert("RouteNotAllowed")
		case from != g.Operator:
			return nil, revert("NotOperator")
		case g.Revoked:
			return nil, revert("GrantRevokedError", args[0])
		case amountIn.Cmp(g.MaxAmountPerTrade) > 0:
			return nil, revert("AmountAboveTradeLimit")
		case amountIn.Cmp(g.Remaining()) > 0:
			return nil, revert("BudgetExceeded")
		case minOut.Sign() == 0 && (c.PriceCheckOff[g.TokenIn] || c.PriceCheckOff[g.TokenOut]):
			return nil, revert("MinOutputRequired")
		}
		out := fair(g.TokenIn, g.TokenOut, amountIn, 50)
		if out.Cmp(minOut) < 0 {
			return nil, revert("InsufficientOutput", out, minOut)
		}
		return pack(m, out), nil
	}
	return nil, fmt.Errorf("fake vault: %s not implemented", m.Name)
}

// HeaderByNumber returns the fixed head.
func (c *Chain) HeaderByNumber(ctx context.Context, _ *big.Int) (*types.Header, error) {
	if _, ok := ctx.Deadline(); !ok {
		c.mu.Lock()
		c.NoDeadline++
		c.mu.Unlock()
	}
	return &types.Header{Number: big.NewInt(BlockNumber), Time: BlockTime}, nil
}

// BalanceAt returns 2.5 HBAR in weibars for any account.
func (c *Chain) BalanceAt(context.Context, common.Address, *big.Int) (*big.Int, error) {
	return new(big.Int).Mul(big.NewInt(25), big.NewInt(1e17)), nil
}

// SuggestGasPrice returns the fixed gas price.
func (c *Chain) SuggestGasPrice(context.Context) (*big.Int, error) { return big.NewInt(GasPrice), nil }

// SendTransaction counts sends. Nothing in D1a may call it.
func (c *Chain) SendTransaction(context.Context, *types.Transaction) error {
	c.count("eth_sendRawTransaction")
	return errors.New("fake chain never sends")
}

// RepoPath returns a path relative to the repository root.
func RepoPath(rel string) string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(file), "..", "..", "..", "..", rel)
}

// Indexer serves the fixture read API. Routes maps a request URI to a status and body; anything else is the read
// API's own 404 for an unrouted path.
type Indexer struct {
	*httptest.Server
	mu     sync.Mutex
	Routes map[string]Response
	Hits   []string
}

// Response is one canned answer.
type Response struct {
	Status int
	Body   string
}

// fill2 is grant 2's one fill, the same Executed event as the /executions fixture.
const fill2 = `{"grantId":"2","tokenIn":"0x600d000000000000000000000000000000000001","tokenOut":"0x9a65000000000000000000000000000000000002","amountIn":"10000000","amountOut":"16640","block":43921990,"blockTime":1796388000,"txHash":"0x2222222222222222222222222222222222222222222222222222222222222222","logIndex":3}`

// ledger is #36's /fills answer for the listed grants; only grant 2 has a fill.
func ledger(grants ...string) string {
	var byGrant []string
	for _, g := range grants {
		if g == "2" {
			byGrant = append(byGrant, `{"grantId":"2","count":1,"amountIn":"10000000","amountOut":"16640"}`)
		} else {
			byGrant = append(byGrant, `{"grantId":"`+g+`","count":0,"amountIn":"0","amountOut":"0"}`)
		}
	}
	return `{"vault":"0xc27ee903d5dba3bb844a3aa15f303231ed9a1272","grants":["` + strings.Join(grants, `","`) + `"],` +
		`"indexedBlock":43922300,"fromBlock":43891193,"count":1,"lastBlock":43921990,` +
		`"fingerprint":"0x4444444444444444444444444444444444444444444444444444444444444444",` +
		`"byGrant":[` + strings.Join(byGrant, ",") + `],"fills":[` + fill2 + `]}`
}

// Summary returns an S0 summary.v1 fixture (relative to schemas/examples/indexer/summary.v1) with its vault set to
// the fixture vault, so it can be served as this vault's summary.
func Summary(rel string) ([]byte, error) {
	b, err := os.ReadFile(RepoPath("schemas/examples/indexer/summary.v1/" + rel))
	if err != nil {
		return nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(b, &doc); err != nil {
		return nil, err
	}
	doc["vault"] = strings.ToLower(Vault.Hex())
	return json.Marshal(doc)
}

// NewIndexer starts the fixture read API. The summary is S0's weathervane-sell-only example on the fixture vault, and
// /fills serves #36's ledger; tests delete those routes to exercise the fallbacks the live indexer still needs.
func NewIndexer() (*Indexer, error) {
	summary, err := Summary("valid/weathervane-sell-only.json")
	if err != nil {
		return nil, err
	}
	v := "/v1/vaults/" + strings.ToLower(Vault.Hex())
	op := strings.ToLower(BYOOperator.Hex())
	exp := fmt.Sprint(BlockTime + 3*86400)
	grant1 := `{"grantId":"1","operator":"0x8959ece1cc5b6b330598141d82258e96c45fd05b","adapter":"0xcfe85927e3a426608a8a69b5e907af6349e172ee","tokenIn":"0x600d000000000000000000000000000000000001","tokenOut":"0x9a65000000000000000000000000000000000002","maxAmountPerTrade":"100000000","totalBudget":"300000000","spent":"50000000","expiry":` + exp + `,"routeHashes":["0x22ea65040b5d2b92cc615d2c694b0cdb2a6fef5e6aa763a38f1ec7c07a34dde9"],"maxExecutionsPerWindow":4,"windowSeconds":21600,"executions":1,"createdBlock":43891193,"createdAt":1796328128,"createdTx":"0x36982d6f609ba147696252a4855deb5971bde6ec1339948df98ee4ffb05028a4","revoked":true,"revokedBlock":43891197,"revokedAt":1796328136,"revokedTx":"0xa5ff0170d169bcd8d8d8f2251a625df425d472016e3682f55833fcd332a3518e","currentAuthorization":null}`
	grant2 := `{"grantId":"2","operator":"` + op + `","adapter":"0xcfe85927e3a426608a8a69b5e907af6349e172ee","tokenIn":"0x600d000000000000000000000000000000000001","tokenOut":"0x9a65000000000000000000000000000000000002","maxAmountPerTrade":"10000000","totalBudget":"30000000","spent":"10000000","expiry":` + exp + `,"routeHashes":["0x22ea65040b5d2b92cc615d2c694b0cdb2a6fef5e6aa763a38f1ec7c07a34dde9"],"maxExecutionsPerWindow":2,"windowSeconds":21600,"executions":1,"createdBlock":43921000,"createdAt":1796386000,"createdTx":"0x1111111111111111111111111111111111111111111111111111111111111111","revoked":false,"currentAuthorization":null}`
	exec2 := `{"grantId":"2","operator":"` + op + `","tokenIn":"0x600d000000000000000000000000000000000001","tokenOut":"0x9a65000000000000000000000000000000000002","amountIn":"10000000","amountOut":"16640","minAmountOut":"16500","routeHash":"0x22ea65040b5d2b92cc615d2c694b0cdb2a6fef5e6aa763a38f1ec7c07a34dde9","block":43921990,"blockTime":1796388000,"txHash":"0x2222222222222222222222222222222222222222222222222222222222222222","logIndex":3,"contextReports":[]}`
	rec, err := SignedReport(2, 1, []byte(`{"schemaVersion":"2","reasonCode":"byo-waiting-signal"}`))
	if err != nil {
		return nil, err
	}
	report := string(rec)
	ix := &Indexer{Routes: map[string]Response{
		v:                                     {200, `{"address":"0xc27ee903d5dba3bb844a3aa15f303231ed9a1272","owner":"0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9","creator":"0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9","createdBlock":43891188,"createdAt":1796328118,"createdTx":"0xb6b71c2abb9c624ec676dfb8f4f9d1ef6e9e4a2514ef3bfaec4f3b7982c44d02"}`},
		v + "/grants?limit=200&offset=0":      {200, `{"items":[` + grant1 + `,` + grant2 + `],"total":2,"nextOffset":null}`},
		v + "/grants/1":                       {200, grant1},
		v + "/grants/2":                       {200, grant2},
		v + "/summary":                        {200, string(summary)},
		v + "/executions?grantId=1&limit=200": {200, `{"items":[],"total":0,"nextOffset":null}`},
		v + "/executions?grantId=2&limit=200": {200, `{"items":[` + exec2 + `],"total":1,"nextOffset":null}`},
		v + "/fills?grants=1,2":               {200, ledger("1", "2")},
		v + "/fills?grants=2":                 {200, ledger("2")},
		v + "/grants/1/reports?limit=25":      {200, `{"items":[],"total":0,"nextOffset":null}`},
		v + "/grants/2/reports?limit=25":      {200, `{"items":[` + report + `],"total":1,"nextOffset":null}`},
		"/v1/vaults/0x0000000000000000000000000000000000000000": {404, `{"error":"unknown-vault"}`},
	}}
	ix.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ix.mu.Lock()
		ix.Hits = append(ix.Hits, r.URL.RequestURI())
		resp, ok := ix.Routes[r.URL.RequestURI()]
		ix.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodGet {
			resp, ok = Response{405, `{"error":"method-not-allowed"}`}, true
		}
		if !ok {
			resp = Response{404, `{"error":"not-found"}`}
		}
		w.WriteHeader(resp.Status)
		_, _ = w.Write([]byte(resp.Body))
	}))
	return ix, nil
}

// Chain296 is the pinned Hedera testnet entry with the fixture tokens in place of the pinned ones.
func Chain296(c agent.Chain) agent.Chain {
	c.Tokens = []agent.Token{
		{Symbol: "tUSDC", Address: TUSDC, Decimals: 6, Feed: FeedUSDC},
		{Symbol: "tWBTC", Address: TWBTC, Decimals: 8, Feed: FeedBTC},
	}
	return c
}

// Agent returns an agent over the fixtures on the pinned Hedera testnet entry.
func Agent(chain *Chain, ix *Indexer, keys agent.Keys) (*agent.Agent, error) {
	c, err := agent.Pinned().Select(296, true)
	if err != nil {
		return nil, err
	}
	c = Chain296(c)
	return agent.New(agent.Options{
		Chain: c, Vault: Vault, Practice: true, RPC: chain,
		Indexer: agent.NewIndexer(ix.URL, ix.Client()), Keys: keys, Now: Now,
	})
}

// Now is the fixture clock: the head's block time.
func Now() time.Time { return time.Unix(BlockTime, 0) }

// SignedReport returns a report-record.v1 for the fixture vault, signed by the fixture reporter and authorized by the
// fixture operator, as the read API serves it.
func SignedReport(grantID int64, sequence uint64, payload []byte) ([]byte, error) {
	return SignedReportBy(OperatorKey, ReporterKey, grantID, sequence, BlockTime-500, payload)
}

// SignedReportBy is SignedReport with any operator and reporter key and issue time: a record that is
// self-consistent whoever signed it.
func SignedReportBy(opKey, repKey *ecdsa.PrivateKey, grantID int64, sequence, issuedAt uint64, payload []byte) ([]byte, error) {
	g := big.NewInt(grantID)
	op, rep := crypto.PubkeyToAddress(opKey.PublicKey), crypto.PubkeyToAddress(repKey.PublicKey)
	auth, err := report.SignAuthorization(296, report.Authorization{Vault: Vault, GrantID: g, Operator: op,
		Reporter: rep, Nonce: 1, ExpiresAt: issuedAt + 86400}, opKey)
	if err != nil {
		return nil, err
	}
	req, err := report.SignReport(296, report.Report{Vault: Vault, GrantID: g, Operator: op,
		Reporter: rep, Sequence: sequence, IssuedAt: issuedAt, Kind: report.KindHold},
		payload, repKey)
	if err != nil {
		return nil, err
	}
	return json.Marshal(map[string]any{
		"schemaVersion": req.SchemaVersion, "chainId": req.ChainID, "report": req.Report, "signature": req.Signature,
		"payloadBase64": req.PayloadBase64,
		"authorization": map[string]any{"authorization": auth.Authorization, "signature": auth.Signature},
		"receivedAt":    BlockTime - 499,
	})
}

// Set replaces one route's canned answer.
func (ix *Indexer) Set(uri string, status int, body string) {
	ix.mu.Lock()
	defer ix.mu.Unlock()
	ix.Routes[uri] = Response{status, body}
}
