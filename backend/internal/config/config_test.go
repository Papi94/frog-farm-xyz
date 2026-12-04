package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	_ "time/tzdata"
)

const (
	chainPath  = "../../config/base.json"
	paramsPath = "../../../schemas/examples/farmhands/stock-trader.v1/valid/base-nvda.json"
)

// testAPIKey is a low-entropy fake credential.
var testAPIKey = strings.Repeat("ts", 12)

func env(m map[string]string) Getenv { return func(k string) string { return m[k] } }

func TestBaseChainConfig(t *testing.T) {
	c, err := LoadChain(chainPath)
	if err != nil {
		t.Fatal(err)
	}
	if c.ChainID != 8453 || len(c.Tokens) != 2 || len(c.Uniswap.StaticRoutes) != 2 {
		t.Fatalf("unexpected config %+v", c)
	}
	if c.Execution.MaxFeePerGas() != 2_000_000_000 {
		t.Fatal("max fee")
	}
	if c.Execution.FeeMode != FeeModeEIP1559 {
		t.Fatalf("default fee mode %q", c.Execution.FeeMode)
	}
	if c.Preflight.OperatorGasTrades != DefaultOperatorGasTrades || len(c.Preflight.InventoryAdapters) != 0 {
		t.Fatalf("default preflight %+v", c.Preflight)
	}
	if c.Execution.FeedFutureSkew() != 30*time.Second {
		t.Fatalf("default feed future skew %s", c.Execution.FeedFutureSkew())
	}
}

func TestFeedFutureSkew(t *testing.T) {
	base, _ := os.ReadFile(chainPath)
	for _, v := range []int64{0, 5, 120} {
		var m map[string]any
		_ = json.Unmarshal(base, &m)
		m["execution"].(map[string]any)["feedFutureSkewSeconds"] = v
		b, _ := json.Marshal(m)
		c, err := ParseChain(b)
		if err != nil || c.Execution.FeedFutureSkew() != time.Duration(v)*time.Second {
			t.Fatalf("feedFutureSkewSeconds %d: %v %v", v, err, c.Execution.FeedFutureSkew())
		}
	}
}

