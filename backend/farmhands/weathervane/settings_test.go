package weathervane

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// These fixtures are also read by the settings verifier and the browser validators.
const fixtureRoot = "../../../schemas/examples/farmhands"

func compileSchema(t *testing.T, id string) *jsonschema.Schema {
	t.Helper()
	abs, err := filepath.Abs(filepath.Join("../../../schemas/farmhands", id+".schema.json"))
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

func readDir(t *testing.T, id, dir string) map[string][]byte {
	t.Helper()
	fixtureDir := filepath.Join(fixtureRoot, id)
	entries, err := os.ReadDir(filepath.Join(fixtureDir, dir))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string][]byte{}
	for _, e := range entries {
		b, err := os.ReadFile(filepath.Join(fixtureDir, dir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if dir == "rules" {
			// A rules case wraps the settings document with a permit and the expected rule issues.
			var c struct {
				Settings json.RawMessage `json:"settings"`
			}
			if err := json.Unmarshal(b, &c); err != nil || len(c.Settings) == 0 {
				t.Fatalf("rules/%s: no settings: %v", e.Name(), err)
			}
			b = c.Settings
		}
		out[e.Name()] = b
	}
	if len(out) == 0 {
		t.Fatalf("no fixtures in %s", dir)
	}
	return out
}

func TestSettingsAgreeWithSchema(t *testing.T) {
	for _, id := range []string{SettingsSchemaV2, SettingsSchema} {
		t.Run(id, func(t *testing.T) { testSettingsAgreeWithSchema(t, id) })
	}
}

func testSettingsAgreeWithSchema(t *testing.T, id string) {
	s := compileSchema(t, id)
	validate := func(b []byte) error {
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			return err
		}
		return s.Validate(inst)
	}
	for dir, wantSchema := range map[string]bool{"valid": true, "invalid": false, "rules": true} {
		for name, b := range readDir(t, id, dir) {
			t.Run(dir+"/"+name, func(t *testing.T) {
				serr := validate(b)
				_, derr := DecodeSettings(b)
				if (serr == nil) != wantSchema {
					t.Errorf("schema: %v", serr)
				}
				// Go accepts exactly the valid fixtures and the rules cases whose settings break no context-free
				// rule; asset-is-stable breaks one the schema states in prose (the asset is not the stable). The
				// permit rules are backend/internal/settings' and the runner's, not the decoder's.
				wantGo := dir == "valid" || dir == "rules" && name != "asset-is-stable.json"
				if (derr == nil) != wantGo {
					t.Errorf("Go decoder: %v", derr)
				}
			})
		}
	}
}

func TestSettingsDecode(t *testing.T) {
	fixtureDir := filepath.Join(fixtureRoot, SettingsSchemaV2)
	b, _ := os.ReadFile(filepath.Join(fixtureDir, "valid/hysteresis-fraction.json"))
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
	b, _ = os.ReadFile(filepath.Join(fixtureDir, "valid/base-eth-exit-to-cash.json"))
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
		b, _ := os.ReadFile(filepath.Join(fixtureDir, "valid", file))
		if s, err := DecodeSettings(b); err != nil || s.DecisionModel != want.mode || s.ModelThresholdBps != want.bps {
			t.Fatalf("%s: %+v %v", file, s, err)
		}
	}
	if _, err := DecodeSettings(append(b[:len(b)-2:len(b)-2], []byte(`, "maDays": 60}`)...)); err == nil {
		t.Fatal("repeated member accepted")
	}
}

func TestExplicitSlippageRequiresQuoteBoundRunner(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(fixtureRoot, SettingsSchema, "valid/exit-slippage-limit.json"))
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := DecodeSettings(b)
	if err != nil || decoded.MaxSlippageBps == nil || *decoded.MaxSlippageBps != 45 {
		t.Fatalf("v3 slippage: %+v %v", decoded, err)
	}
	if _, err := sdk.NewEngine(Spec(), b, sdk.Options{}); err != nil {
		t.Fatalf("the legacy runner must load schema-valid settings: %v", err)
	}
	set := settings(map[string]string{"schemaVersion": `"3"`, "maxSlippageBps": "45"})
	wantHold(t, eval(t, set, mkt(now, stayOn)), CodeSlippageUnavailable, "")
}

func TestDefaultSettingsOmitQuoteSlippage(t *testing.T) {
	opts := Defaults(296, stable, asset)
	raw, err := json.Marshal(opts)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte(`"maxSlippageBps"`)) {
		t.Fatalf("default quote slippage appeared in encoded settings: %s", raw)
	}
}
