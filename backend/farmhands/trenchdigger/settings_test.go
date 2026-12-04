package trenchdigger

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

// schemaPath is the shared settings schema. It is a copy of the trench-digger.v1 schema the settings work defines;
// this test keeps the Go decoder and the schema in agreement on every fixture.
const schemaPath = "../../../schemas/farmhands/trench-digger.v1.schema.json"

func compileSchema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	abs, err := filepath.Abs(schemaPath)
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	c.AssertFormat()
	s, err := c.Compile(abs)
	if err != nil {
		t.Fatalf("compile schema: %v", err)
	}
	return s
}

func readDir(t *testing.T, dir string) map[string][]byte {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join("testdata", dir))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string][]byte{}
	for _, e := range entries {
		b, err := os.ReadFile(filepath.Join("testdata", dir, e.Name()))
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

func TestSettingsAgreeWithSchema(t *testing.T) {
	s := compileSchema(t)
	validate := func(b []byte) error {
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			return err
		}
		return s.Validate(inst)
	}
	for dir, wantSchema := range map[string]bool{"valid": true, "invalid": false, "rules": true} {
		for name, b := range readDir(t, dir) {
			t.Run(dir+"/"+name, func(t *testing.T) {
				serr := validate(b)
				_, derr := DecodeSettings(b)
				if (serr == nil) != wantSchema {
					t.Errorf("schema: %v", serr)
				}
				// Go accepts exactly the valid fixtures; the rules fixtures pass the schema but break a rule it
				// states in prose (no asset twice, no asset equal to the stable).
				if (derr == nil) != (dir == "valid") {
					t.Errorf("Go decoder: %v", derr)
				}
			})
		}
	}
}

func TestSettingsRounding(t *testing.T) {
	b, _ := os.ReadFile("testdata/valid/two-assets-all-triggers.json")
	s, err := DecodeSettings(b)
	if err != nil {
		t.Fatal(err)
	}
	if s.Triggers[0].Bps != 450 || s.Triggers[2].Bps != 725 || s.Triggers[1].Days != 90 || s.MultiplierBps != 15_000 {
		t.Fatalf("settings = %+v", s)
	}
	// A threshold rounds up, a gap limit rounds down: both in the direction that trades less.
	raw := bytes.Replace(b, []byte(`"pct": 4.5`), []byte(`"pct": 4.501`), 1)
	raw = bytes.Replace(raw, []byte(`"maxSourceGapPct": 2`), []byte(`"maxSourceGapPct": 1.999`), 1)
	s, err = DecodeSettings(raw)
	if err != nil {
		t.Fatal(err)
	}
	if s.Triggers[0].Bps != 451 || s.MaxSourceGapBps != 199 {
		t.Fatalf("rounding: %+v", s)
	}
	if _, err := DecodeSettings(append(b[:len(b)-2:len(b)-2], []byte(`, "assets": []}`)...)); err == nil {
		t.Fatal("repeated member accepted")
	}
}

func TestNewsGateDefaultsOn(t *testing.T) {
	b, _ := os.ReadFile("testdata/valid/hedera-btc-defaults.json")
	if s, err := DecodeSettings(b); err != nil || !s.NewsGate {
		t.Fatalf("absent newsGate: %+v %v", s, err)
	}
	b, _ = os.ReadFile("testdata/valid/news-gate-off.json")
	if s, err := DecodeSettings(b); err != nil || s.NewsGate {
		t.Fatalf("newsGate off: %+v %v", s, err)
	}
}

func TestSettingsRefuseHugeExponents(t *testing.T) {
	b, _ := os.ReadFile("testdata/valid/hedera-btc-defaults.json")
	for _, n := range []string{"5e99999999", "5e-99999999", "5E31"} {
		raw := bytes.Replace(b, []byte(`"pct": 5`), []byte(`"pct": `+n), 1)
		if _, err := DecodeSettings(raw); err == nil {
			t.Errorf("pct %s accepted", n)
		}
	}
	if _, err := DecodeSettings(bytes.Replace(b, []byte(`"pct": 5`), []byte(`"pct": 5e0`), 1)); err != nil {
		t.Errorf("5e0 rejected: %v", err)
	}
}
