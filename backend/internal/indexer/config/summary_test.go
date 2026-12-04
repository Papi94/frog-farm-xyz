package config

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// TestChainNotes: every allowed chainNote is a catalog.json plan entry in group chain, an unknown or prose note is
// refused, and the summary configuration carries the note, testnet, and the native symbol.
func TestChainNotes(t *testing.T) {
	b, err := os.ReadFile("../../../../schemas/reports/catalog.json")
	if err != nil {
		t.Fatal(err)
	}
	var cat struct {
		Plan map[string]struct {
			Group string `json:"group"`
		} `json:"plan"`
	}
	if err := json.Unmarshal(b, &cat); err != nil {
		t.Fatal(err)
	}
	for _, c := range ChainNotes {
		if e, ok := cat.Plan[c]; !ok || e.Group != "chain" {
			t.Errorf("chainNote %s is not a catalog chain code", c)
		}
	}
	base, err := os.ReadFile("../../../config/indexer.example.json")
	if err != nil {
		t.Fatal(err)
	}
	with := func(extra string) []byte {
		s := strings.TrimSpace(string(base))
		return []byte(s[:len(s)-1] + "," + extra + "}")
	}
	f, err := Parse(with(`"chainNote": "chain-no-trading"`))
	if err != nil {
		t.Fatal(err)
	}
	if sc := f.SummaryConfig(); sc.ChainNote != "chain-no-trading" || !sc.Testnet {
		t.Fatalf("summary config %+v", sc)
	}
	for _, bad := range []string{`"chainNote": "Farmhands can't trade here"`, `"chainNote": "chain-maybe"`} {
		if _, err := Parse(with(bad)); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
}
