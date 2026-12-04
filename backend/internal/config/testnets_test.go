package config

import (
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
)

// The testnet chain configs must route exactly the bytes the deployed vaults' grants allow. The hashes are the
// routeHashes in each grant's GrantCreated event, read with cast on 2026-12-04:
//   - chain 296, vault 0xc9Ba16C1BE988E2D541948dcc09f68B096872E25: grants 1 and 3 (tUSDC to tWBTC) and grant 2 (tWBTC
//     to tUSDC) through the OracleSwapAdapter;
//   - chain 84532, vault 0xdaEF0Be67d14959824D99ED4Dc8B51fABd58DfaC: grant 5 (tUSDC to tWBTC) through UniswapV3Adapter
//     and the tUSDC/tWBTC 0.05 percent pool, read on 2026-12-05.
func TestTestnetChainConfigs(t *testing.T) {
	cases := []struct {
		file, params string
		chainID      uint64
		feeMode      string
		encoding     route.Encoding
		routeHashes  map[string]string // "from>to" symbol pair to route hash
		inventory    []common.Address
	}{
		{
			file: "../../config/hedera-testnet.json", params: "../../../schemas/examples/farmhands/stock-trader.v1/valid/hedera-testnet-twbtc.json",
			chainID: 296, feeMode: FeeModeLegacyGasPrice, encoding: route.EncodingTokenPair,
			routeHashes: map[string]string{
				"tUSDC>tWBTC": "0xc2c225540bedd21069b704edef7247759da198ab012fcb8b0d147835f74a4190",
				"tWBTC>tUSDC": "0xcf0b3b5b9efb0e541091c4485548947ea46962e6b1640dce49d37716126ddb5f",
				// The basket tokens from deploy/chains.json (demo), for hosted Trench Digger and Weathervane hires:
				// keccak256 of the 40-byte token-pair route, the hash a hire grants for the OracleSwapAdapter.
				"tUSDC>tWETH": "0x5999b212d5cb85d643573ce1a9e9ef3ff7449ff3b0861ab8fbcd939cde742e39",
				"tWETH>tUSDC": "0x70685755375022a4f6680ca7676db1947101c1af2cfcb2adb3cd9ed8103ce373",
				"tUSDC>tHBAR": "0x82d41c3dd6b33c636d9079764212234ee920f1835b48a7456bad75bfa09c2cbe",
				"tHBAR>tUSDC": "0x1e7d194eb18e37ee9f01da4f6038621c6f8bf0d63a2901082d44867804ecd94d",
				"tUSDC>tLINK": "0x0c3a02811762903a9a31cd6a1d6143b8ac536bfe0e85cc9b405dcf2249bcc4d6",
				"tLINK>tUSDC": "0xe1a2f836e3a3054d4d027079b855e08c6f1ea501a126664f9c9ea7af58ac43de",
			},
			inventory: []common.Address{common.HexToAddress("0xcfe85927E3A426608A8a69B5e907aF6349E172Ee")},
		},
		{
			file: "../../config/base-sepolia.json", params: "../../../schemas/examples/farmhands/stock-trader.v1/valid/base-sepolia-twbtc.json",
			chainID: 84532, feeMode: FeeModeEIP1559, encoding: route.EncodingV3Path,
			// The demo tokens through UniswapV3Adapter and Frog Farm's tUSDC/tWBTC 0.05 percent pool
			// (deploy/records/84532/uniswap-pool-1796412046.json). Grant 5 of vault 0xdaEF0Be67d14959824D99ED4Dc8B51fABd58DfaC
			// (Trench Digger hire tx 0x0159991a58a4db0e1c0e5e39a1bcd217010e4754fb0695245d7ca1f883655a53) carries the buy hash.
			routeHashes: map[string]string{
				"tUSDC>tWBTC": "0xa1ae01e88b2a4d815d9d011d107f789d23cfd133cd7c9904316862e0f77e671b",
				"tWBTC>tUSDC": "0x0dfda8601b165bddc3a172522affeac6807798db06fe23ea933c88c60b7bccf4",
			},
		},
	}
	for _, c := range cases {
		t.Run(c.file, func(t *testing.T) {
			ch, err := LoadChain(c.file)
			if err != nil {
				t.Fatal(err)
			}
			if ch.ChainID != c.chainID || ch.Execution.FeeMode != c.feeMode || ch.SequencerUptimeFeed != (common.Address{}) {
				t.Fatalf("chain %d fee mode %s sequencer %s", ch.ChainID, ch.Execution.FeeMode, ch.SequencerUptimeFeed)
			}
			// Crypto pairs trade around the clock.
			if !ch.MarketHours.AlwaysOpen || !ch.MarketHours.IsOpen(time.Date(2026, 12, 6, 3, 0, 0, 0, time.UTC)) {
				t.Fatal("testnet crypto market must be always open")
			}
			if ch.Preflight.OperatorGasTrades != 5 || len(ch.Preflight.InventoryAdapters) != len(c.inventory) {
				t.Fatalf("preflight %+v", ch.Preflight)
			}
			for i, a := range c.inventory {
				if ch.Preflight.InventoryAdapters[i] != a {
					t.Fatalf("inventory adapter %s", ch.Preflight.InventoryAdapters[i])
				}
			}
			if len(ch.Uniswap.StaticRoutes) != len(c.routeHashes) {
				t.Fatalf("%d static routes", len(ch.Uniswap.StaticRoutes))
			}
			for _, sr := range ch.Uniswap.StaticRoutes {
				r, err := sr.Route()
				if err != nil {
					t.Fatal(err)
				}
				in, _ := ch.Token(r.TokenIn)
				out, _ := ch.Token(r.TokenOut)
				want, ok := c.routeHashes[in.Symbol+">"+out.Symbol]
				if !ok || r.Encoding != c.encoding || route.Hash(r.Path).Hex() != want {
					t.Fatalf("%s>%s: encoding %s hash %s, want %s", in.Symbol, out.Symbol, r.Encoding, route.Hash(r.Path).Hex(), want)
				}
			}
			p, err := params.Load(c.params)
			if err != nil {
				t.Fatal(err)
			}
			if err := CrossCheck(ch, p); err != nil {
				t.Fatal(err)
			}
			if p.MarketHoursOnly || p.Provider.Name != "mock" {
				t.Fatal("testnet example params must not wait for stock hours and must use the mock provider")
			}
		})
	}
}
