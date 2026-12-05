// Package agent is the domain core of frogfarm-agent, the bring-your-own-agent binary. Its CLI and its local stdio
// MCP server both call Agent.Call, so a tool returns the same bytes on either interface.
//
// The agent acts only within the pinned manifest below: one chain, its factory, its Tier 0 adapters, its tokens and
// their Chainlink feeds, its RPC URLs, and its read API. No tool argument can add a chain, contract, or URL.
package agent

import (
	"fmt"
	"slices"
	"strings"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
)

// ManifestVersion versions the pinned manifest. It changes whenever a pinned value changes.
const ManifestVersion = "0.1.0"

// Chain statuses.
const (
	StatusLive        = "live"
	StatusLiveLimited = "live-limited"
	StatusNotDeployed = "not-deployed"
)

// Fee modes, as internal/exec names them.
const (
	FeeModeLegacy  = "legacy-gasprice"
	FeeModeEIP1559 = "eip1559"
)

// Quote kinds say how an adapter can be asked for an output amount without a transaction.
const (
	// QuoteOracleSwap is OracleSwapAdapter.quote(tokenIn, tokenOut, amountIn).
	QuoteOracleSwap = "oracle-swap"
	// QuoteUniswapV3 is the chain's Uniswap QuoterV2.quoteExactInput(path, amountIn) (Chain.QuoterV2).
	QuoteUniswapV3 = "uniswap-v3-quoter"
	// QuoteNone means the adapter has no view quote; only simulate_trade gives an output.
	QuoteNone = "none"
)

// Token is a pinned token. Its symbol comes from here only, never from the token contract.
type Token struct {
	Symbol   string         `json:"symbol"`
	Address  common.Address `json:"address"`
	Decimals uint8          `json:"decimals"`
	// Feed is the Chainlink USD feed with 8 decimals the vault is expected to use for this token.
	Feed common.Address `json:"feed"`
}

// Route is a pinned route for an adapter whose encoding is not derived from the token pair.
type Route struct {
	TokenIn  common.Address `json:"tokenIn"`
	TokenOut common.Address `json:"tokenOut"`
	Path     string         `json:"path"`
}

// Adapter is a pinned Tier 0 swap adapter.
type Adapter struct {
	Name     string         `json:"name"`
	Address  common.Address `json:"address"`
	Tier     int            `json:"tier"`
	DemoOnly bool           `json:"demoOnly"`
	Encoding route.Encoding `json:"routeEncoding"`
	Quote    string         `json:"quote"`
	// Routes lists the only routes the agent builds for a v3-path adapter. A token-pair route is derived.
	Routes []Route `json:"routes,omitempty"`
	// Guarded marks a GuardedUniswapV3Adapter: it enforces the owner's per-vault slippage limit against its TWAP
	// quote on-chain, so the agent reads that limit and the TWAP floor from it.
	Guarded bool `json:"guarded,omitempty"`
}

// Chain is one pinned chain.
type Chain struct {
	ChainID uint64 `json:"chainId"`
	Key     string `json:"key"`
	Name    string `json:"name"`
	Status  string `json:"status"`
	Testnet bool   `json:"testnet"`
	// RPCURLs are the only JSON-RPC endpoints the agent dials. The first is the default.
	RPCURLs []string `json:"rpcUrls"`
	// ReadAPIURL is the indexer's public read API.
	ReadAPIURL string `json:"readApiUrl"`
	// BYOIngestURL is the public BYO ingest listener that takes signed reports and reporter authorizations. Empty
	// means the chain has none, and the submit tools refuse.
	BYOIngestURL string `json:"byoIngestUrl"`
	// AppBaseURL is the Frog Farm app that opens pairing and inbox links, the first of AppBaseURLs unless
	// --app-url picks another. Owners sign there, never in the agent.
	AppBaseURL string `json:"appBaseUrl"`
	// AppBaseURLs are the only app origins a link may point at. The first is the default.
	AppBaseURLs []string `json:"appBaseUrls"`
	// NativeSymbol names the gas token, for the *Native amounts (18 decimals at the JSON-RPC level).
	NativeSymbol string         `json:"nativeSymbol"`
	Factory      common.Address `json:"factory"`
	// HouseOperators are Frog Farm's own hosted Farmhand operators. A BYO operator must not be one of them.
	HouseOperators  []common.Address `json:"houseOperators"`
	FeeMode         string           `json:"feeMode"`
	ExecuteGasLimit uint64           `json:"executeGasLimit"`
	// QuoterV2 is the chain's Uniswap v3 QuoterV2, which a uniswap-v3-quoter adapter is quoted through.
	QuoterV2 common.Address `json:"quoterV2,omitzero"`
	Adapters []Adapter      `json:"adapters"`
	Tokens   []Token        `json:"tokens"`
	// Stable is the pinned stable token. A proposed grant trades it against one other pinned token, never two assets.
	Stable common.Address `json:"stable"`
}

// Manifest is the pinned set of chains.
type Manifest struct {
	Version string  `json:"version"`
	Chains  []Chain `json:"chains"`
}

