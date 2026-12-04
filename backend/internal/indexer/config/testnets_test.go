package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

// TestTestnetConfigs loads every committed testnet config. The local and hosted config for a chain must bind the
// same chain, factory, and start block, because the store refuses a data directory created with other values. The
// factory must match the chain's deployment record, and the start block must be the factory's deployment block.
func TestTestnetConfigs(t *testing.T) {
	noEnv := func(string) string { return "" }
	// The deployment records list the factory deployment transaction but not its block. Their blockNumber is
	// earlier than the deployment (43891162 and 67025697), so the start blocks are fixed here. Each is the
	// blockNumber of that transaction's receipt (cast receipt <hash> blockNumber):
	//   296:   0x9e8b934768757733ef238ace7493aa4cac0cfca53c1d6302a62d7f2877458377 -> 43891186
	//   84532: 0xcd08fdddffbf8fbbf7cbff916f41e3b82a035d734610652c9493fca7a8aec8c8 -> 67025755
	// Hedera has deterministic finality, so its indexer waits 3 blocks (the margin covers Hashio node lag) and a new
	// hire reaches the indexer within seconds; Base Sepolia keeps 10.
	// Every testnet config lists the hosted Farmhand operator, the house operator of the Hedera demo record, and the
	// chain's demo stable. demo is the record that deployed the demo tokens; deploy/chains.json must agree with it on
	// the stable's address and decimals.
	house := readRecord(t, "296/hedera-demo-1796328065.json").Operator
	if house == (common.Address{}) {
		t.Fatal("deploy/records/296/hedera-demo-1796328065.json names no operator")
	}
	cases := []struct {
		name, record, demo string
		startBlock         uint64
		confirmations      uint64
	}{
		{"indexer.hedera-testnet.json", "296/hedera-demo-1796328065.json", "296/hedera-demo-1796328065.json", 43891186, 3},
		{"indexer.base-sepolia.json", "84532/deploy-1796327008.json", "84532/uniswap-pool-1796412046.json", 67025755, 10},
	}
	for _, tc := range cases {
		name, record := tc.name, tc.record
		local, err := Load(filepath.Join("../../../config", name), noEnv)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		hosted, err := Load(filepath.Join("../../../config/hosted", name), noEnv)
		if err != nil {
			t.Fatalf("hosted/%s: %v", name, err)
		}
		for _, c := range []Config{local, hosted} {
			// Ingest stays on loopback until the tailnet listener is set up.
			if err := CheckIngestAddress(c.Ingest.Listen, false); err != nil {
				t.Errorf("%s: %v", name, err)
			}
			if c.Confirmations != tc.confirmations {
				t.Errorf("%s: confirmations %d, want %d", name, c.Confirmations, tc.confirmations)
			}
		}
		if local.ChainID != hosted.ChainID || local.Factory != hosted.Factory || local.StartBlock != hosted.StartBlock {
			t.Errorf("%s: local and hosted configs bind different chains, factories, or start blocks", name)
		}
		if hosted.DataDir != "/data" || hosted.ReadAPI.Listen != "0.0.0.0:8080" || hosted.Ingest.Listen != "127.0.0.1:8081" {
			t.Errorf("hosted/%s: want dataDir /data, readApi 0.0.0.0:8080, ingest 127.0.0.1:8081", name)
		}
		rec := readRecord(t, record)
		if rec.ChainID != local.ChainID || rec.Factory != local.Factory {
			t.Errorf("%s: chain or factory differs from deploy/records/%s", name, record)
		}
		tUSDC := readRecord(t, tc.demo).stable()
		if tUSDC == (common.Address{}) {
			t.Fatalf("deploy/records/%s names no tUSDC", tc.demo)
		}
		want := chainToken(t, tc.record[:strings.Index(tc.record, "/")], "tUSDC")
		if want.Address != tUSDC {
			t.Errorf("deploy/chains.json tUSDC %s differs from deploy/records/%s %s", want.Address, tc.demo, tUSDC)
		}
		for _, c := range []Config{local, hosted} {
			if len(c.HouseOperators) != 1 || c.HouseOperators[0] != house {
				t.Errorf("%s: houseOperators %v, want the house operator %s", name, c.HouseOperators, house)
			}
			if len(c.Stables) != 1 || c.Stables[0].Address != tUSDC || c.Stables[0].Decimals == nil ||
				*c.Stables[0].Decimals != want.Decimals {
				t.Errorf("%s: stables %+v, want tUSDC %s with %d decimals", name, c.Stables, tUSDC, want.Decimals)
			}
		}
		if local.StartBlock != tc.startBlock {
			t.Errorf("%s: startBlock %d, want the factory deployment block %d", name, local.StartBlock, tc.startBlock)
		}
		if rec.BlockNumber > tc.startBlock {
			t.Errorf("%s: deploy/records/%s blockNumber %d is after startBlock %d", name, record, rec.BlockNumber, tc.startBlock)
		}
	}
}

// deployRecord holds the fields TestTestnetConfigs reads from a deployment record. tUSDC is an address in the Hedera
// demo record and an object with an address in the testnet demo records.
type deployRecord struct {
	ChainID     uint64          `json:"chainId"`
	Factory     common.Address  `json:"frogVaultFactory"`
	BlockNumber uint64          `json:"blockNumber"`
	Operator    common.Address  `json:"operator"`
	TUSDC       json.RawMessage `json:"tUSDC"`
}

func (r deployRecord) stable() common.Address {
	var a common.Address
	if json.Unmarshal(r.TUSDC, &a) == nil {
		return a
	}
	var obj struct {
		Address common.Address `json:"address"`
	}
	_ = json.Unmarshal(r.TUSDC, &obj)
	return obj.Address
}

func readRecord(t *testing.T, rel string) deployRecord {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("../../../../deploy/records", rel))
	if err != nil {
		t.Fatal(err)
	}
	var rec deployRecord
	if err := json.Unmarshal(b, &rec); err != nil {
		t.Fatalf("deploy/records/%s: %v", rel, err)
	}
	return rec
}

type chainTokenInfo struct {
	Address  common.Address `json:"address"`
	Decimals uint8          `json:"decimals"`
}

// chainToken reads a demo token of chain id from deploy/chains.json.
func chainToken(t *testing.T, id, symbol string) chainTokenInfo {
	t.Helper()
	b, err := os.ReadFile("../../../../deploy/chains.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Chains map[string]struct {
			Demo map[string]json.RawMessage `json:"demo"`
		} `json:"chains"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	var tok chainTokenInfo
	raw, ok := doc.Chains[id].Demo[symbol]
	if !ok || json.Unmarshal(raw, &tok) != nil || tok.Address == (common.Address{}) {
		t.Fatalf("deploy/chains.json has no demo %s on chain %s", symbol, id)
	}
	return tok
}
