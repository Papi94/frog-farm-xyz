package money_test

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/money"
)

var update = flag.Bool("update", false, "rewrite want in schemas/money/vectors.json from the Go implementation")

const vectorsPath = "../../../../schemas/money/vectors.json"

type caseInput struct {
	money.Input
	Times []money.Unix       `json:"times,omitempty"`
	Plan  *money.ResultInput `json:"plan,omitempty"`
}

type caseWant struct {
	Cashflows []money.Cashflow `json:"cashflows,omitempty"`
	Money     *money.Money     `json:"money,omitempty"`
	Points    []money.Point    `json:"points,omitempty"`
	// PointsPartialReasons are Series' reasons, set with points.
	PointsPartialReasons []string      `json:"pointsPartialReasons,omitempty"`
	Result               *money.Result `json:"result,omitempty"`
}

type vectorCase struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Input       json.RawMessage `json:"input"`
	Want        json.RawMessage `json:"want"`
}

type vectorDoc struct {
	SchemaVersion string       `json:"schemaVersion"`
	Status        string       `json:"status"`
	FilledBy      string       `json:"filledBy"`
	Format        string       `json:"format"`
	Cases         []vectorCase `json:"cases"`
}

func loadVectors(t *testing.T) vectorDoc {
	t.Helper()
	b, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc vectorDoc
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func decodeStrict(t *testing.T, b []byte, v any) {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		t.Fatal(err)
	}
}

// run computes a case's want from its input.
func run(t *testing.T, in caseInput) caseWant {
	t.Helper()
	if in.Plan != nil {
		r, err := money.PlanResult(*in.Plan)
		if err != nil {
			t.Fatal(err)
		}
		return caseWant{Result: &r}
	}
	flows, err := money.Cashflows(in.Vault, in.Transfers, in.Events)
	if err != nil {
		t.Fatal(err)
	}
	m, err := money.Summarize(in.Input)
	if err != nil {
		t.Fatal(err)
	}
	w := caseWant{Cashflows: flows, Money: &m}
	if w.Cashflows == nil {
		w.Cashflows = []money.Cashflow{}
	}
	if len(in.Times) > 0 {
		times := make([]uint64, len(in.Times))
		for i, x := range in.Times {
			times[i] = uint64(x)
		}
		if w.Points, w.PointsPartialReasons, err = money.Series(in.Input, times); err != nil {
			t.Fatal(err)
		}
	}
	return w
}

func compileSchema(t *testing.T, file, ptr string) *jsonschema.Schema {
	t.Helper()
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	path, err := filepath.Abs(filepath.Join("../../../../schemas/indexer", file))
	if err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile(path + ptr)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func validate(t *testing.T, s *jsonschema.Schema, v any) {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Validate(inst); err != nil {
		t.Errorf("%s: %v", b, err)
	}
}

// TestVectors checks every case in schemas/money/vectors.json: the computed cashflows, money, points, or result
// equal want byte for byte, and money and points validate against summary.v1 and history.v1.
func TestVectors(t *testing.T) {
	doc := loadVectors(t)
	moneySchema := compileSchema(t, "summary.v1.schema.json", "#/$defs/money")
	pointSchema := compileSchema(t, "history.v1.schema.json", "#/properties/points/items")
	changed := false
	for i, c := range doc.Cases {
		t.Run(c.Name, func(t *testing.T) {
			if len(c.Input) == 0 || string(c.Input) == "null" {
				t.Fatal("case has no input")
			}
			var in caseInput
			decodeStrict(t, c.Input, &in)
			got := run(t, in)
			if got.Money != nil {
				validate(t, moneySchema, got.Money)
			}
			for _, p := range got.Points {
				validate(t, pointSchema, p)
			}
			gb, err := json.Marshal(got)
			if err != nil {
				t.Fatal(err)
			}
			if *update {
				doc.Cases[i].Want = gb
				changed = true
				return
			}
			var want caseWant
			decodeStrict(t, c.Want, &want)
			wb, _ := json.Marshal(want)
			if !bytes.Equal(gb, wb) {
				t.Errorf("got  %s\nwant %s", gb, wb)
			}
		})
	}
	if changed {
		doc.Status = "filled"
		var out bytes.Buffer
		enc := json.NewEncoder(&out)
		enc.SetIndent("", "  ")
		enc.SetEscapeHTML(false)
		if err := enc.Encode(doc); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(vectorsPath, out.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}
