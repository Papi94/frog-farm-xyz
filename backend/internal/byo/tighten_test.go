package byo

import (
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

type tightenGrant struct {
	Adapter                string   `json:"adapter"`
	TokenIn                string   `json:"tokenIn"`
	TokenOut               string   `json:"tokenOut"`
	MaxAmountPerTrade      string   `json:"maxAmountPerTrade"`
	TotalBudget            string   `json:"totalBudget"`
	Expiry                 string   `json:"expiry"`
	MaxExecutionsPerWindow uint32   `json:"maxExecutionsPerWindow"`
	WindowSeconds          uint32   `json:"windowSeconds"`
	RouteHashes            []string `json:"routeHashes"`
}

// params converts without the payload rules, so vectors can hold grants a payload would refuse.
func (g tightenGrant) params(t *testing.T) GrantParams {
	t.Helper()
	maxPer, ok1 := new(big.Int).SetString(g.MaxAmountPerTrade, 10)
	budget, ok2 := new(big.Int).SetString(g.TotalBudget, 10)
	expiry, err := strconv.ParseUint(g.Expiry, 10, 64)
	if !ok1 || !ok2 || err != nil {
		t.Fatalf("bad vector grant %+v", g)
	}
	p := GrantParams{
		Adapter: common.HexToAddress(g.Adapter), TokenIn: common.HexToAddress(g.TokenIn), TokenOut: common.HexToAddress(g.TokenOut),
		MaxAmountPerTrade: maxPer, TotalBudget: budget, Expiry: expiry,
		MaxExecutionsPerWindow: g.MaxExecutionsPerWindow, WindowSeconds: g.WindowSeconds,
	}
	for _, h := range g.RouteHashes {
		p.RouteHashes = append(p.RouteHashes, common.HexToHash(h))
	}
	return p
}

// TestTightenVectors runs schemas/byo/tighten-vectors.json, which the browser's tighten must also pass.
func TestTightenVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(schemasDir, "byo", "tighten-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Proposed tightenGrant `json:"proposed"`
		Cases    []struct {
			Name  string       `json:"name"`
			Built tightenGrant `json:"built"`
			Match bool         `json:"match"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Cases) < 20 {
		t.Fatalf("%d cases", len(doc.Cases))
	}
	proposed := doc.Proposed.params(t)
	matches := 0
	for _, c := range doc.Cases {
		if got := Tightens(proposed, c.Built.params(t)); got != c.Match {
			t.Errorf("%s: Tightens = %v, want %v", c.Name, got, c.Match)
		}
		if c.Match {
			matches++
		}
	}
	if matches == 0 || matches == len(doc.Cases) {
		t.Fatal("vectors need both matching and refused cases")
	}
}
