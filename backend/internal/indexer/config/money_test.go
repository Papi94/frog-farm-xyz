package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

// TestHederaMoneyTokens: both Hedera testnet configs price exactly the demo tokens of deploy/chains.json, with their
// feeds and maximum feed ages.
func TestHederaMoneyTokens(t *testing.T) {
	b, err := os.ReadFile("../../../../deploy/chains.json")
	if err != nil {
		t.Fatal(err)
	}
	var chains struct {
		Chains map[string]struct {
			Demo map[string]json.RawMessage `json:"demo"`
		} `json:"chains"`
	}
	if err := json.Unmarshal(b, &chains); err != nil {
		t.Fatal(err)
	}
	want := map[common.Address]MoneyToken{}
	for name, raw := range chains.Chains["296"].Demo {
		var tok struct {
			Address      common.Address `json:"address"`
			Feed         common.Address `json:"chainlinkUsdFeed"`
			MaxStaleness uint64         `json:"maxStalenessSeconds"`
		}
		if !strings.HasPrefix(name, "t") || json.Unmarshal(raw, &tok) != nil || tok.Address == (common.Address{}) {
			continue
		}
		want[tok.Address] = MoneyToken{Address: tok.Address, Feed: tok.Feed, MaxStalenessSeconds: tok.MaxStaleness}
	}
	if len(want) != 5 {
		t.Fatalf("deploy/chains.json demo tokens: %d", len(want))
	}
	for _, p := range []string{"indexer.hedera-testnet.json", "hosted/indexer.hedera-testnet.json"} {
		c, err := Load(filepath.Join("../../../config", p), func(string) string { return "" })
		if err != nil {
			t.Fatal(err)
		}
		if c.Money == nil || len(c.Money.Tokens) != len(want) || c.Money.NativeSymbol != "HBAR" {
			t.Fatalf("%s: money %+v", p, c.Money)
		}
		for _, tok := range c.Money.Tokens {
			if want[tok.Address] != tok {
				t.Errorf("%s: %+v, deploy/chains.json has %+v", p, tok, want[tok.Address])
			}
		}
	}
}

func TestMoneyConfigValidation(t *testing.T) {
	ok := Money{Tokens: []MoneyToken{{Address: common.Address{1}, Feed: common.Address{2}, MaxStalenessSeconds: 90000}}, NativeSymbol: "HBAR"}
	if err := ok.validate(); err != nil {
		t.Fatal(err)
	}
	bad := []func(*Money){
		func(m *Money) { m.Tokens = nil },
		func(m *Money) { m.Tokens[0].Feed = common.Address{} },
		func(m *Money) { m.Tokens = append(m.Tokens, m.Tokens[0]) },
		func(m *Money) { m.Tokens[0].MaxStalenessSeconds = 0 },
		func(m *Money) { m.NativeSymbol = "H BAR" },
		func(m *Money) { m.RoundWalk.MaxCalls = -1 },
		func(m *Money) { m.RoundWalk.PollSeconds = 5 },
	}
	for i, mut := range bad {
		m := ok
		m.Tokens = append([]MoneyToken(nil), ok.Tokens...)
		mut(&m)
		if m.validate() == nil {
			t.Errorf("case %d accepted", i)
		}
	}
}
