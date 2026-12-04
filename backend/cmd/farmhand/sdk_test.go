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
	if r := sdk.Roster(); len(r) != 1 || r[0] != "trench-digger" {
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
	for _, args := range [][]string{
		{"--settings", bad},
		{"--strategy", "nope", "--settings", bad},
		{"--strategy", "trench-digger"},
		{"--strategy", "trench-digger", "--settings", bad},
		{"--strategy", "trench-digger", "--settings", t.TempDir()},
	} {
		if err := parse(args...).attach(fh, config.Config{}, nil, nil, logger); err == nil {
			t.Errorf("%v accepted", args)
		}
	}
}
