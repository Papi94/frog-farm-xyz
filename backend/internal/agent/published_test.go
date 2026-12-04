package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

// The hosted manifest pins exactly what the binary pins, checked mechanically (F-G2).
func TestCheckPublishedMatchesHostedManifest(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "apps", "web", "public", "agents", "v1", "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	bad, err := Pinned().CheckPublished(b)
	if err != nil || len(bad) != 0 {
		t.Fatalf("mismatches %v %v", bad, err)
	}
	// The published view round-trips through the check, and a changed value is caught with its path.
	view, err := EncodePublished(Pinned())
	if err != nil {
		t.Fatal(err)
	}
	if bad, _ := Pinned().CheckPublished(view); len(bad) != 0 {
		t.Fatalf("own view: %v", bad)
	}
	// Every deployed chain now pins the house operator, so check the empty-list encoding on a copy without one.
	noHouse := Pinned()
	noHouse.Chains = slices.Clone(noHouse.Chains)
	for i := range noHouse.Chains {
		noHouse.Chains[i].HouseOperators = []common.Address{}
	}
	emptyView, err := EncodePublished(noHouse)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(emptyView), `"houseOperators": []`) {
		t.Fatal("an empty houseOperators list must print as [], as the generated manifest does")
	}
	var doc map[string]any
	_ = json.Unmarshal(view, &doc)
	chain := doc["chains"].(map[string]any)["296"].(map[string]any)
	chain["factory"] = map[string]any{"address": "0x0000000000000000000000000000000000000001"}
	chain["appBaseUrl"] = "https://evil.example"
	chain["tokens"].(map[string]any)["tUSDC"].(map[string]any)["feed"] = "0x0000000000000000000000000000000000000002"
	changed, _ := json.Marshal(doc)
	bad, _ = Pinned().CheckPublished(changed)
	if strings.Join(bad, ",") != "/chains/296/appBaseUrl,/chains/296/factory,/chains/296/tokens/tUSDC" {
		t.Fatalf("%v", bad)
	}
}
