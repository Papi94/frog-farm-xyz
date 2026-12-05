package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

const houseOperator = "0x8959000000000000000000000000000000d05b00"

// withBYO returns the example config with the given byoIngest section and ingest.listen, as JSON.
func withBYO(t *testing.T, byo map[string]any, ingestListen string) []byte {
	t.Helper()
	b, err := os.ReadFile("../../../config/indexer.example.json")
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	if byo != nil {
		m["byoIngest"] = byo
	}
	if ingestListen != "" {
		m["ingest"].(map[string]any)["listen"] = ingestListen
	}
	out, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func byoSection() map[string]any {
	return map[string]any{"listen": "127.0.0.1:8785", "houseOperators": []string{houseOperator}}
}

func TestBYOIngestOffByDefault(t *testing.T) {
	f, err := Parse(withBYO(t, nil, ""))
	if err != nil {
		t.Fatal(err)
	}
	if _, on := f.BYOConfig(); on || f.BYOIngest != nil {
		t.Fatal("byoIngest is on without a section")
	}
	if err := CheckBYOIngest(f, true); err != nil {
		t.Fatalf("--allow-public-ingest without byoIngest: %v", err)
	}
}

func TestBYOIngestDefaults(t *testing.T) {
	f, err := Parse(withBYO(t, byoSection(), ""))
	if err != nil {
		t.Fatal(err)
	}
	bc, on := f.BYOConfig()
	if !on {
		t.Fatal("byoIngest is off")
	}
	if bc.ChainID != 31337 || bc.SignerPerMinute != 12 || bc.SignerBurst != 6 || bc.GlobalPerMinute != 300 ||
		bc.GlobalBurst != 60 || bc.MaxSigners != 360 {
		t.Fatalf("defaults: %+v", bc)
	}
	if bc.Proposals != (store.ProposalLimits{OpenPerAgent: 5, OpenPerVault: 20, DailyPerAgent: 30}) ||
		bc.ProposalGrantGrace != 7*24*time.Hour || bc.ProposalPerMinute != 60 || bc.ProposalBurst != 20 {
		t.Fatalf("proposal defaults: %+v %v", bc.Proposals, bc.ProposalGrantGrace)
	}
	if len(bc.HouseOperators) != 1 || bc.HouseOperators[0] != common.HexToAddress(houseOperator) {
		t.Fatalf("house operators: %v", bc.HouseOperators)
	}
	if err := CheckBYOIngest(f, false); err != nil {
		t.Fatal(err)
	}
	if err := CheckBYOIngest(f, true); err == nil {
		t.Fatal("--allow-public-ingest accepted with byoIngest on")
	}
}

func TestBYOIngestRejects(t *testing.T) {
	set := func(k string, v any) map[string]any {
		s := byoSection()
		s[k] = v
		return s
	}
	cases := map[string]struct {
		byo    map[string]any
		ingest string
	}{
		"wildcard listener":          {set("listen", "0.0.0.0:8785"), ""},
		"empty host":                 {set("listen", ":8785"), ""},
		"tailnet listener":           {set("listen", "100.101.102.103:8785"), ""},
		"private listener":           {set("listen", "10.0.0.5:8785"), ""},
		"public listener":            {set("listen", "203.0.113.5:8785"), ""},
		"hostname listener":          {set("listen", "localhost:8785"), ""},
		"same as house ingest":       {set("listen", "127.0.0.1:8081"), ""},
		"same as read API":           {set("listen", "127.0.0.1:8080"), ""},
		"house ingest on tailnet":    {byoSection(), "100.101.102.103:8081"},
		"house ingest on private IP": {byoSection(), "10.0.0.5:8081"},
		"house ingest wildcard":      {byoSection(), "0.0.0.0:8081"},
		"no house operators":         {set("houseOperators", []string{}), ""},
		"missing house operators":    {map[string]any{"listen": "127.0.0.1:8785"}, ""},
		"zero house operator":        {set("houseOperators", []string{"0x0000000000000000000000000000000000000000"}), ""},
		"duplicate house operator":   {set("houseOperators", []string{houseOperator, houseOperator}), ""},
		"small signer table":         {set("maxSigners", 10), ""},
		"negative signer rate":       {set("signerPerMinute", -1), ""},
		"huge global burst":          {set("globalBurst", 100_000), ""},
		"unknown field":              {set("enableProposals", true), ""},
		"negative proposal quota":    {set("proposalOpenPerAgent", -1), ""},
		"agent quota over vault":     {set("proposalOpenPerAgent", 30), ""},
		"huge daily quota":           {set("proposalDailyPerAgent", 100_000), ""},
		"long grant grace":           {set("proposalGrantGraceDays", 31), ""},
		"proposal rate at global":    {set("proposalPerMinute", 300), ""},
		"proposal burst at global":   {set("proposalBurst", 60), ""},
	}
	for name, tc := range cases {
		if _, err := Parse(withBYO(t, tc.byo, tc.ingest)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// Loopback IPv6 is fine for both.
	byo := byoSection()
	byo["listen"] = "[::1]:8785"
	if _, err := Parse(withBYO(t, byo, "[::1]:8081")); err != nil {
		t.Errorf("IPv6 loopback: %v", err)
	}
}

// TestHouseIngestStaysLoopback checks every committed indexer config: the house ingest binds a loopback IP, never a
// tailnet, private, or public address, and a byoIngest section, if any, is loopback too. The public BYO hostname is
// published only by the tunnel (DEPLOY.md), so no committed config listens beyond loopback for ingest.
func TestHouseIngestStaysLoopback(t *testing.T) {
	var paths []string
	for _, pattern := range []string{"../../../config/indexer.*.json", "../../../config/hosted/indexer.*.json"} {
		m, err := filepath.Glob(pattern)
		if err != nil {
			t.Fatal(err)
		}
		paths = append(paths, m...)
	}
	if len(paths) < 5 {
		t.Fatalf("found %d indexer configs, want at least 5", len(paths))
	}
	for _, path := range paths {
		c, err := Load(path, func(string) string { return "" })
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if err := checkLoopback(c.Ingest.Listen); err != nil {
			t.Errorf("%s: ingest.listen %s", path, err)
		}
		if c.BYOIngest != nil {
			if err := checkLoopback(c.BYOIngest.Listen); err != nil {
				t.Errorf("%s: byoIngest.listen %s", path, err)
			}
		}
		if err := CheckBYOIngest(c.File, false); err != nil {
			t.Errorf("%s: %v", path, err)
		}
		if strings.Contains(path, "hosted") && c.BYOIngest != nil {
			// The Docker image cannot serve ingest (DEPLOY.md, Option A); BYO ingest needs the systemd service.
			t.Errorf("%s: byoIngest in a container config", path)
		}
	}
}

// TestBYOIngestPerChain: the byoIngest sections DEPLOY.md gives for each live testnet load on top of the committed
// config, with the chain's own ID, on a loopback port that no other listener of either chain uses: 8785 for Hedera
// testnet, 8786 for Base Sepolia.
func TestBYOIngestPerChain(t *testing.T) {
	used := map[string]string{}
	for _, c := range []struct {
		file, listen string
		chainID      uint64
	}{
		{"indexer.hedera-testnet.json", "127.0.0.1:8785", 296},
		{"indexer.base-sepolia.json", "127.0.0.1:8786", 84532},
	} {
		b, err := os.ReadFile("../../../config/" + c.file)
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(b, &m); err != nil {
			t.Fatal(err)
		}
		m["byoIngest"] = map[string]any{"listen": c.listen, "houseOperators": m["houseOperators"], "clientIpHeader": "CF-Connecting-IP"}
		out, _ := json.Marshal(m)
		f, err := Parse(out)
		if err != nil {
			t.Fatalf("%s with byoIngest: %v", c.file, err)
		}
		bc, on := f.BYOConfig()
		if !on || bc.ChainID != c.chainID || len(bc.HouseOperators) != 1 {
			t.Fatalf("%s: byoIngest %+v on %v", c.file, bc, on)
		}
		for _, l := range []string{f.Ingest.Listen, f.ReadAPI.Listen, f.BYOIngest.Listen} {
			if prev, dup := used[l]; dup {
				t.Errorf("%s: %s is also used by %s", c.file, l, prev)
			}
			used[l] = c.file
		}
	}
}