func TestParseChainRejects(t *testing.T) {
	base, _ := os.ReadFile(chainPath)
	var m map[string]any
	_ = json.Unmarshal(base, &m)
	mutations := map[string]func(m map[string]any){
		"unknown field": func(m map[string]any) { m["operatorKey"] = "0x01" },
		"no chain id":   func(m map[string]any) { delete(m, "chainId") },
		"http api":      func(m map[string]any) { m["uniswap"].(map[string]any)["tradingApiUrl"] = "http://x" },
		"bad route": func(m map[string]any) {
			m["uniswap"].(map[string]any)["staticRoutes"].([]any)[0].(map[string]any)["path"] = "0xabc"
		},
		"route without encoding": func(m map[string]any) {
			delete(m["uniswap"].(map[string]any)["staticRoutes"].([]any)[0].(map[string]any), "encoding")
		},
		"unknown route encoding": func(m map[string]any) {
			m["uniswap"].(map[string]any)["staticRoutes"].([]any)[0].(map[string]any)["encoding"] = "v2-path"
		},
		"route in the wrong encoding": func(m map[string]any) {
			m["uniswap"].(map[string]any)["staticRoutes"].([]any)[0].(map[string]any)["encoding"] = "token-pair"
		},
		"route reversed": func(m map[string]any) {
			r := m["uniswap"].(map[string]any)["staticRoutes"].([]any)[0].(map[string]any)
			r["from"], r["to"] = r["to"], r["from"]
		},
		"route token not configured": func(m map[string]any) {
			r := m["uniswap"].(map[string]any)["staticRoutes"].([]any)[0].(map[string]any)
			r["encoding"], r["to"] = "token-pair", "0x0000000000000000000000000000000000000bb8"
			r["path"] = "0x833589fcd6edb6e08f4c7c32d4f71b54bda029130000000000000000000000000000000000000bb8"
		},
		"bad timezone":   func(m map[string]any) { m["marketHours"].(map[string]any)["timezone"] = "Mars/Olympus" },
		"bad weekday":    func(m map[string]any) { m["marketHours"].(map[string]any)["weekdays"] = []string{"Funday"} },
		"ttl too long":   func(m map[string]any) { m["execution"].(map[string]any)["decisionTtlSeconds"] = 5000 },
		"deadline < ttl": func(m map[string]any) { m["execution"].(map[string]any)["deadlineSeconds"] = 30 },
		"short address":  func(m map[string]any) { m["tokens"].([]any)[0].(map[string]any)["address"] = "0x1234" },
		"guarded zero": func(m map[string]any) {
			m["uniswap"].(map[string]any)["guardedAdapters"] = []any{"0x0000000000000000000000000000000000000000"}
		},
		"duplicate token":      func(m map[string]any) { m["tokens"] = append(m["tokens"].([]any), m["tokens"].([]any)[0]) },
		"no fee cap":           func(m map[string]any) { delete(m["execution"].(map[string]any), "maxFeePerGasWei") },
		"zero fee cap":         func(m map[string]any) { m["execution"].(map[string]any)["maxFeePerGasWei"] = "0" },
		"unknown fee mode":     func(m map[string]any) { m["execution"].(map[string]any)["feeMode"] = "legacy" },
		"gas trades above 100": func(m map[string]any) { m["preflight"] = map[string]any{"operatorGasTrades": 101} },
		"zero inventory adapter": func(m map[string]any) {
			m["preflight"] = map[string]any{"inventoryAdapters": []string{"0x0000000000000000000000000000000000000000"}}
		},
		"duplicate inventory adapter": func(m map[string]any) {
			a := "0xcfe85927E3A426608A8a69B5e907aF6349E172Ee"
			m["preflight"] = map[string]any{"inventoryAdapters": []string{a, a}}
		},
		"unknown preflight field": func(m map[string]any) { m["preflight"] = map[string]any{"minGasWei": "1"} },
		"negative feed skew":      func(m map[string]any) { m["execution"].(map[string]any)["feedFutureSkewSeconds"] = -1 },
		"feed skew above 120":     func(m map[string]any) { m["execution"].(map[string]any)["feedFutureSkewSeconds"] = 121 },
	}
	for name, f := range mutations {
		var c map[string]any
		_ = json.Unmarshal(base, &c)
		f(c)
		b, _ := json.Marshal(c)
		if _, err := ParseChain(b); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestLoad(t *testing.T) {
	cfg, err := Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(map[string]string{
		EnvTypesafeAPIKey: testAPIKey,
		EnvRPCURL:         "https://base.example.invalid/v1/rpc-key-0123456789",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.FeatureAgentProposals {
		t.Fatal("FEATURE_AGENT_PROPOSALS must default to false")
	}
	if cfg.TypesafeAPIKey.Value() != testAPIKey || cfg.AuditLog != DefaultAuditLog || cfg.TypesafeAPIURL != DefaultTypesafeAPIURL {
		t.Fatalf("unexpected config")
	}
	for _, s := range []string{fmt.Sprint(cfg), fmt.Sprintf("%+v", cfg), fmt.Sprintf("%#v", cfg)} {
		if strings.Contains(s, testAPIKey) || strings.Contains(s, "rpc-key-0123456789") {
			t.Fatalf("formatted config leaks a secret: %s", s)
		}
	}
	if b, _ := json.Marshal(cfg); strings.Contains(string(b), testAPIKey) {
		t.Fatal("JSON config leaks a secret")
	}
	if cfg.LockDir != "." {
		t.Fatalf("lock dir %q, want the audit log's directory", cfg.LockDir)
	}
	cfg, err = Load(Paths{ChainConfig: chainPath, Params: paramsPath, AuditLog: "/srv/fh/audit.jsonl"}, env(map[string]string{EnvTypesafeAPIKey: testAPIKey}))
	if err != nil || cfg.LockDir != "/srv/fh" {
		t.Fatalf("lock dir %q %v", cfg.LockDir, err)
	}
	cfg, err = Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(map[string]string{EnvTypesafeAPIKey: testAPIKey, EnvLockDir: "/run/farmhand"}))
	if err != nil || cfg.LockDir != "/run/farmhand" {
		t.Fatalf("lock dir from env %q %v", cfg.LockDir, err)
	}

	cfg, err = Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(map[string]string{
		EnvTypesafeAPIKey: testAPIKey, EnvFeatureAgentProposals: "true",
	}))
	if err != nil || !cfg.FeatureAgentProposals {
		t.Fatalf("flag parse: %v", err)
	}
	if _, err := Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(map[string]string{
		EnvTypesafeAPIKey: testAPIKey, EnvFeatureAgentProposals: "maybe",
	})); err == nil {
		t.Fatal("bad flag accepted")
	}
	if _, err := Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(nil)); err == nil {
		t.Fatal("jev without key accepted")
	}
}

