package agent

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

// TestEmbeddedReportSchemasMatchSpec keeps the embedded copies equal to schemas/reports. Refresh them with the
// command in report.go.
func TestEmbeddedReportSchemasMatchSpec(t *testing.T) {
	for _, name := range []string{"hold.v2.schema.json", "decision.v2.schema.json", "execution-context.v2.schema.json", "catalog.json"} {
		src := filepath.Join("..", "..", "..", "schemas", "reports", "payloads", name)
		if name == "catalog.json" {
			src = filepath.Join("..", "..", "..", "schemas", "reports", name)
		}
		want, err := os.ReadFile(src)
		if err != nil {
			t.Fatal(err)
		}
		got, err := reportFS.ReadFile("schemas/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("internal/agent/schemas/%s differs from %s", name, src)
		}
	}
	if _, err := reportSpecs(); err != nil {
		t.Fatal(err)
	}
}

// TestPinnedActionURLsMatchSkillManifest: the BYO ingest and the stable token the binary pins equal the hosted skill
// manifest (D3), and its app base URL is one of the binary's app origins.
func TestPinnedActionURLsMatchSkillManifest(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "apps", "web", "public", "agents", "v1", "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Chains map[string]struct {
			BYOIngestURL string `json:"byoIngestUrl"`
			AppBaseURL   string `json:"appBaseUrl"`
			Tokens       map[string]struct {
				Address string `json:"address"`
			} `json:"tokens"`
		} `json:"chains"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	for _, c := range Pinned().Chains {
		if c.Status == StatusNotDeployed {
			continue
		}
		m, ok := doc.Chains[u64(c.ChainID)]
		if !ok {
			t.Fatalf("chain %d missing from the skill manifest", c.ChainID)
		}
		if c.BYOIngestURL != m.BYOIngestURL || !c.AllowsAppURL(m.AppBaseURL) || c.AppBaseURL != c.AppBaseURLs[0] {
			t.Errorf("chain %d: ingest %q app %q, skill manifest %q %q", c.ChainID, c.BYOIngestURL, c.AppBaseURL, m.BYOIngestURL, m.AppBaseURL)
		}
		st, ok := c.Token(c.Stable)
		if !ok {
			t.Fatalf("chain %d: stable is not a pinned token", c.ChainID)
		}
		if mt, ok := m.Tokens[st.Symbol]; ok && common.HexToAddress(mt.Address) != c.Stable {
			t.Errorf("chain %d: stable %s differs from the skill manifest", c.ChainID, st.Symbol)
		}
	}
}
