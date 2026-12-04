package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
)

func readJSON(t *testing.T, rel string, v any) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", rel))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, v); err != nil {
		t.Fatalf("%s: %v", rel, err)
	}
}

func eqAddr(t *testing.T, what string, got common.Address, want string) {
	t.Helper()
	if !common.IsHexAddress(want) || got != common.HexToAddress(want) {
		t.Errorf("%s: pinned %s, source says %q", what, got.Hex(), want)
	}
}

type deployToken struct {
	Address          string `json:"address"`
	Decimals         uint8  `json:"decimals"`
	ChainlinkUSDFeed string `json:"chainlinkUsdFeed"`
}

// Every pinned value equals deploy/chains.json, the deploy records, and the runtime configs.
func TestPinnedMatchesDeployRecords(t *testing.T) {
	var chains struct {
		Chains map[string]struct {
			ChainID uint64                     `json:"chainId"`
			Testnet bool                       `json:"testnet"`
			RPCURLs []string                   `json:"rpcUrls"`
			Tokens  map[string]deployToken     `json:"tokens"`
			Demo    map[string]json.RawMessage `json:"demo"`
		} `json:"chains"`
	}
	readJSON(t, "deploy/chains.json", &chains)
	var hedera struct {
		FrogVaultFactory  string `json:"frogVaultFactory"`
		OracleSwapAdapter string `json:"oracleSwapAdapter"`
		Operator          string `json:"operator"`
		ChainID           uint64 `json:"chainId"`
	}
	readJSON(t, "deploy/records/296/hedera-demo-1796328065.json", &hedera)
	var baseSepolia struct {
		FrogVaultFactory string `json:"frogVaultFactory"`
		UniswapV3Adapter string `json:"uniswapV3Adapter"`
		ChainID          uint64 `json:"chainId"`
	}
	readJSON(t, "deploy/records/84532/deploy-1796327008.json", &baseSepolia)
	var baseSepoliaPool struct {
		UniswapV3Adapter string `json:"uniswapV3Adapter"`
		TUSDC            string `json:"tUSDC"`
		TWBTC            string `json:"tWBTC"`
		ChainID          uint64 `json:"chainId"`
	}
	readJSON(t, "deploy/records/84532/uniswap-pool-1796412046.json", &baseSepoliaPool)
	type runtime struct {
		ChainID uint64 `json:"chainId"`
		RPCURL  string `json:"rpcUrl"`
		Uniswap struct {
			QuoterV2     string `json:"quoterV2"`
			StaticRoutes []struct {
				From, To, Encoding, Path string
			} `json:"staticRoutes"`
		} `json:"uniswap"`
		Execution struct {
			MaxGas  uint64 `json:"maxGas"`
			FeeMode string `json:"feeMode"`
		} `json:"execution"`
	}
	var hederaCfg, baseCfg runtime
	readJSON(t, "backend/config/hedera-testnet.json", &hederaCfg)
	readJSON(t, "backend/config/base-sepolia.json", &baseCfg)

	m := Pinned()
	for _, c := range m.Chains {
		src, ok := chains.Chains[itoaU(c.ChainID)]
		if !ok || src.ChainID != c.ChainID || src.Testnet != c.Testnet {
			t.Errorf("chain %d: testnet flag or presence differs from deploy/chains.json", c.ChainID)
		}
		if c.Status == StatusNotDeployed {
			if c.Factory != (common.Address{}) || len(c.Adapters) != 0 || len(c.RPCURLs) != 0 {
				t.Errorf("chain %d: a not-deployed chain pins contracts or RPCs", c.ChainID)
			}
			continue
		}
		if !c.Testnet {
			t.Errorf("chain %d: only testnets are deployed in %s", c.ChainID, m.Version)
		}
		for _, u := range c.RPCURLs {
			found := false
			for _, s := range src.RPCURLs {
				found = found || s == u
			}
			if !found || !strings.HasPrefix(u, "https://") {
				t.Errorf("chain %d: RPC %s is not an https URL from deploy/chains.json", c.ChainID, u)
			}
		}
		if !strings.HasPrefix(c.ReadAPIURL, "https://") || !strings.HasSuffix(c.ReadAPIURL, ".frogfarm.xyz") {
			t.Errorf("chain %d: read API %s", c.ChainID, c.ReadAPIURL)
		}
		for _, a := range c.Adapters {
			if a.Tier != 0 {
				t.Errorf("chain %d: adapter %s is not Tier 0", c.ChainID, a.Name)
			}
		}
	}

	h, err := m.Select(296, true)
	if err != nil {
		t.Fatal(err)
	}
	if hedera.ChainID != 296 {
		t.Fatal("hedera record chain")
	}
	eqAddr(t, "296 factory", h.Factory, hedera.FrogVaultFactory)
	eqAddr(t, "296 adapter", h.Adapters[0].Address, hedera.OracleSwapAdapter)
	eqAddr(t, "296 house operator", h.HouseOperators[0], hedera.Operator)
	if h.Adapters[0].Encoding != route.EncodingTokenPair || h.Adapters[0].Quote != QuoteOracleSwap {
		t.Error("296 adapter encoding")
	}
	var demoAdapter string
	_ = json.Unmarshal(chains.Chains["296"].Demo["oracleSwapAdapter"], &demoAdapter)
	eqAddr(t, "296 adapter (chains.json)", h.Adapters[0].Address, demoAdapter)
	for _, tok := range h.Tokens {
		var d deployToken
		if err := json.Unmarshal(chains.Chains["296"].Demo[tok.Symbol], &d); err != nil {
			t.Fatalf("296 %s missing from chains.json demo", tok.Symbol)
		}
		eqAddr(t, "296 "+tok.Symbol, tok.Address, d.Address)
		eqAddr(t, "296 "+tok.Symbol+" feed", tok.Feed, d.ChainlinkUSDFeed)
		if tok.Decimals != d.Decimals {
			t.Errorf("296 %s decimals", tok.Symbol)
		}
	}
	if h.FeeMode != hederaCfg.Execution.FeeMode || h.ExecuteGasLimit > hederaCfg.Execution.MaxGas || h.RPCURLs[0] != hederaCfg.RPCURL {
		t.Error("296 fee mode, gas limit, or RPC differs from backend/config/hedera-testnet.json")
	}

	b, err := m.Select(84532, true)
	if err != nil {
		t.Fatal(err)
	}
	if baseSepolia.ChainID != 84532 || baseSepoliaPool.ChainID != 84532 {
		t.Fatal("base sepolia record chain")
	}
	eqAddr(t, "84532 factory", b.Factory, baseSepolia.FrogVaultFactory)
	eqAddr(t, "84532 adapter", b.Adapters[0].Address, baseSepolia.UniswapV3Adapter)
	eqAddr(t, "84532 QuoterV2", b.QuoterV2, baseCfg.Uniswap.QuoterV2)
	if b.Adapters[0].Quote != QuoteUniswapV3 || h.QuoterV2 != (common.Address{}) {
		t.Error("84532 must quote through QuoterV2, and 296 has none")
	}
	eqAddr(t, "84532 adapter (pool record)", b.Adapters[0].Address, baseSepoliaPool.UniswapV3Adapter)
	var baseDemoAdapter string
	_ = json.Unmarshal(chains.Chains["84532"].Demo["uniswapV3Adapter"], &baseDemoAdapter)
	eqAddr(t, "84532 adapter (chains.json)", b.Adapters[0].Address, baseDemoAdapter)
	if len(b.HouseOperators) != 1 || b.HouseOperators[0] != h.HouseOperators[0] {
		t.Error("84532 house operator differs from 296")
	}
	if b.Adapters[0].Encoding != route.EncodingV3Path || b.Adapters[0].DemoOnly {
		t.Error("84532 adapter encoding")
	}
	if len(b.Tokens) != 2 {
		t.Fatalf("84532 pins %d tokens, want the pool's tUSDC and tWBTC", len(b.Tokens))
	}
	eqAddr(t, "84532 tUSDC (pool record)", b.Tokens[0].Address, baseSepoliaPool.TUSDC)
	eqAddr(t, "84532 tWBTC (pool record)", b.Tokens[1].Address, baseSepoliaPool.TWBTC)
	for _, tok := range b.Tokens {
		var d deployToken
		if err := json.Unmarshal(chains.Chains["84532"].Demo[tok.Symbol], &d); err != nil {
			t.Fatalf("84532 %s missing from chains.json demo", tok.Symbol)
		}
		eqAddr(t, "84532 "+tok.Symbol, tok.Address, d.Address)
		eqAddr(t, "84532 "+tok.Symbol+" feed", tok.Feed, d.ChainlinkUSDFeed)
		if tok.Decimals != d.Decimals {
			t.Errorf("84532 %s decimals", tok.Symbol)
		}
	}
	if b.FeeMode != baseCfg.Execution.FeeMode || b.ExecuteGasLimit != baseCfg.Execution.MaxGas || b.RPCURLs[0] != baseCfg.RPCURL {
		t.Error("84532 fee mode, gas limit, or RPC differs from backend/config/base-sepolia.json")
	}
	if len(b.Adapters[0].Routes) != len(baseCfg.Uniswap.StaticRoutes) {
		t.Fatal("84532 routes differ from backend/config/base-sepolia.json")
	}
	for i, r := range baseCfg.Uniswap.StaticRoutes {
		p := b.Adapters[0].Routes[i]
		eqAddr(t, "route from", p.TokenIn, r.From)
		eqAddr(t, "route to", p.TokenOut, r.To)
		if p.Path != r.Path || r.Encoding != string(route.EncodingV3Path) {
			t.Errorf("route %d path differs", i)
		}
		if _, ok := b.Adapters[0].Route(p.TokenIn, p.TokenOut); !ok {
			t.Errorf("route %d does not validate", i)
		}
	}
}

