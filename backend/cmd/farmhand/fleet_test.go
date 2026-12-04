package main

import (
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sources"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate"
	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/testutil"
)

// The fleet refuses bad bounds and incomplete configuration before it dials the RPC or reads a key.
func TestFleetFlags(t *testing.T) {
	t.Setenv(config.EnvChainConfig, "")
	t.Setenv(config.EnvIndexerURL, "")
	t.Setenv(config.EnvStateDir, "")
	state := t.TempDir()
	cases := []struct {
		args []string
		want string
	}{
		{[]string{"--interval", "10s"}, "--interval"},
		{[]string{"--interval", "1m", "--tick-window", "2m"}, "--tick-window"},
		{[]string{"--max-vaults", "0"}, "--max-vaults"},
		{[]string{"--hire-watch", "500ms"}, "--hire-watch"},
		{[]string{"--hire-watch", "5m"}, "--hire-watch"},
		{[]string{"--hire-watch-range", "0"}, "--hire-watch-range"},
		{[]string{"stray"}, "unexpected argument"},
		{[]string{"--indexer-url", "https://i.example", "--state-dir", state}, "--chain-config"},
		{[]string{"--chain-config", "../../config/hedera-testnet.json", "--state-dir", state}, "--indexer-url"},
		{[]string{"--chain-config", "../../config/hedera-testnet.json", "--indexer-url", "https://i.example"}, "--state-dir"},
		// hedera-testnet.json's receipt timeout (120s) and provider timeout (20s) leave no room in a 1-minute window.
		{[]string{"--chain-config", "../../config/hedera-testnet.json", "--indexer-url", "https://i.example", "--state-dir", state,
			"--interval", "1m"}, "per-unit reserve"},
	}
	for _, c := range cases {
		err := runFleet(c.args)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%v: got %v, want %q", c.args, err, c.want)
		}
	}
}

// A dry run never signs reports: the fleet refuses REPORTER_KEY_FILE with --dry-run before it dials anything.
func TestFleetDryRunRefusesReporting(t *testing.T) {
	t.Setenv(config.EnvReporterKeyFile, "/secure/reporter.key")
	t.Setenv(config.EnvIndexerIngestURL, "http://100.101.102.103:8081")
	t.Setenv(config.EnvOperatorKeyFile, "/secure/operator.key")
	err := runFleet([]string{"--chain-config", "../../config/hedera-testnet.json", "--indexer-url", "https://i.example",
		"--state-dir", t.TempDir(), "--dry-run", "--operator", "0x8959eCE1CC5B6B330598141D82258E96c45Fd05b"})
	if err == nil || !strings.Contains(err.Error(), "--dry-run does not send signed reports") {
		t.Fatalf("got %v", err)
	}
}

// Every Hedera basket token maps to its Coinbase market, so no unit holds market-unknown.
func TestReferenceMarketsForHederaTokens(t *testing.T) {
	ch, err := config.LoadChain("../../config/hedera-testnet.json")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"tWBTC": "BTC-USD", "tWETH": "ETH-USD", "tHBAR": "HBAR-USD", "tLINK": "LINK-USD"}
	for _, tok := range ch.Tokens {
		if tok.Symbol == "tUSDC" {
			continue
		}
		m, ok := referenceMarket(tok.Symbol)
		if !ok || m != want[tok.Symbol] {
			t.Errorf("%s: %q %v, want %q", tok.Symbol, m, ok, want[tok.Symbol])
		}
	}
}

// The production source factory builds a source for every signal a unit's engine needs, with the News Gate on, for
// both roster Farmhands. Nothing is fetched here: the fleet tests serve recorded signals instead.
func TestFleetProductionSources(t *testing.T) {
	const stable, asset = "0x600d1f5c7116e9b9001fd8d633446f902c8be5fb", "0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1"
	docs := map[string]string{
		"trench-digger": `{"assets":["` + asset + `"],"buySize":"10","chainId":296,"cooldownHours":6,"farmhand":"trench-digger",` +
			`"maxBuysPerDay":4,"maxSourceGapPct":2,"priceSource":"coinbase","rulebook":"trench-digger-1.0.0","schemaVersion":"1",` +
			`"stable":"` + stable + `","triggers":[{"kind":"drop24hPct","pct":5}]}`,
		"weathervane": `{"asset":"` + asset + `","chainId":296,"decisionModel":"off","farmhand":"weathervane","hysteresisPct":3,` +
			`"lossParkPct":12,"maDays":50,"newsGate":"on","onPark":"hold","rebalanceBandPct":10,"resumeNonce":0,` +
			`"riskOnSharePct":60,"rulebook":"regime-switch-2.0.0","schemaVersion":"2","stable":"` + stable + `"}`,
	}
	factory := fleetSources(sources.NewHTTP(sources.CoinbaseHost), testutil.New(1), -1)
	feed := common.HexToAddress("0x058fE79CB5775d4b167920Ca6036B824805A9ABd")
	for name, doc := range docs {
		spec, ok := sdk.Lookup(name)
		if !ok {
			t.Fatalf("%s not registered", name)
		}
		eng, err := sdk.NewEngine(spec, []byte(doc), sdk.Options{})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		srcs, err := factory(eng, "BTC-USD", feed)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		have := map[string]bool{}
		for _, s := range srcs {
			have[s.Name()] = true
		}
		for _, n := range eng.Signals() {
			if !have[n.Key("BTC-USD")] {
				t.Errorf("%s: no source for %s (have %v)", name, n.Key("BTC-USD"), have)
			}
		}
		for _, role := range []string{newsgate.RoleCalendar, newsgate.RoleHacks, newsgate.RoleUSDT, newsgate.RoleGDELT} {
			if !have[role] {
				t.Errorf("%s: News Gate on but no %s source", name, role)
			}
		}
	}
}

// The CLI gives the fleet its --interval as the tick interval, separate from --tick-window, so nextCheckAt is one
// interval on (internal/fleet TestFleetNextCheckAtUsesInterval).
func TestFleetScheduleSetsInterval(t *testing.T) {
	c := fleetSchedule(5*time.Minute, 2*time.Minute, time.Minute)
	if c.Interval != 5*time.Minute || c.Window != 2*time.Minute || c.VaultReserve != time.Minute {
		t.Fatalf("schedule %s %s %s", c.Interval, c.Window, c.VaultReserve)
	}
}
