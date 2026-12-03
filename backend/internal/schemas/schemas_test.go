// Package schemas validates the JSON Schemas in ../schemas against their example fixtures and checks that the Go
// decoders agree with the schemas on every fixture.
package schemas

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
)

const schemasDir = "../../../schemas"

// fixtureNow precedes every fixture's expiresAt so time checks pass for valid fixtures.
var fixtureNow = time.Unix(1798761600, 0)

func compile(t *testing.T, rel string) *jsonschema.Schema {
	t.Helper()
	path, err := filepath.Abs(filepath.Join(schemasDir, rel))
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	c.AssertFormat()
	s, err := c.Compile(path)
	if err != nil {
		t.Fatalf("compile %s: %v", rel, err)
	}
	return s
}

func fixtures(t *testing.T, dir string) map[string][]byte {
	t.Helper()
	out := map[string][]byte{}
	entries, err := os.ReadDir(filepath.Join(schemasDir, "examples", dir))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		b, err := os.ReadFile(filepath.Join(schemasDir, "examples", dir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		out[e.Name()] = b
	}
	if len(out) == 0 {
		t.Fatalf("no fixtures in %s", dir)
	}
	return out
}

func schemaValid(s *jsonschema.Schema, b []byte) error {
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
	if err != nil {
		return err
	}
	return s.Validate(inst)
}

func run(t *testing.T, schema, dir string, decode func([]byte) error) {
	s := compile(t, schema)
	for _, kind := range []string{"valid", "invalid"} {
		for name, b := range fixtures(t, dir+"/"+kind) {
			t.Run(kind+"/"+name, func(t *testing.T) {
				if !json.Valid(b) {
					t.Fatal("fixture is not JSON")
				}
				serr, derr := schemaValid(s, b), decode(b)
				if kind == "valid" {
					if serr != nil {
						t.Errorf("schema rejected valid fixture: %v", serr)
					}
					if derr != nil {
						t.Errorf("Go decoder rejected valid fixture: %v", derr)
					}
					return
				}
				if serr == nil {
					t.Error("schema accepted invalid fixture")
				}
				if derr == nil {
					t.Error("Go decoder accepted invalid fixture")
				}
			})
		}
	}
}

func TestDecisionSchemaFixtures(t *testing.T) {
	run(t, "decisions/decision.v1.schema.json", "decisions/decision.v1", func(b []byte) error {
		_, err := decision.Decode(b, fixtureNow)
		return err
	})
}

func TestStockTraderSchemaFixtures(t *testing.T) {
	run(t, "farmhands/stock-trader.v1.schema.json", "farmhands/stock-trader.v1", func(b []byte) error {
		_, err := params.Parse(b)
		return err
	})
}

// TestGoDecisionsMatchSchema checks that decisions produced by the Go encoder validate against the schema.
func TestGoDecisionsMatchSchema(t *testing.T) {
	s := compile(t, "decisions/decision.v1.schema.json")
	for name, b := range fixtures(t, "decisions/decision.v1/valid") {
		d, err := decision.Decode(b, fixtureNow)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		out, err := decision.Encode(d, fixtureNow)
		if err != nil {
			t.Fatalf("%s: encode: %v", name, err)
		}
		if err := schemaValid(s, out); err != nil {
			t.Errorf("%s: re-encoded decision fails schema: %v", name, err)
		}
	}
}
