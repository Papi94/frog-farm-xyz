package template

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
)

const settings = `{"schemaVersion":"1","farmhand":"price-line","buyBelowUsd":"60000","buySize":"10","cooldownHours":12}`

var now = time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

// sdktest.New gives a healthy snapshot: a live 20 tUSDC per-trade permit, fresh vault prices, and a tWBTC asset on the
// BTC-USD market. Each test changes only what it is about.
func TestBuysBelowTheLine(t *testing.T) {
	snap := sdktest.New(now, 50_000_00000000).Ticker(50_000_00000000, time.Minute).Build()
	o := sdktest.Evaluate(t, Spec(), settings, snap)
	if o.Action != sdk.ActionBuy || o.Order.AmountIn.Cmp(sdktest.USDC(10)) != 0 {
		t.Fatalf("got %s %+v", o.Action, o.Hold)
	}
	if o.Journal != "Bought 10 tUSDC of tWBTC. The price $50,000 is at or below your line of $60,000." {
		t.Fatalf("journal %q", o.Journal)
	}
}

func TestHoldsAboveTheLineAndOnCooldown(t *testing.T) {
	above := sdktest.New(now, 70_000_00000000).Ticker(70_000_00000000, time.Minute).Build()
	if o := sdktest.Evaluate(t, Spec(), settings, above); o.Hold == nil || o.Hold.Code != CodeAboveLine {
		t.Fatalf("above the line: %+v", o)
	}
	recent := sdktest.New(now, 50_000_00000000).Ticker(50_000_00000000, time.Minute).
		Trade(3*time.Hour, sdk.ActionBuy, sdktest.USDC(10)).Build()
	if o := sdktest.Evaluate(t, Spec(), settings, recent); o.Hold == nil || o.Hold.Code != CodeCooldown {
		t.Fatalf("cooldown: %+v", o)
	}
}

// What the runner guarantees, seen from the template: an oversized buySize is clamped to the permit, and a stale
// price holds before Decide runs.
func TestRunnerGuarantees(t *testing.T) {
	big := `{"schemaVersion":"1","farmhand":"price-line","buyBelowUsd":"60000","buySize":"5000","cooldownHours":12}`
	snap := sdktest.New(now, 50_000_00000000).Ticker(50_000_00000000, time.Minute).Build()
	o := sdktest.Evaluate(t, Spec(), big, snap)
	if o.Order == nil || o.Order.AmountIn.Cmp(sdktest.USDC(20)) != 0 || o.Order.LimitedBy != "per-trade-cap" {
		t.Fatalf("clamp: %+v", o.Order)
	}
	stale := sdktest.New(now, 50_000_00000000).Ticker(50_000_00000000, time.Hour).Build()
	if o := sdktest.Evaluate(t, Spec(), settings, stale); o.Hold == nil || o.Hold.Code != sdk.CodeSourceStale {
		t.Fatalf("stale: %+v", o)
	}
}

// The schema stub and DecodeSettings agree on a valid and a few invalid documents.
func TestSettingsSchemaStub(t *testing.T) {
	abs, _ := filepath.Abs("settings.schema.json")
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	s, err := c.Compile(abs)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(abs); err != nil {
		t.Fatal(err)
	}
	for doc, valid := range map[string]bool{
		settings: true,
		`{"schemaVersion":"1","farmhand":"price-line","buyBelowUsd":"60000","buySize":"0","cooldownHours":12}`:        false,
		`{"schemaVersion":"1","farmhand":"price-line","buyBelowUsd":"60000","buySize":"10","cooldownHours":0}`:        false,
		`{"schemaVersion":"1","farmhand":"price-line","buyBelowUsd":"60000","buySize":"10","cooldownHours":12,"x":1}`: false,
		`{"schemaVersion":"1","farmhand":"other","buyBelowUsd":"60000","buySize":"10","cooldownHours":12}`:            false,
		`{"schemaVersion":"1","farmhand":"price-line","buyBelowUsd":60000,"buySize":"10","cooldownHours":12}`:         false,
	} {
		inst, _ := jsonschema.UnmarshalJSON(bytes.NewReader([]byte(doc)))
		_, derr := DecodeSettings([]byte(doc))
		if (s.Validate(inst) == nil) != valid || (derr == nil) != valid {
			t.Errorf("%s: schema and decoder disagree with %v", doc, valid)
		}
	}
}
