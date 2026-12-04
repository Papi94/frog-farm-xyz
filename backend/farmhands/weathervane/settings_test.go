package weathervane

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

// schemaPath is the shared settings schema. It is the weathervane.v2 schema;
// this test keeps the Go decoder and the schema in agreement on every fixture.
const schemaPath = "../../../schemas/farmhands/weathervane.v2.schema.json"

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
				// states in prose (the asset is not the stable).
				if (derr == nil) != (dir == "valid") {
					t.Errorf("Go decoder: %v", derr)
				}
			})
		}
	}
}

func TestSettingsDecode(t *testing.T) {
	b, _ := os.ReadFile("testdata/valid/hysteresis-fraction.json")
	s, err := DecodeSettings(b)
	if err != nil {
		t.Fatal(err)
	}
	if s.HysteresisBps != 255 || s.RiskOnShareBps != 6000 || s.RebalanceBandBps != 1000 || s.LossParkBps != 1200 || s.MADays != 50 ||
		s.OnPark != OnParkHold || s.NewsGate != GateOn || s.FillCostAlertBps != 0 {
		t.Fatalf("settings = %+v", s)
	}
	d := Defaults(296, s.Stable, s.Asset)
	d.HysteresisBps = 255
	if d != s {
		t.Fatalf("defaults %+v differ from the default document %+v", d, s)
	}
	b, _ = os.ReadFile("testdata/valid/base-eth-exit-to-cash.json")
	if s, err = DecodeSettings(b); err != nil || s.FillCostAlertBps != 40 || s.OnPark != OnParkExitToCash || s.NewsGate != GateOff || s.ResumeNonce != 3 {
		t.Fatalf("settings = %+v %v", s, err)
	}
	for file, want := range map[string]struct {
		mode string
		bps  int64
	}{
		"model-shadow.json": {ModelShadow, 5500}, "model-on-threshold-60.json": {ModelOn, 6000},
		"bounds-min.json": {ModelOff, 5000}, "bounds-max.json": {ModelOff, 8000},
	} {
		b, _ := os.ReadFile("testdata/valid/" + file)
		if s, err := DecodeSettings(b); err != nil || s.DecisionModel != want.mode || s.ModelThresholdBps != want.bps {
			t.Fatalf("%s: %+v %v", file, s, err)
		}
	}
	if _, err := DecodeSettings(append(b[:len(b)-2:len(b)-2], []byte(`, "maDays": 60}`)...)); err == nil {
		t.Fatal("repeated member accepted")
	}
}