func TestSecretFiles(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "key")
	if err := os.WriteFile(p, []byte(testAPIKey+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	vars := map[string]string{EnvTypesafeAPIKeyFile: p}
	if _, err := Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(vars)); err == nil {
		t.Fatal("group-readable secret file accepted")
	}
	_ = os.Chmod(p, 0o600)
	cfg, err := Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(vars))
	if err != nil || cfg.TypesafeAPIKey.Value() != testAPIKey {
		t.Fatalf("secret file: %v", err)
	}
	vars[EnvTypesafeAPIKey] = testAPIKey
	if _, err := Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(vars)); err == nil {
		t.Fatal("both value and file accepted")
	}
}

func TestCrossCheck(t *testing.T) {
	c, _ := LoadChain(chainPath)
	c.ChainID = 296
	if _, err := os.Stat(paramsPath); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	b, _ := json.Marshal(c)
	p := filepath.Join(dir, "chain.json")
	_ = os.WriteFile(p, b, 0o600)
	if _, err := Load(Paths{ChainConfig: p, Params: paramsPath}, env(map[string]string{EnvTypesafeAPIKey: testAPIKey})); err == nil {
		t.Fatal("chain mismatch accepted")
	}
}

func TestMarketHours(t *testing.T) {
	c, _ := LoadChain(chainPath)
	ny, _ := time.LoadLocation("America/New_York")
	cases := map[time.Time]bool{
		time.Date(2026, 12, 3, 9, 29, 0, 0, ny):  false,
		time.Date(2026, 12, 3, 9, 30, 0, 0, ny):  true,
		time.Date(2026, 12, 3, 15, 59, 0, 0, ny): true,
		time.Date(2026, 12, 3, 16, 0, 0, 0, ny):  false,
		time.Date(2026, 12, 5, 11, 0, 0, 0, ny):  false, // Saturday
	}
	for ts, want := range cases {
		if got := c.MarketHours.IsOpen(ts.UTC()); got != want {
			t.Errorf("%s: got %v", ts, got)
		}
	}
}

