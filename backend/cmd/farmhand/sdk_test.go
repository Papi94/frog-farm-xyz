package main

import (
	"flag"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/farmhand"
)

func TestReferenceMarket(t *testing.T) {
	for sym, want := range map[string]string{"tWBTC": "BTC-USD", "cbBTC": "BTC-USD", "WETH": "ETH-USD", "BTC": "BTC-USD", "tHBAR": "HBAR-USD"} {
		if got, ok := referenceMarket(sym); !ok || got != want {
			t.Errorf("%s: %s %v", sym, got, ok)
		}
	}
	for _, sym := range []string{"NVDAc", "tUSDC", "", "t"} {
		if _, ok := referenceMarket(sym); ok {
			t.Errorf("%s mapped", sym)
		}
	}
}

func TestSDKFlags(t *testing.T) {
	if !strings.Contains(strings.Join(sdk.Names(), ","), "trench-digger") || !strings.Contains(strings.Join(sdk.Names(), ","), "schedule-buyer") {
		t.Fatalf("plugins not linked: %v", sdk.Names())
	}
	if r := sdk.Roster(); len(r) != 2 || r[0] != "trench-digger" || r[1] != "weathervane" {
		t.Fatalf("default roster = %v", r)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	parse := func(args ...string) *sdkOptions {
		fs := flag.NewFlagSet("t", flag.ContinueOnError)
		o := registerSDKFlags(fs)
		if err := fs.Parse(args); err != nil {
			t.Fatal(err)
		}
		return o
	}
	fh := &farmhand.Farmhand{}
	if err := parse().attach(fh, config.Config{}, nil, nil, logger); err != nil || fh.SDK != nil {
		t.Fatalf("no strategy: %v", err)
	}
	bad := filepath.Join(t.TempDir(), "s.json")
	_ = os.WriteFile(bad, []byte(`{"schemaVersion":"1"}`), 0o600)
	good := filepath.Join(t.TempDir(), "td.json")
	_ = os.WriteFile(good, []byte(`{"schemaVersion":"1","farmhand":"trench-digger","rulebook":"trench-digger-1.0.0","chainId":296,
"stable":"0x600d1f5c7116e9b9001fd8d633446f902c8be5fb","assets":["0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1"],
"triggers":[{"kind":"drop24hPct","pct":5}],"buySize":"10","cooldownHours":12,"maxBuysPerDay":2,
"priceSource":"coinbase","maxSourceGapPct":2}`), 0o600)
	for _, args := range [][]string{
		{"--settings", bad},
		{"--strategy", "nope", "--settings", bad},
		{"--strategy", "trench-digger"},
		{"--strategy", "trench-digger", "--settings", bad},
		{"--strategy", "trench-digger", "--settings", t.TempDir()},
		{"--strategy", "trench-digger", "--settings", good, "--market", "btc/usd"},
	} {
		if err := parse(args...).attach(fh, config.Config{}, nil, nil, logger); err == nil {
			t.Errorf("%v accepted", args)
		}
	}
}

// The OpenRouter client is built only for settings whose reviewer needs it: never for a strategy without a reviewer,
// nor for Weathervane with decisionModel off.
func TestSDKNeedsModel(t *testing.T) {
	td, _ := sdk.Lookup("trench-digger")
	wx, _ := sdk.Lookup("weathervane")
	wxSettings := func(mode string) []byte {
		return []byte(`{"schemaVersion":"2","farmhand":"weathervane","rulebook":"regime-switch-2.0.0","chainId":296,` +
			`"stable":"0x00000000000000000000000000000000000000c1","asset":"0x00000000000000000000000000000000000000b7",` +
			`"maDays":50,"hysteresisPct":3,"riskOnSharePct":60,"rebalanceBandPct":10,"lossParkPct":12,"onPark":"hold",` +
			`"resumeNonce":0,"decisionModel":"` + mode + `","newsGate":"on"}`)
	}
	for _, c := range []struct {
		name string
		spec sdk.Spec
		raw  []byte
		want bool
	}{
		{"trench digger", td, []byte(`{}`), false},
		{"weathervane off", wx, wxSettings("off"), false},
		{"weathervane shadow", wx, wxSettings("shadow"), true},
		{"weathervane on", wx, wxSettings("on"), true},
		{"weathervane bad settings", wx, []byte(`{"schemaVersion":"2"}`), false},
	} {
		if got := sdkNeedsModel(c.spec, c.raw); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}
