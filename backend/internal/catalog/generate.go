package catalog

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/trenchdigger"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/weathervane"
)

// Roster is the specs of the default-roster Farmhands whose codes the catalog lists, in name order.
func Roster() []sdk.Spec { return []sdk.Spec{trenchdigger.Spec(), weathervane.Spec()} }

// File is one generated file.
type File struct {
	Path string
	Data []byte
}

// Paths of the generated files, relative to the repository root.
const (
	CatalogPath       = "schemas/reports/catalog.json"
	EmbeddedPath      = "backend/internal/report/catalog.json"
	AgentEmbeddedPath = "backend/internal/agent/schemas/catalog.json"
	RenderVectorsPath = "schemas/reports/render-vectors.json"
)

// Generate builds the catalog from the roster and returns the catalog file, its embedded copies, and the render
// vectors with every want filled, for the repository at root.
func Generate(root string) ([]File, error) {
	d, err := Build(Roster()...)
	if err != nil {
		return nil, err
	}
	cat, err := encode(d)
	if err != nil {
		return nil, err
	}
	rvPath := filepath.Join(root, RenderVectorsPath)
	old, err := os.ReadFile(rvPath)
	if err != nil {
		return nil, err
	}
	rv, err := FillRenderVectors(d, old)
	if err != nil {
		return nil, err
	}
	return []File{
		{filepath.Join(root, CatalogPath), cat},
		{filepath.Join(root, EmbeddedPath), cat},
		{filepath.Join(root, AgentEmbeddedPath), cat},
		{rvPath, rv},
	}, nil
}

func encode(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// RenderVectors is schemas/reports/render-vectors.json.
type RenderVectors struct {
	SchemaVersion string         `json:"schemaVersion"`
	Status        string         `json:"status"`
	FilledBy      string         `json:"filledBy"`
	Format        string         `json:"format"`
	Cases         []RenderVector `json:"cases"`
}

// RenderVector is one case: reason renders for strategy, or as a plan line, to want.
type RenderVector struct {
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Strategy    *string  `json:"strategy"`
	Plan        string   `json:"plan,omitempty"`
	Reason      V2Reason `json:"reason"`
	Want        *string  `json:"want"`
}

// FillRenderVectors sets every case's want to Render's sentence and the status to filled.
func FillRenderVectors(d Doc, b []byte) ([]byte, error) {
	var rv RenderVectors
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&rv); err != nil {
		return nil, fmt.Errorf("render vectors: %w", err)
	}
	rv.Status = "filled"
	for i := range rv.Cases {
		c := &rv.Cases[i]
		strategy := ""
		if c.Strategy != nil {
			strategy = *c.Strategy
		}
		want := d.Render(strategy, c.Reason, c.Plan != "")
		c.Want = &want
	}
	return encode(rv)
}