// baseSepoliaRoutes returns the tUSDC/tWBTC 0.05 percent pool's two packed v3 paths, tokenIn | fee 500 | tokenOut, as
// a new slice for each adapter.
func baseSepoliaRoutes() []Route {
	return []Route{
		{common.HexToAddress("0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4"), common.HexToAddress("0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5"),
			"0x3d69fdcfe14ba14b977efacd3472aabac75272c40001f4a69ff65644c5c16de3b0295d6875f9e5ff7ef6b5"},
		{common.HexToAddress("0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5"), common.HexToAddress("0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4"),
			"0xa69ff65644c5c16de3b0295d6875f9e5ff7ef6b50001f43d69fdcfe14ba14b977efacd3472aabac75272c4"},
	}
}

// Pinned is the manifest compiled into this binary. Every address is checked against deploy/chains.json,
// deploy/records, and backend/config by manifest_test.go.
func Pinned() Manifest {
	return Manifest{
		Version: ManifestVersion,
		Chains: []Chain{
			{
				ChainID:      296,
				Key:          "hedera-testnet",
				Name:         "Hedera Testnet",
				Status:       StatusLive,
				Testnet:      true,
				RPCURLs:      []string{"https://testnet.hashio.io/api"},
				ReadAPIURL:   "https://indexer-hedera.frogfarm.xyz",
				BYOIngestURL: "https://ingest-hedera.frogfarm.xyz",
				// frogfarm.xyz is the testnet app; the Pages preview stays pinned as a second origin.
				AppBaseURL:   "https://frogfarm.xyz",
				AppBaseURLs:  []string{"https://frogfarm.xyz", "https://ui-game-preview.frogfarm.pages.dev"},
				NativeSymbol: "HBAR",
				Factory:      common.HexToAddress("0x6b78579c70ea83507a79FC7c8ca881c7aC19272F"),
				HouseOperators: []common.Address{
					common.HexToAddress("0x8959eCE1CC5B6B330598141D82258E96c45Fd05b"),
				},
				FeeMode: FeeModeLegacy,
				// Hedera charges at least 80% of the gas limit, so the limit is tight: an execute uses about 250k.
				ExecuteGasLimit: 320_000,
				Adapters: []Adapter{{
					Name:     "OracleSwapAdapter",
					Address:  common.HexToAddress("0xcfe85927E3A426608A8a69B5e907aF6349E172Ee"),
					Tier:     0,
					DemoOnly: true,
					Encoding: route.EncodingTokenPair,
					Quote:    QuoteOracleSwap,
				}},
				Tokens: []Token{
					{"tUSDC", common.HexToAddress("0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb"), 6, common.HexToAddress("0xb632a7e7e02d76c0Ce99d9C62c7a2d1B5F92B6B5")},
					{"tWBTC", common.HexToAddress("0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1"), 8, common.HexToAddress("0x058fE79CB5775d4b167920Ca6036B824805A9ABd")},
					{"tWETH", common.HexToAddress("0x5F6fCb60b25A0835C7c2e4bfaa1dE8fA440aA8b7"), 18, common.HexToAddress("0xb9d461e0b962aF219866aDfA7DD19C52bB9871b9")},
					{"tHBAR", common.HexToAddress("0x4Ff2CDD39CE318daA5e7f9E22DF098210840f441"), 8, common.HexToAddress("0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a")},
					{"tLINK", common.HexToAddress("0xCb5634fd1f46848175541Ee292D23f7dC9731D59"), 18, common.HexToAddress("0xF111b70231E89D69eBC9f6C9208e9890383Ef432")},
				},
				Stable: common.HexToAddress("0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb"),
			},
			{
				ChainID:    84532,
				Key:        "base-sepolia",
				Name:       "Base Sepolia",
				Status:     StatusLive,
				Testnet:    true,
				RPCURLs:    []string{"https://sepolia.base.org"},
				ReadAPIURL: "https://indexer-base.frogfarm.xyz",
				// The Base Sepolia indexer's BYO ingest (cmd/indexer/DEPLOY.md, "Base Sepolia"). Until it is published,
				// a live submission fails as unreachable and the deep link still delivers the request.
				BYOIngestURL: "https://ingest-base.frogfarm.xyz",
				AppBaseURL:   "https://frogfarm.xyz",
				AppBaseURLs:  []string{"https://frogfarm.xyz", "https://ui-game-preview.frogfarm.pages.dev"},
				NativeSymbol: "ETH",
				Factory:      common.HexToAddress("0x725Ac6355fA3D7D0A722f2b32021916a16837B16"),
				HouseOperators: []common.Address{
					common.HexToAddress("0x8959eCE1CC5B6B330598141D82258E96c45Fd05b"),
				},
				FeeMode:         FeeModeEIP1559,
				ExecuteGasLimit: 600_000,
				QuoterV2:        common.HexToAddress("0xC5290058841028F1614F3A6F0F5816cAd0df5E27"),
				// The public Base Sepolia pools do not track Chainlink, so the demo tokens trade through Frog Farm's own
				// tUSDC/tWBTC 0.05 percent Uniswap v3 pool (deploy/records/84532/uniswap-pool-1796412046.json),
				// initialized at the Chainlink price, via UniswapV3Adapter and SwapRouter02, or via
				// GuardedUniswapV3Adapter (deploy/records/84532/guarded-uniswap-v3-adapter-1796458386.json, oracle-optional
				// profile), which checks that same pool against its TWAP before each swap. Both take the same packed v3
				// path, so they share the route bytes. A proposal that names no adapter uses the guarded one when the vault
				// has it enabled, else the plain one (defaultAdapter).
				Adapters: []Adapter{{
					Name:     "UniswapV3Adapter",
					Address:  common.HexToAddress("0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1"),
					Tier:     0,
					Encoding: route.EncodingV3Path,
					Quote:    QuoteUniswapV3,
					Routes:   baseSepoliaRoutes(),
				}, {
					Name:     "GuardedUniswapV3Adapter",
					Address:  common.HexToAddress("0x21f1e528B6e33041dc5C29975D981cDc58aCD470"),
					Tier:     0,
					Encoding: route.EncodingV3Path,
					Quote:    QuoteUniswapV3,
					Routes:   baseSepoliaRoutes(),
					Guarded:  true,
				}},
				Tokens: []Token{
					{"tUSDC", common.HexToAddress("0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4"), 6, common.HexToAddress("0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165")},
					{"tWBTC", common.HexToAddress("0xa69Ff65644C5C16DE3b0295d6875F9e5fF7EF6B5"), 8, common.HexToAddress("0x0FB99723Aee6f420beAD13e6bBB79b7E6F034298")},
				},
				Stable: common.HexToAddress("0x3d69FDCfe14ba14b977EfacD3472aaBac75272C4"),
			},
			{ChainID: 8453, Key: "base", Name: "Base", Status: StatusNotDeployed},
			{ChainID: 295, Key: "hedera-mainnet", Name: "Hedera Mainnet", Status: StatusNotDeployed},
		},
	}
}

