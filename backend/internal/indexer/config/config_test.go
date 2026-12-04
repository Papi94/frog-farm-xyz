package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckIngestAddress(t *testing.T) {
	for _, ok := range []string{
		"100.101.102.103:8081", // tailnet IPv4
		"[fd7a:115c:a1e0::1]:8081",
		"127.0.0.1:8081",
		"[::1]:8081",
		"10.0.0.5:8081",
		"192.168.1.10:8081",
	} {
		if err := CheckIngestAddress(ok, false); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	for _, bad := range []string{
		"0.0.0.0:8081",
		"[::]:8081",
		":8081",
		"203.0.113.5:8081",
		"[2001:db8::1]:8081",
		"indexer.example.org:8081",
		"localhost:8081",
		"[::ffff:0.0.0.0]:8081",
		"8081",
	} {
		if err := CheckIngestAddress(bad, false); err == nil {
			t.Errorf("%s: accepted without --allow-public-ingest", bad)
		}
	}
	for _, public := range []string{"0.0.0.0:8081", "[::]:8081", ":8081", "203.0.113.5:8081"} {
		if err := CheckIngestAddress(public, true); err != nil {
			t.Errorf("%s with --allow-public-ingest: %v", public, err)
		}
	}
}

func TestExampleConfigLoads(t *testing.T) {
	cfg, err := Load("../../../config/indexer.example.json", func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ChainID != 31337 || cfg.RPCURL.Value() != "http://127.0.0.1:8545" || cfg.RPCURL.String() == cfg.RPCURL.Value() {
		t.Fatalf("%+v", cfg)
	}
	if err := CheckIngestAddress(cfg.Ingest.Listen, false); err != nil {
		t.Fatal(err)
	}
}

func TestLoadRejects(t *testing.T) {
	base, err := os.ReadFile("../../../config/indexer.example.json")
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string]string{
		"unknown field":    strings.Replace(string(base), `"chainId"`, `"chainID2": 1, "chainId"`, 1),
		"plain http rpc":   strings.Replace(string(base), "http://127.0.0.1:8545", "http://rpc.example.org", 1),
		"zero factory":     strings.Replace(string(base), "0x5FbDB2315678afecb367f032d93F642f64180aa3", "0x0000000000000000000000000000000000000000", 1),
		"same listeners":   strings.Replace(string(base), "127.0.0.1:8080", "127.0.0.1:8081", 1),
		"wildcard cors":    strings.Replace(string(base), "http://localhost:3000", "*", 1),
		"huge block range": strings.Replace(string(base), `"maxBlockRange": 2000`, `"maxBlockRange": 1000000`, 1),
	}
	for name, body := range cases {
		path := filepath.Join(t.TempDir(), "c.json")
		os.WriteFile(path, []byte(body), 0o600)
		if _, err := Load(path, func(string) string { return "" }); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// The environment overrides the file's RPC URL and gets the same scheme rules.
	path := filepath.Join(t.TempDir(), "c.json")
	os.WriteFile(path, base, 0o600)
	env := func(k string) string {
		if k == EnvRPCURL {
			return "http://rpc.example.org/key"
		}
		return ""
	}
	if _, err := Load(path, env); err == nil {
		t.Error("accepted a plain-http remote RPC URL from the environment")
	}
}

func TestPlanConfig(t *testing.T) {
	base, err := os.ReadFile("../../../config/indexer.example.json")
	if err != nil {
		t.Fatal(err)
	}
	f, err := Parse(base)
	if err != nil {
		t.Fatal(err)
	}
	if pc := f.PlanConfig(); len(pc.HouseOperators) != 0 || pc.MinTradeUsdE6 == nil || pc.MinTradeUsdE6.String() != "5000000" {
		t.Fatalf("defaults: %+v", pc)
	}
	op, usdc := "0x8959eCE1CC5B6B330598141D82258E96c45Fd05b", "0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb"
	with := func(extra string) []byte {
		s := strings.TrimSpace(string(base))
		return []byte(s[:len(s)-1] + "," + extra + "}")
	}
	f, err = Parse(with(`"houseOperators": ["` + op + `"], "stables": [{"address": "` + usdc + `", "decimals": 6}], "minTradeUsdE6": "1000000"`))
	if err != nil {
		t.Fatal(err)
	}
	pc := f.PlanConfig()
	if len(pc.HouseOperators) != 1 || pc.HouseOperators[0].Hex() != op || len(pc.Stables) != 1 || pc.Stables[0].Decimals != 6 ||
		pc.MinTradeUsdE6.String() != "1000000" {
		t.Fatalf("%+v", pc)
	}
	for name, extra := range map[string]string{
		"zero operator":     `"houseOperators": ["0x0000000000000000000000000000000000000000"]`,
		"repeated operator": `"houseOperators": ["` + op + `", "` + op + `"]`,
		"repeated stable":   `"stables": [{"address": "` + usdc + `", "decimals": 6}, {"address": "` + usdc + `", "decimals": 6}]`,
		"huge decimals":     `"stables": [{"address": "` + usdc + `", "decimals": 77}]`,
		"missing decimals":  `"stables": [{"address": "` + usdc + `"}]`,
		"null decimals":     `"stables": [{"address": "` + usdc + `", "decimals": null}]`,
		"number min trade":  `"minTradeUsdE6": 5000000`,
		"signed min trade":  `"minTradeUsdE6": "-1"`,
		"unknown stable":    `"stables": [{"address": "` + usdc + `", "decimals": 6, "symbol": "x"}]`,
	} {
		if _, err := Parse(with(extra)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// An explicit 0 is a real value (a whole-unit token) and is kept.
	f, err = Parse(with(`"stables": [{"address": "` + usdc + `", "decimals": 0}]`))
	if err != nil {
		t.Fatal(err)
	}
	if pc := f.PlanConfig(); len(pc.Stables) != 1 || pc.Stables[0].Decimals != 0 {
		t.Fatalf("explicit 0 decimals: %+v", pc.Stables)
	}
}
