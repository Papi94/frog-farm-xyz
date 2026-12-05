package api_test

import (
	"bytes"
	"encoding/json"
	"flag"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
)

var updateSummaryReplay = flag.Bool("update-summary-replay", false, "regenerate the shared Go/browser summary replay fixture")

// TestSummaryReplayFixture pins real responses from the seeded Go API for the TypeScript verifier.
func TestSummaryReplayFixture(t *testing.T) {
	f := newMoneyFixture(t)
	schema := compileByID(t, "indexer/summary.v1.schema.json")
	result := make(map[string]json.RawMessage)
	for _, tc := range []struct {
		name  string
		vault common.Address
	}{
		{"hosted", vTD},
		{"oversold", vOver},
		{"overlap", vStack},
	} {
		rec := f.get(t, "/v1/vaults/"+tc.vault.Hex()+"/summary?verify=1")
		if rec.Code != http.StatusOK {
			t.Fatalf("%s summary status %d: %s", tc.name, rec.Code, rec.Body)
		}
		validate(t, schema, rec.Body.Bytes())
		result[tc.name] = rec.Body.Bytes()
	}
	out, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	out = append(out, '\n')
	path := filepath.Join(it.SchemasDir, "money", "summary-replay.json")
	if *updateSummaryReplay {
		if err := os.WriteFile(path, out, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, out) {
		t.Fatal("summary replay fixture changed. Regenerate from backend with go test ./internal/indexer/api -run '^TestSummaryReplayFixture$' -update-summary-replay")
	}
}
