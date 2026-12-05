package schemas

// Tests for the S0 contract freeze: report payload v2, the indexer read schemas, the reason catalog, the BYO
// proposal schemas and EIP-712 types, and the vector case lists that later PRs fill. The Go checkers for these
// documents come later (B1a, B3, B4, D3); until then the schemas alone are checked against their fixtures.

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// compileID compiles the schema in file rel by its $id, with every schema under schemas/ registered by its $id, so
// cross-file references such as the heartbeat's report-record.v1 resolve.
func compileID(t *testing.T, rel string, fragment string) *jsonschema.Schema {
	t.Helper()
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	c.AssertFormat()
	var want string
	err := filepath.WalkDir(schemasDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".schema.json") {
			return nil
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			return err
		}
		id, _ := doc.(map[string]any)["$id"].(string)
		if id == "" {
			return nil
		}
		if err := c.AddResource(id, doc); err != nil {
			return err
		}
		if r, _ := filepath.Rel(schemasDir, path); filepath.ToSlash(r) == rel {
			want = id
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if want == "" {
		t.Fatalf("%s: no $id", rel)
	}
	s, err := c.Compile(want + fragment)
	if err != nil {
		t.Fatalf("compile %s: %v", rel, err)
	}
	return s
}

// runFixtures checks examples/<dir>/valid against s (must pass) and examples/<dir>/invalid (must fail).
func runFixtures(t *testing.T, s *jsonschema.Schema, dir string) {
	t.Helper()
	for _, kind := range []string{"valid", "invalid"} {
		for name, b := range fixtures(t, dir+"/"+kind) {
			t.Run(dir+"/"+kind+"/"+name, func(t *testing.T) {
				if !json.Valid(b) {
					t.Fatal("fixture is not JSON")
				}
				err := schemaValid(s, b)
				if kind == "valid" && err != nil {
					t.Errorf("schema rejected valid fixture: %v", err)
				}
				if kind == "invalid" && err == nil {
					t.Error("schema accepted invalid fixture")
				}
			})
		}
	}
}

func TestReportPayloadV2Fixtures(t *testing.T) {
	for _, kind := range []string{"hold", "decision", "execution-context"} {
		runFixtures(t, compileID(t, "reports/payloads/"+kind+".v2.schema.json", ""), "reports/"+kind+".v2")
	}
}

// TestReportV2SharedDefs checks that every $defs entry the v2 payloads share is defined identically, so one reason,
// field, provider, or watch rule holds for every kind.
func TestReportV2SharedDefs(t *testing.T) {
	seen := map[string]json.RawMessage{}
	from := map[string]string{}
	for _, kind := range []string{"hold", "decision", "execution-context"} {
		var doc struct {
			Defs map[string]json.RawMessage `json:"$defs"`
		}
		readJSON(t, "reports/payloads/"+kind+".v2.schema.json", &doc)
		for name, def := range doc.Defs {
			if prev, ok := seen[name]; ok && !bytes.Equal(compact(t, prev), compact(t, def)) {
				t.Errorf("$defs.%s differs between %s.v2 and %s.v2", name, from[name], kind)
			}
			seen[name], from[name] = def, kind
		}
	}
	for _, name := range []string{"reason", "field", "provider", "watch", "reasons", "code", "model"} {
		if _, ok := seen[name]; !ok {
			t.Errorf("no v2 payload defines $defs.%s", name)
		}
	}
}

func TestIndexerSchemaFixtures(t *testing.T) {
	for _, name := range []string{"heartbeat", "activity", "summary", "history", "proposals", "adapters"} {
		runFixtures(t, compileID(t, "indexer/"+name+".v1.schema.json", ""), "indexer/"+name+".v1")
	}
}

func TestBYOProposalFixtures(t *testing.T) {
	for _, kind := range []string{"permit.grant", "permit.change", "permit.revoke", "adapter.enable"} {
		runFixtures(t, compileID(t, "byo/proposal."+kind+".v1.schema.json", ""), "byo/proposal."+kind+".v1")
	}
}

type catalogEntry struct {
	Group    string `json:"group"`
	Template string `json:"template"`
	Fields   []struct {
		Key  string `json:"key"`
		Kind string `json:"kind"`
	} `json:"fields"`
}

type catalogDoc struct {
	Names    map[string]string                  `json:"names"`
	Fallback struct{ Template string }          `json:"fallback"`
	Custom   struct{ Template string }          `json:"custom"`
	Shared   map[string]catalogEntry            `json:"shared"`
	Plan     map[string]catalogEntry            `json:"plan"`
	Strategy map[string]map[string]catalogEntry `json:"strategies"`
}

func (c catalogDoc) lookup(strategy, code string) (catalogEntry, bool) {
	if e, ok := c.Strategy[strategy][code]; ok {
		return e, true
	}
	e, ok := c.Shared[code]
	return e, ok
}

var placeholderRE = regexp.MustCompile(`\{([^{}]*)\}`)

// bannedCopy are the copy-rule tokens of PLAN 1.2 rule 6 and Q1 that a catalog template must never contain.
var bannedCopy = regexp.MustCompile(`(?i)\bsafe(ly)?\b|\brecommended\b|\bguaranteed\b|\bAPY\b`)

// TestCatalog checks the catalog against its schema and the template rules: every template passes
// sdk.CheckTemplate and the copy rules, its placeholders are exactly its declared fields, and every code PLAN 2
// names has an entry.
func TestCatalog(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(schemasDir, "reports/catalog.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := schemaValid(compileID(t, "reports/catalog.v1.schema.json", ""), b); err != nil {
		t.Fatalf("catalog.json fails its schema: %v", err)
	}
	var c catalogDoc
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	check := func(where, tmpl string, fields []string) {
		if err := sdk.CheckTemplate(tmpl); err != nil {
			t.Errorf("%s: %v", where, err)
		}
		if bannedCopy.MatchString(tmpl) {
			t.Errorf("%s: template breaks the copy rules: %q", where, tmpl)
		}
		used := map[string]bool{}
		for _, m := range placeholderRE.FindAllStringSubmatch(tmpl, -1) {
			used[m[1]] = true
		}
		declared := map[string]bool{}
		for _, k := range fields {
			if declared[k] {
				t.Errorf("%s: field %s declared twice", where, k)
			}
			declared[k] = true
			if !used[k] {
				t.Errorf("%s: field %s is declared but not used", where, k)
			}
		}
		for k := range used {
			if !declared[k] {
				t.Errorf("%s: placeholder {%s} has no declared field", where, k)
			}
		}
	}
	checkMap := func(scope string, m map[string]catalogEntry) {
		for code, e := range m {
			if !sdk.Code(code).Valid() {
				t.Errorf("%s/%s: invalid code", scope, code)
			}
			keys := make([]string, len(e.Fields))
			for i, f := range e.Fields {
				keys[i] = f.Key
			}
			check(scope+"/"+code, e.Template, keys)
		}
	}
	checkMap("shared", c.Shared)
	checkMap("plan", c.Plan)
	for s, m := range c.Strategy {
		checkMap("strategies/"+s, m)
		for code := range m {
			if _, dup := c.Shared[code]; dup {
				t.Errorf("strategies/%s/%s shadows a shared code", s, code)
			}
		}
	}
	check("fallback", c.Fallback.Template, nil)
	check("custom", c.Custom.Template, []string{"code"})

	for _, code := range []string{"byo-waiting-signal", "byo-buy-signal", "byo-sell-signal", "byo-cash-used", "byo-budget-used",
		"byo-window-full", "byo-price-floor", "byo-goal-reached", "byo-practice", "watch-dip", "watch-take-profit", "watch-news",
		"watch-buy-line", "watch-cash-line", "watch-close-at"} {
		if _, ok := c.Shared[code]; !ok {
			t.Errorf("shared code %s missing", code)
		}
	}
	for s, codes := range map[string][]string{
		"trench-digger": {"take-profit-waiting", "no-dip", "finished-took-profit", "cooldown", "max-buys-today",
			"settings-mismatch", "book-unreadable"},
		"weathervane": {"in-cash", "on-target", "buy-pause", "flip-pause", "fill-cost-high", "parked", "parked-holding", "park-exit",
			"settings-mismatch", "book-unreadable"},
	} {
		for _, code := range codes {
			if _, ok := c.Strategy[s][code]; !ok {
				t.Errorf("strategies/%s/%s missing", s, code)
			}
		}
	}
	for _, code := range []string{"plan-starting", "plan-sell-only", "plan-no-cash", "plan-ended-stopped", "plan-ended-took-profit",
		"plan-ended-budget-used", "plan-ended-on-date", "plan-ended-replaced", "liveness-first-check-pending", "liveness-live",
		"liveness-late", "liveness-quiet", "chain-no-trading", "settings-missing", "settings-invalid", "plan-exit-take-profit",
		"plan-exit-take-profit-repeat", "plan-exit-on-park-cash", "plan-exit-on-park-hold", "plan-exit-on-date",
		"plan-exit-until-stopped", "plan-parked"} {
		if _, ok := c.Plan[code]; !ok {
			t.Errorf("plan code %s missing", code)
		}
	}
	// Every settings verifier code can be a summary plan.settingsInvalidCode, so each needs a sentence.
	for _, code := range settingsCodes {
		if _, ok := c.Plan[code]; !ok {
			t.Errorf("settings verifier code %s has no plan entry", code)
		}
	}
}

// settingsCodes are the settings verifier's codes, the values summary.v1 plan.settingsInvalidCode can take.
var settingsCodes = []string{
	settings.CodeCalldataMalformed, settings.CodeSuffixMissing, settings.CodeBadMagic, settings.CodeTruncated,
	settings.CodeTooLarge, settings.CodeTrailingBytes, settings.CodeBadJSON, settings.CodeDuplicateKey,
	settings.CodeNotCanonical, settings.CodeSchemaInvalid, settings.CodeAssetIsStable, settings.CodeDuplicateAsset,
	settings.CodeTriggerDuplicate, settings.CodeBasketSum, settings.CodeBasketTargetTotal, settings.CodeTrimNotAboveTarget,
	settings.CodeBandOutsideRange, settings.CodeExecutionUnavailable, settings.CodeChainMismatch, settings.CodeBuyNotGranted,
	settings.CodeSellNotGranted, settings.CodeAmountPrecision, settings.CodeAmountAboveCap, settings.CodeMaxBuysAboveRate,
	settings.CodeTokenNotAllowed, settings.CodeOracleCheckDisabled, settings.CodeSpreadAboveDefault,
	settings.CodeStalenessAboveDefault, settings.CodeFeedStale, settings.CodeFeedAnswerInvalid, settings.CodeTxFailed,
	settings.CodeWrongTarget, settings.CodeNotOwner, settings.CodeNoOwnerEvent,
}

type v2Reason struct {
	Code   string `json:"code"`
	Fields []struct {
		Key  string `json:"key"`
		Kind string `json:"kind"`
	} `json:"fields"`
}

// TestV2ExamplesRender checks that every standard code in the valid v2 examples has a catalog entry and carries every
// field its template needs with the declared kind, so each example renders to a full sentence.
func TestV2ExamplesRender(t *testing.T) {
	var c catalogDoc
	readJSON(t, "reports/catalog.json", &c)
	for _, kind := range []string{"hold", "decision"} {
		for name, b := range fixtures(t, "reports/"+kind+".v2/valid") {
			var p struct {
				Strategy struct{ Name string } `json:"strategy"`
				Reasons  []v2Reason            `json:"reasons"`
				Watch    []v2Reason            `json:"watch"`
			}
			if err := json.Unmarshal(b, &p); err != nil {
				t.Fatal(err)
			}
			for _, r := range append(p.Reasons, p.Watch...) {
				if strings.HasPrefix(r.Code, "x-") {
					continue
				}
				e, ok := c.lookup(p.Strategy.Name, r.Code)
				if !ok {
					t.Errorf("%s.v2/%s: code %s has no catalog entry for %s", kind, name, r.Code, p.Strategy.Name)
					continue
				}
				have := map[string]string{}
				for _, f := range r.Fields {
					have[f.Key] = f.Kind
				}
				for _, f := range e.Fields {
					if have[f.Key] != f.Kind {
						t.Errorf("%s.v2/%s: %s needs field %s of kind %s, has %q", kind, name, r.Code, f.Key, f.Kind, have[f.Key])
					}
				}
			}
		}
	}
}

// TestVectorCaseLists checks the case lists later PRs fill: each file parses, case names are unique kebab-case, and
// every render-vector reason is a valid v2 reason.
func TestVectorCaseLists(t *testing.T) {
	reason := compileID(t, "reports/payloads/hold.v2.schema.json", "#/$defs/reason")
	nameRE := regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	for _, rel := range []string{"indexer/plan-state-vectors.json", "money/vectors.json", "reports/render-vectors.json", "byo/vectors.json"} {
		var doc struct {
			SchemaVersion string `json:"schemaVersion"`
			Status        string `json:"status"`
			Cases         []struct {
				Name        string          `json:"name"`
				Description string          `json:"description"`
				Reason      json.RawMessage `json:"reason"`
			} `json:"cases"`
		}
		readJSON(t, rel, &doc)
		if doc.SchemaVersion != "1" || doc.Status == "" || len(doc.Cases) == 0 {
			t.Errorf("%s: missing schemaVersion, status, or cases", rel)
		}
		seen := map[string]bool{}
		for _, c := range doc.Cases {
			if !nameRE.MatchString(c.Name) || seen[c.Name] || c.Description == "" {
				t.Errorf("%s: case %q has a bad or repeated name, or no description", rel, c.Name)
			}
			seen[c.Name] = true
			if rel == "reports/render-vectors.json" {
				if err := schemaValid(reason, c.Reason); err != nil {
					t.Errorf("%s %s: reason is not a v2 reason: %v", rel, c.Name, err)
				}
			}
		}
	}
	var words struct {
		Words []string `json:"words"`
	}
	readJSON(t, "byo/wordlist.json", &words)
	if n := len(words.Words); n != 0 && n != 256 {
		t.Errorf("byo/wordlist.json has %d words, want 256 (or 0 until D3)", n)
	}
}

// TestBYOEIP712Types checks that each type string in eip712-byo.json is the encodeType of its field list, that its
// domains differ from the report domains, and that every kind names a proposal schema that exists.
func TestBYOEIP712Types(t *testing.T) {
	type field struct{ Name, Type string }
	var doc struct {
		Domains     map[string]struct{ Name, Version string } `json:"domains"`
		Types       map[string][]field                        `json:"types"`
		TypeStrings map[string]string                         `json:"typeStrings"`
		Kinds       map[string]string                         `json:"kinds"`
	}
	readJSON(t, "byo/eip712-byo.json", &doc)
	var reports struct {
		Domains map[string]struct{ Name string } `json:"domains"`
	}
	readJSON(t, "reports/eip712.json", &reports)
	names := []string{}
	for n := range doc.Types {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		parts := make([]string, len(doc.Types[n]))
		for i, f := range doc.Types[n] {
			parts[i] = f.Type + " " + f.Name
		}
		if got := n + "(" + strings.Join(parts, ",") + ")"; got != doc.TypeStrings[n] {
			t.Errorf("%s: type string %q, fields give %q", n, doc.TypeStrings[n], got)
		}
	}
	for _, want := range []string{"AgentPairing", "AgentProposal"} {
		if _, ok := doc.Types[want]; !ok {
			t.Errorf("type %s missing", want)
		}
		d, ok := doc.Domains[want]
		if !ok || d.Version != "1" {
			t.Errorf("domain %s missing or not version 1", want)
		}
		for _, r := range reports.Domains {
			if r.Name == d.Name {
				t.Errorf("domain %s reuses report domain name %q", want, d.Name)
			}
		}
	}
	for kind, file := range doc.Kinds {
		if file != "proposal."+kind+".v1.schema.json" {
			t.Errorf("kind %s maps to %s", kind, file)
		}
		compileID(t, "byo/"+file, "")
	}
}

func readJSON(t *testing.T, rel string, v any) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(schemasDir, rel))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, v); err != nil {
		t.Fatalf("%s: %v", rel, err)
	}
}

func compact(t *testing.T, b []byte) []byte {
	t.Helper()
	var out bytes.Buffer
	if err := json.Compact(&out, b); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}
