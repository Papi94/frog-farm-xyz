package catalog

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

const root = "../../.."

// The generated catalog, its embedded copy, and the filled render vectors are what the Go templates make now: the
// same check as go run ./cmd/catalog -check.
func TestGeneratedFilesAreCurrent(t *testing.T) {
	files, err := Generate(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		b, err := os.ReadFile(f.Path)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(b, f.Data) {
			t.Errorf("%s is out of date; run go run ./cmd/catalog from backend/", f.Path)
		}
	}
}

// Every roster code has an entry, every template passes the copy rules, and no strategy code shadows a shared one.
func TestCatalogCoversTheRoster(t *testing.T) {
	d, err := Build(Roster()...)
	if err != nil {
		t.Fatal(err)
	}
	if d.Source != Source {
		t.Fatalf("source %q", d.Source)
	}
	for _, sp := range Roster() {
		for _, c := range sp.Codes {
			if _, ok := d.Lookup(sp.Name, string(c)); !ok {
				t.Errorf("%s/%s has no entry", sp.Name, c)
			}
		}
		for c := range d.Strategies[sp.Name] {
			if _, ok := d.Shared[c]; ok {
				t.Errorf("%s/%s shadows a shared code", sp.Name, c)
			}
		}
	}
	for _, c := range append(sdk.WatchCodes(), sdk.BuiltinCodes()...) {
		if _, ok := d.Shared[string(c)]; !ok {
			t.Errorf("shared %s missing", c)
		}
	}
	for _, c := range []string{CodeRunnerCheck, CodeOperatorGasLow} {
		if _, ok := d.Shared[c]; !ok {
			t.Errorf("runner code %s missing", c)
		}
	}
	if err := d.Check(); err != nil {
		t.Fatal(err)
	}
}

// The copy rules reject parentheses, em and en dashes, and banned words.
func TestCheckCopy(t *testing.T) {
	for _, bad := range []string{"Held (for now).", "Held — for now.", "Held – for now.", "A safe buy.", "Recommended.", "Guaranteed.", "APY of 5."} {
		if CheckCopy(bad) == nil {
			t.Errorf("%q passed the copy rules", bad)
		}
	}
	d, err := Build(Roster()...)
	if err != nil {
		t.Fatal(err)
	}
	d.Shared["too-small"] = Entry{Group: GroupReason, Template: "Held (too small).", Fields: []Field{}}
	if d.Check() == nil {
		t.Fatal("a template with parentheses passed Check")
	}
}

// Render follows the catalog lookup: strategy first, then shared, names for name fields, custom for x- codes, and
// fallback for an unknown code, a missing field, or a field of the wrong kind.
func TestRender(t *testing.T) {
	d, err := Build(Roster()...)
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(root, RenderVectorsPath))
	if err != nil {
		t.Fatal(err)
	}
	var rv RenderVectors
	if err := json.Unmarshal(b, &rv); err != nil {
		t.Fatal(err)
	}
	if len(rv.Cases) == 0 {
		t.Fatal("no render vectors")
	}
	for _, c := range rv.Cases {
		s := ""
		if c.Strategy != nil {
			s = *c.Strategy
		}
		if c.Want == nil || d.Render(s, c.Reason, c.Plan != "") != *c.Want {
			t.Errorf("%s: want %v", c.Name, c.Want)
		}
		if strings.ContainsAny(*c.Want, "()—–") {
			t.Errorf("%s: %q breaks the copy rules", c.Name, *c.Want)
		}
	}
	got := d.Render("trench-digger", V2Reason{Code: "cooldown", Fields: []V2Field{{Key: "every", Kind: "seconds", Value: "5400"},
		{Key: "next", Kind: "time", Value: "1796410200"}}}, false)
	if !strings.Contains(got, "less than 1 hour 30 minutes ago") {
		t.Fatalf("seconds: %q", got)
	}
}

// Every simulation error code a report can carry has a shared catalog line.
func TestSimulationCodesHaveLines(t *testing.T) {
	d, err := Build(Roster()...)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range vault.SimulationCodes() {
		if _, ok := d.Shared[c]; !ok {
			t.Errorf("simulation code %s has no shared line", c)
		}
	}
	if len(simulationEntries) != len(vault.SimulationCodes()) {
		t.Errorf("simulationEntries has %d lines for %d codes", len(simulationEntries), len(vault.SimulationCodes()))
	}
}

// The vault page summarizes a report's checks from these plan lines, so a hold never reads as a failed check
// and a runner check never shows its raw name.
func TestCheckSummaryLines(t *testing.T) {
	d, err := Build(Roster()...)
	if err != nil {
		t.Fatal(err)
	}
	for code, want := range map[string]string{
		"plan-checks-holding":         "Holding · no trade needed",
		"plan-check-snapshot-binding": "Vault data matches the chain",
		"plan-activity-reports-note":  "What the agent says it did. The chain is the final record.",
	} {
		if got := d.Plan[code].Template; got != want {
			t.Errorf("%s = %q, want %q", code, got, want)
		}
	}
	cooldown := d.Render("", V2Reason{Code: "plan-checks-waiting-cooldown", Fields: []V2Field{{Key: "every", Kind: "seconds", Value: "21600"}}}, true)
	if cooldown != "Waiting · last buy was under 6 hours ago" {
		t.Errorf("cooldown summary = %q", cooldown)
	}
	// The trend line states both prices and no signed percentage.
	trend := d.Strategies["weathervane"]["trend"].Template
	if strings.Contains(trend, "{dist}") || strings.Contains(trend, "against") {
		t.Errorf("weathervane trend line still carries a signed distance: %q", trend)
	}
}