func TestMarketHoursAlwaysOpen(t *testing.T) {
	base, _ := os.ReadFile(chainPath)
	withHours := func(h any) []byte {
		var m map[string]any
		_ = json.Unmarshal(base, &m)
		if h == nil {
			delete(m, "marketHours")
		} else {
			m["marketHours"] = h
		}
		b, _ := json.Marshal(m)
		return b
	}
	c, err := ParseChain(withHours(map[string]any{"alwaysOpen": true}))
	if err != nil {
		t.Fatal(err)
	}
	ny, _ := time.LoadLocation("America/New_York")
	for _, ts := range []time.Time{
		time.Date(2026, 12, 5, 3, 0, 0, 0, ny),   // Saturday night
		time.Date(2026, 12, 6, 23, 59, 0, 0, ny), // Sunday
		time.Date(2026, 12, 3, 9, 29, 0, 0, ny),  // weekday pre-market
	} {
		if !c.MarketHours.IsOpen(ts) {
			t.Errorf("always-open market closed at %s", ts)
		}
	}
	if c.MarketHours.Timezone != "" {
		t.Fatal("defaults applied to an always-open market")
	}
	// Omitting marketHours keeps the US regular session.
	if c, err := ParseChain(withHours(nil)); err != nil || c.MarketHours.Timezone != "America/New_York" ||
		c.MarketHours.IsOpen(time.Date(2026, 12, 5, 11, 0, 0, 0, ny)) {
		t.Fatalf("default session %+v %v", c.MarketHours, err)
	}
	for name, h := range map[string]any{
		"alwaysOpen with timezone": map[string]any{"alwaysOpen": true, "timezone": "UTC"},
		"alwaysOpen with weekdays": map[string]any{"alwaysOpen": true, "weekdays": []string{"Mon"}},
		"alwaysOpen with hours":    map[string]any{"alwaysOpen": true, "open": "00:00", "close": "23:59"},
		"alwaysOpen as a string":   map[string]any{"alwaysOpen": "true"},
	} {
		if _, err := ParseChain(withHours(h)); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestSecretsCoverRPCURLParts(t *testing.T) {
	query := strings.Repeat("q", 20)
	pathKey := strings.Repeat("p", 20)
	pass := strings.Repeat("w", 12)
	rpc := "https://user:" + pass + "@rpc.example.invalid/v2/" + pathKey + "?network=base&dkey=" + query
	cfg, err := Load(Paths{ChainConfig: chainPath, Params: paramsPath}, env(map[string]string{
		EnvTypesafeAPIKey: testAPIKey, EnvRPCURL: rpc,
	}))
	if err != nil {
		t.Fatal(err)
	}
	got := strings.Join(cfg.Secrets(), "\n")
	for _, want := range []string{rpc, query, pathKey, pass, testAPIKey} {
		if !strings.Contains(got, want) {
			t.Errorf("Secrets() misses a credential part of length %d", len(want))
		}
	}
}

func TestOpenRouterKey(t *testing.T) {
	orParams := "../../../schemas/examples/farmhands/stock-trader.v1/valid/openrouter.json"
	if _, err := Load(Paths{ChainConfig: chainPath, Params: orParams}, env(nil)); err == nil {
		t.Fatal("openrouter without a key accepted")
	}
	dir := t.TempDir()
	p := filepath.Join(dir, "openrouter.key")
	if err := os.WriteFile(p, []byte(testAPIKey+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	vars := map[string]string{EnvOpenRouterAPIKeyFile: p}
	if _, err := Load(Paths{ChainConfig: chainPath, Params: orParams}, env(vars)); err == nil {
		t.Fatal("group-readable key file accepted")
	}
	_ = os.Chmod(p, 0o600)
	cfg, err := Load(Paths{ChainConfig: chainPath, Params: orParams}, env(vars))
	if err != nil || cfg.OpenRouterAPIKey.Value() != testAPIKey {
		t.Fatalf("key file: %v", err)
	}
	found := false
	for _, s := range cfg.Secrets() {
		found = found || s == testAPIKey
	}
	if !found {
		t.Error("the OpenRouter key is not registered with the redactor")
	}
	if strings.Contains(fmt.Sprintf("%+v %#v", cfg, cfg), testAPIKey) {
		t.Error("formatted config leaks the OpenRouter key")
	}
	cfg, err = Load(Paths{ChainConfig: chainPath, Params: orParams}, env(map[string]string{EnvOpenRouterAPIKey: testAPIKey}))
	if err != nil || cfg.OpenRouterAPIKey.Value() != testAPIKey {
		t.Fatalf("key env: %v", err)
	}
	vars[EnvOpenRouterAPIKey] = testAPIKey
	if _, err := Load(Paths{ChainConfig: chainPath, Params: orParams}, env(vars)); err == nil {
		t.Fatal("both value and file accepted")
	}
}

func TestLoadFleet(t *testing.T) {
	env := func(m map[string]string) Getenv { return func(k string) string { return m[k] } }
	state := t.TempDir()
	base := map[string]string{EnvChainConfig: "../../config/hedera-testnet.json", EnvIndexerURL: "https://indexer.example",
		EnvStateDir: state}
	f, err := LoadFleet(FleetPaths{}, env(base))
	if err != nil {
		t.Fatal(err)
	}
	if f.Chain.ChainID != 296 || f.LockDir != state || f.OpenRouterAPIKey.IsSet() || f.RPCURL.Value() != "https://testnet.hashio.io/api" {
		t.Fatalf("fleet config %+v", f)
	}
	for name, edit := range map[string]func(m map[string]string){
		"no indexer":                  func(m map[string]string) { delete(m, EnvIndexerURL) },
		"http indexer":                func(m map[string]string) { m[EnvIndexerURL] = "http://indexer.example" },
		"indexer with path":           func(m map[string]string) { m[EnvIndexerURL] = "https://indexer.example/v1" },
		"indexer with userinfo":       func(m map[string]string) { m[EnvIndexerURL] = "https://u:p@indexer.example" },
		"relative state dir":          func(m map[string]string) { m[EnvStateDir] = "state" },
		"no state dir":                func(m map[string]string) { delete(m, EnvStateDir) },
		"reporter key without ingest": func(m map[string]string) { m[EnvReporterKeyFile] = "/secure/reporter.key" },
		"authorization file":          func(m map[string]string) { m[EnvReporterAuthorizationFile] = "/secure/auth.json" },
		"reporting without operator key": func(m map[string]string) {
			m[EnvReporterKeyFile], m[EnvIndexerIngestURL] = "/secure/reporter.key", "http://100.101.102.103:8081"
		},
		"both openrouter vars": func(m map[string]string) {
			m[EnvOpenRouterAPIKey], m[EnvOpenRouterAPIKeyFile] = "x", "/nonexistent"
		},
	} {
		m := map[string]string{}
		for k, v := range base {
			m[k] = v
		}
		edit(m)
		if _, err := LoadFleet(FleetPaths{}, env(m)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	for _, ok := range []string{"http://127.0.0.1:8080", "http://100.101.102.103:8080", "http://localhost:8080/", "https://indexer.example"} {
		if err := CheckIndexerURL(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
}
