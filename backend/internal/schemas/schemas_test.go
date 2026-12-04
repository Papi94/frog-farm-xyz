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
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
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

// modelDefinitions are the places a schema defines the provider model, by schema file and JSON path.
var modelDefinitions = []struct {
	schema string
	path   []string
}{
	{"reports/payloads/decision.v1.schema.json", []string{"$defs", "model"}},
	{"reports/payloads/hold.v1.schema.json", []string{"$defs", "model"}},
	{"reports/payloads/decision.v2.schema.json", []string{"$defs", "model"}},
	{"reports/payloads/hold.v2.schema.json", []string{"$defs", "model"}},
	{"decisions/decision.v1.schema.json", []string{"properties", "provider", "properties", "model"}},
	{"farmhands/stock-trader.v1.schema.json", []string{"properties", "provider", "properties", "model"}},
}

// TestModelPatternInEverySchema checks the single model rule: the decision and parameter schemas define the provider
// model exactly as the report payloads' $defs.model does (pattern, "not" segment rule, and 64-byte cap), and the
// schemas and the Go validators (decision.Decode, params.Parse, provider.Answer.Validate) accept pre-release and
// namespaced IDs and reject a hostname, IP address, URL, host:port, '@', and an ID over 64 bytes alike. So a model
// the provider and decision accept always fits a report.
func TestModelPatternInEverySchema(t *testing.T) {
	var want json.RawMessage
	for _, d := range modelDefinitions {
		b, err := os.ReadFile(filepath.Join(schemasDir, d.schema))
		if err != nil {
			t.Fatal(err)
		}
		var node any
		if err := json.Unmarshal(b, &node); err != nil {
			t.Fatal(err)
		}
		for _, k := range d.path {
			m, ok := node.(map[string]any)
			if !ok {
				t.Fatalf("%s: no %v", d.schema, d.path)
			}
			node = m[k]
		}
		got, err := json.Marshal(node)
		if err != nil {
			t.Fatal(err)
		}
		if node == nil {
			t.Fatalf("%s: no %v", d.schema, d.path)
		}
		if want == nil {
			want = got
		} else if !bytes.Equal(got, want) {
			t.Errorf("%s: model definition %s differs from the report payloads' %s", d.schema, got, want)
		}
	}

	good := []string{"jev-1.15.0-rc1", "typesafe/jev-1.14", "01-ai/yi-1.5-34b", "llama_3.1-8b", "jev-1.0.0-rc.1",
		"mock-1", strings.Repeat("a", 64)}
	bad := []string{"rpc.example.com", "api.typesafe.ai", "10.0.0.1", "typesafe/10.0.0.1", "https://x", "host:8545",
		"a@b", "user:pass@host", strings.Repeat("a", 65), "", "Jev-1.14", "jev..1", "jev 1.14"}
	with := func(t *testing.T, fixture []byte, model string) []byte {
		t.Helper()
		var m map[string]any
		if err := json.Unmarshal(fixture, &m); err != nil {
			t.Fatal(err)
		}
		m["provider"].(map[string]any)["model"] = model
		b, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	for _, c := range []struct {
		schema, fixtures, base string
		decode                 func([]byte) error
	}{
		{"decisions/decision.v1.schema.json", "decisions/decision.v1/valid", "swap-buy.json", func(b []byte) error {
			_, err := decision.Decode(b, fixtureNow)
			return err
		}},
		{"farmhands/stock-trader.v1.schema.json", "farmhands/stock-trader.v1/valid", "base-nvda.json", func(b []byte) error {
			_, err := params.Parse(b)
			return err
		}},
	} {
		s := compile(t, c.schema)
		base := fixtures(t, c.fixtures)[c.base]
		for _, model := range good {
			b := with(t, base, model)
			if err := schemaValid(s, b); err != nil {
				t.Errorf("%s: model %q rejected by the schema: %v", c.schema, model, err)
			}
			if err := c.decode(b); err != nil {
				t.Errorf("%s: model %q rejected by the Go validator: %v", c.schema, model, err)
			}
		}
		for _, model := range bad {
			b := with(t, base, model)
			if schemaValid(s, b) == nil {
				t.Errorf("%s: model %q accepted by the schema", c.schema, model)
			}
			if c.decode(b) == nil {
				t.Errorf("%s: model %q accepted by the Go validator", c.schema, model)
			}
		}
	}
	for _, model := range good {
		a := provider.Answer{Provider: "jev", Model: model, Choice: decision.ChoiceHold, Confidence: 0.5}
		if err := a.Validate(); err != nil || !report.IsModel(model) {
			t.Errorf("model %q: provider answer %v, report.IsModel %v", model, err, report.IsModel(model))
		}
	}
	for _, model := range bad {
		a := provider.Answer{Provider: "jev", Model: model, Choice: decision.ChoiceHold, Confidence: 0.5}
		if a.Validate() == nil || report.IsModel(model) {
			t.Errorf("model %q accepted by the provider or report.IsModel", model)
		}
	}
}
