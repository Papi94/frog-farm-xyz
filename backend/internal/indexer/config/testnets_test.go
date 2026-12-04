package config

import (
	"encoding/json"
	"os"
	"path/filepath"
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
	cases := []struct {
		name, record string
		startBlock   uint64
	}{
		{"indexer.hedera-testnet.json", "296/hedera-demo-1796328065.json", 43891186},
		{"indexer.base-sepolia.json", "84532/deploy-1796327008.json", 67025755},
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
		}
		if local.ChainID != hosted.ChainID || local.Factory != hosted.Factory || local.StartBlock != hosted.StartBlock {
			t.Errorf("%s: local and hosted configs bind different chains, factories, or start blocks", name)
		}
		if hosted.DataDir != "/data" || hosted.ReadAPI.Listen != "0.0.0.0:8080" || hosted.Ingest.Listen != "127.0.0.1:8081" {
			t.Errorf("hosted/%s: want dataDir /data, readApi 0.0.0.0:8080, ingest 127.0.0.1:8081", name)
		}
		b, err := os.ReadFile(filepath.Join("../../../../deploy/records", record))
		if err != nil {
			t.Fatal(err)
		}
		var rec struct {
			ChainID     uint64         `json:"chainId"`
			Factory     common.Address `json:"frogVaultFactory"`
			BlockNumber uint64         `json:"blockNumber"`
			Operator    common.Address `json:"operator"`
		}
		if err := json.Unmarshal(b, &rec); err != nil {
			t.Fatal(err)
		}
		if rec.ChainID != local.ChainID || rec.Factory != local.Factory {
			t.Errorf("%s: chain or factory differs from deploy/records/%s", name, record)
		}
		// The house operator named by the deployment record is a house operator in both configs (PLAN 2.2).
		if rec.Operator != (common.Address{}) {
			for _, c := range []Config{local, hosted} {
				if len(c.HouseOperators) != 1 || c.HouseOperators[0] != rec.Operator {
					t.Errorf("%s: houseOperators %v, want the deployment record's operator %s", name, c.HouseOperators, rec.Operator)
				}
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
