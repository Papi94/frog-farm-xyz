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
// factory must match the chain's deployment record.
func TestTestnetConfigs(t *testing.T) {
	noEnv := func(string) string { return "" }
	records := map[string]string{
		"indexer.hedera-testnet.json": "296/hedera-demo-1796328065.json",
		"indexer.base-sepolia.json":   "84532/deploy-1796327008.json",
	}
	for name, record := range records {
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
			ChainID uint64         `json:"chainId"`
			Factory common.Address `json:"frogVaultFactory"`
		}
		if err := json.Unmarshal(b, &rec); err != nil {
			t.Fatal(err)
		}
		if rec.ChainID != local.ChainID || rec.Factory != local.Factory {
			t.Errorf("%s: chain or factory differs from deploy/records/%s", name, record)
		}
	}
}