func itoaU(n uint64) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestSelect(t *testing.T) {
	m := Pinned()
	for _, c := range []struct {
		id          uint64
		testnetOnly bool
		code        string
	}{
		{8453, true, "chain-not-testnet"},
		{8453, false, "chain-not-deployed"},
		{295, true, "chain-not-testnet"},
		{295, false, "chain-not-deployed"},
		{1, true, "chain-not-pinned"},
		{11155111, false, "chain-not-pinned"},
	} {
		_, err := m.Select(c.id, c.testnetOnly)
		if err == nil || !strings.HasPrefix(err.Error(), c.code+":") {
			t.Errorf("Select(%d, %v) = %v, want %s", c.id, c.testnetOnly, err, c.code)
		}
	}
	for _, id := range []uint64{296, 84532} {
		if _, err := m.Select(id, true); err != nil {
			t.Errorf("Select(%d): %v", id, err)
		}
	}
}

func TestAdapterRoute(t *testing.T) {
	h, _ := Pinned().Select(296, true)
	usdc, btc := h.Tokens[0].Address, h.Tokens[1].Address
	p, ok := h.Adapters[0].Route(usdc, btc)
	if !ok || len(p) != 40 {
		t.Fatal("token-pair route")
	}
	if _, ok := h.Adapters[0].Route(usdc, usdc); ok {
		t.Fatal("same-token route built")
	}
	b, _ := Pinned().Select(84532, true)
	if _, ok := b.Adapters[0].Route(usdc, btc); ok {
		t.Fatal("unpinned v3 route built")
	}
	if bp, ok := b.Adapters[0].Route(b.Tokens[0].Address, b.Tokens[1].Address); !ok || len(bp) != 43 {
		t.Fatal("84532 pinned v3 route")
	}
}

// ChainNotes are exactly the catalog's chain-group codes, and SettingsInvalidCodes its plan-group settings codes.
func TestCatalogCodeSets(t *testing.T) {
	var cat struct {
		Plan map[string]struct {
			Group string `json:"group"`
		} `json:"plan"`
	}
	readJSON(t, "schemas/reports/catalog.json", &cat)
	var chain, settingsCodes []string
	for code, e := range cat.Plan {
		switch {
		case e.Group == "chain":
			chain = append(chain, code)
		case e.Group == "plan" && !strings.HasPrefix(code, "plan-") && !strings.HasPrefix(code, "liveness-") && !strings.HasPrefix(code, "settings-"):
			settingsCodes = append(settingsCodes, code)
		}
	}
	for _, c := range []struct {
		name      string
		got, want []string
	}{{"ChainNotes", ChainNotes, chain}, {"SettingsInvalidCodes", SettingsInvalidCodes, settingsCodes}} {
		got := slices.Clone(c.got)
		slices.Sort(got)
		slices.Sort(c.want)
		if !slices.Equal(got, c.want) {
			t.Errorf("%s = %v, catalog = %v", c.name, got, c.want)
		}
	}
}