// Select returns the pinned chain the agent may run on. A chain that is not pinned, not deployed, or, while
// testnetOnly is set, not a testnet is refused. testnetOnly cannot admit a non-testnet chain in this release: every
// mainnet entry is not-deployed.
func (m Manifest) Select(chainID uint64, testnetOnly bool) (Chain, error) {
	i := slices.IndexFunc(m.Chains, func(c Chain) bool { return c.ChainID == chainID })
	if i < 0 {
		return Chain{}, fmt.Errorf("chain-not-pinned: chain %d is not in manifest %s", chainID, m.Version)
	}
	c := m.Chains[i]
	switch {
	case testnetOnly && !c.Testnet:
		return Chain{}, fmt.Errorf("chain-not-testnet: chain %d (%s) is refused while --testnet-only is on", chainID, c.Key)
	case c.Status == StatusNotDeployed || c.Factory == (common.Address{}):
		return Chain{}, fmt.Errorf("chain-not-deployed: Frog Farm is not deployed on chain %d (%s)", chainID, c.Key)
	}
	return c, nil
}

// Token returns the pinned token at addr.
func (c Chain) Token(addr common.Address) (Token, bool) {
	i := slices.IndexFunc(c.Tokens, func(t Token) bool { return t.Address == addr })
	if i < 0 {
		return Token{}, false
	}
	return c.Tokens[i], true
}

// Adapter returns the pinned adapter at addr.
func (c Chain) Adapter(addr common.Address) (Adapter, bool) {
	i := slices.IndexFunc(c.Adapters, func(a Adapter) bool { return a.Address == addr })
	if i < 0 {
		return Adapter{}, false
	}
	return c.Adapters[i], true
}

// IsHouseOperator reports whether addr is a pinned hosted Farmhand operator.
func (c Chain) IsHouseOperator(addr common.Address) bool {
	return slices.Contains(c.HouseOperators, addr)
}

// AllowsAppURL reports whether url is one of the pinned app origins.
func (c Chain) AllowsAppURL(url string) bool {
	return slices.Contains(c.AppBaseURLs, strings.TrimSpace(url))
}

// AllowsRPC reports whether url is one of the pinned RPC URLs.
func (c Chain) AllowsRPC(url string) bool { return slices.Contains(c.RPCURLs, strings.TrimSpace(url)) }

// Route returns the route bytes the agent uses for tokenIn to tokenOut on adapter a, or false when it has none.
func (a Adapter) Route(tokenIn, tokenOut common.Address) ([]byte, bool) {
	switch a.Encoding {
	case route.EncodingTokenPair:
		p := route.TokenPair(tokenIn, tokenOut)
		if a.Encoding.Validate(p, tokenIn, tokenOut) != nil {
			return nil, false
		}
		return p, true
	case route.EncodingV3Path:
		for _, r := range a.Routes {
			if r.TokenIn == tokenIn && r.TokenOut == tokenOut {
				p := common.FromHex(r.Path)
				if a.Encoding.Validate(p, tokenIn, tokenOut) != nil {
					return nil, false
				}
				return p, true
			}
		}
	}
	return nil, false
}
