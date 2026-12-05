package settings

import (
	"bytes"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

const schemasDir = "../../../schemas"

func readDir(t *testing.T, dir string) map[string][]byte {
	t.Helper()
	out := map[string][]byte{}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".json") {
			b, err := os.ReadFile(filepath.Join(dir, e.Name()))
			if err != nil {
				t.Fatal(err)
			}
			out[e.Name()] = b
		}
	}
	if len(out) == 0 {
		t.Fatalf("no fixtures in %s", dir)
	}
	return out
}

func TestEmbeddedSchemasMatchSpec(t *testing.T) {
	for _, id := range SchemaIDs {
		name := id + ".schema.json"
		spec, err := os.ReadFile(filepath.Join(schemasDir, "farmhands", name))
		if err != nil {
			t.Fatal(err)
		}
		embedded, err := schemaFS.ReadFile("schemas/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(spec, embedded) {
			t.Errorf("schemas/%s differs from schemas/farmhands/%s; copy it again", name, name)
		}
	}
}

// permitFixture is the JSON form of a permit in the rules fixtures.
type permitFixture struct {
	ChainID        uint64 `json:"chainId"`
	Now            uint64 `json:"now"`
	StableDecimals uint8  `json:"stableDecimals"`
	Grants         []struct {
		GrantID                string         `json:"grantId"`
		Adapter                common.Address `json:"adapter"`
		In                     common.Address `json:"in"`
		Out                    common.Address `json:"out"`
		MaxAmountPerTrade      string         `json:"maxAmountPerTrade"`
		TotalBudget            string         `json:"totalBudget"`
		Expiry                 uint64         `json:"expiry"`
		Revoked                bool           `json:"revoked"`
		MaxExecutionsPerWindow uint32         `json:"maxExecutionsPerWindow"`
		WindowSeconds          uint32         `json:"windowSeconds"`
	} `json:"grants"`
	Tokens []struct {
		Address             common.Address `json:"address"`
		Allowed             bool           `json:"allowed"`
		OracleCheckDisabled bool           `json:"oracleCheckDisabled"`
		Feed                common.Address `json:"feed"`
		MaxSpreadBps        uint16         `json:"maxSpreadBps"`
		MaxStaleness        uint32         `json:"maxStaleness"`
		FeedUpdatedAt       *uint64        `json:"feedUpdatedAt"`
		FeedAnswer          *string        `json:"feedAnswer"`
	} `json:"tokens"`
	GuardedAdapters []common.Address `json:"guardedAdapters"`
}

func bigDec(t *testing.T, s string) *big.Int {
	t.Helper()
	v, ok := new(big.Int).SetString(s, 10)
	if !ok {
		t.Fatalf("bad integer %q", s)
	}
	return v
}

func (f *permitFixture) permit(t *testing.T) *Permit {
	d := f.StableDecimals
	p := &Permit{ChainID: f.ChainID, Now: f.Now, StableDecimals: &d, GuardedAdapters: f.GuardedAdapters}
	for _, g := range f.Grants {
		p.Grants = append(p.Grants, PermitGrant{
			GrantID: bigDec(t, g.GrantID), Adapter: g.Adapter, In: g.In, Out: g.Out,
			MaxAmountPerTrade: bigDec(t, g.MaxAmountPerTrade), TotalBudget: bigDec(t, g.TotalBudget),
			Expiry: g.Expiry, Revoked: g.Revoked,
			MaxExecutionsPerWindow: g.MaxExecutionsPerWindow, WindowSeconds: g.WindowSeconds,
		})
	}
	if f.Tokens != nil {
		p.Tokens = []PermitToken{}
	}
	for _, tk := range f.Tokens {
		pt := PermitToken{Address: tk.Address, Allowed: tk.Allowed, OracleCheckDisabled: tk.OracleCheckDisabled,
			Feed: tk.Feed, MaxSpreadBps: tk.MaxSpreadBps, MaxStaleness: tk.MaxStaleness}
		if tk.FeedUpdatedAt != nil {
			pt.FeedRead, pt.FeedUpdatedAt, pt.FeedAnswer = true, *tk.FeedUpdatedAt, bigDec(t, *tk.FeedAnswer)
		}
		p.Tokens = append(p.Tokens, pt)
	}
	return p
}

// TestFixtures runs the shared fixtures through Check: valid documents pass with no issues, invalid ones fail with
// schema-invalid, and each rules case yields exactly its expected issues.
func TestFixtures(t *testing.T) {
	for _, fh := range SchemaIDs {
		dir := filepath.Join(schemasDir, "examples", "farmhands", fh)
		for name, b := range readDir(t, filepath.Join(dir, "valid")) {
			s, issues, err := Check(b, nil)
			if err != nil || len(issues) != 0 {
				t.Errorf("%s valid/%s: err %v, issues %v", fh, name, err, issues)
				continue
			}
			if s.Schema != fh || !strings.HasPrefix(fh, s.Farmhand+".v") {
				t.Errorf("%s valid/%s: farmhand %q schema %q", fh, name, s.Farmhand, s.Schema)
			}
			if (s.TrenchDigger != nil) != (fh == "trench-digger.v1") || (s.TrenchDiggerV2 != nil) != (fh == "trench-digger.v2") ||
				(s.Balancer != nil) != (fh == "balancer.v1") ||
				(s.Weathervane != nil) != (fh == "weathervane.v1") || (s.WeathervaneV2 != nil) != (fh == "weathervane.v2") ||
				(s.WeathervaneV3 != nil) != (fh == "weathervane.v3") {
				t.Errorf("%s valid/%s: wrong typed member", fh, name)
			}
		}
		for name, b := range readDir(t, filepath.Join(dir, "invalid")) {
			_, issues, err := Check(b, nil)
			if err != nil || len(issues) != 1 || issues[0].Code != CodeSchemaInvalid {
				t.Errorf("%s invalid/%s: err %v, issues %v; want schema-invalid", fh, name, err, issues)
			}
		}
		for name, b := range readDir(t, filepath.Join(dir, "rules")) {
			var c struct {
				Settings json.RawMessage `json:"settings"`
				Permit   *permitFixture  `json:"permit"`
				Expect   []Issue         `json:"expect"`
			}
			var extra struct {
				Description string `json:"description"`
			}
			if err := json.Unmarshal(b, &extra); err != nil || extra.Description == "" {
				t.Errorf("%s rules/%s: no description", fh, name)
			}
			if err := json.Unmarshal(b, &c); err != nil || c.Expect == nil {
				t.Fatalf("%s rules/%s: %v (expect must be present)", fh, name, err)
			}
			var p *Permit
			if c.Permit != nil {
				p = c.Permit.permit(t)
			}
			_, issues, err := Check(c.Settings, p)
			if err != nil {
				t.Errorf("%s rules/%s: %v", fh, name, err)
				continue
			}
			if issues == nil {
				issues = []Issue{}
			}
			if !reflect.DeepEqual(issues, c.Expect) {
				t.Errorf("%s rules/%s:\n got  %v\n want %v", fh, name, issues, c.Expect)
			}
		}
	}
}

// TestIndexerPermitSkipsAmounts checks that a permit without stable decimals runs the grant rules but not the
// amount rules.
func TestIndexerPermitSkipsAmounts(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(schemasDir, "examples/farmhands/trench-digger.v1/rules/amount-above-cap.json"))
	if err != nil {
		t.Fatal(err)
	}
	var c struct {
		Settings json.RawMessage `json:"settings"`
		Permit   permitFixture   `json:"permit"`
	}
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	p := c.Permit.permit(t)
	p.StableDecimals = nil
	if _, issues, err := Check(c.Settings, p); err != nil || len(issues) != 0 {
		t.Errorf("without decimals: %v %v", issues, err)
	}
	p.Grants = nil
	if _, issues, _ := Check(c.Settings, p); len(issues) != 1 || issues[0].Code != CodeBuyNotGranted {
		t.Errorf("without grants: %v", issues)
	}
}

func TestCheckDecodeErrors(t *testing.T) {
	for in, code := range map[string]string{
		`{"farmhand":"balancer","farmhand":"weathervane"}`: CodeDuplicateKey,
		`{"farmhand":`: CodeBadJSON,
		"":             CodeBadJSON,
		`{"notes":"` + strings.Repeat("a", MaxSettingsBytes) + `"}`: CodeTooLarge,
	} {
		if _, _, err := Check([]byte(in), nil); CodeOf(err) != code {
			t.Errorf("%.40s: got %v, want %s", in, err, code)
		}
	}
	for _, in := range []string{`{}`, `[]`, `{"farmhand":"steady-buyer"}`, `{"farmhand":7}`} {
		_, issues, err := Check([]byte(in), nil)
		if err != nil || len(issues) != 1 || issues[0].Code != CodeSchemaInvalid {
			t.Errorf("%s: %v %v", in, issues, err)
		}
	}
}

func TestCheckHashesCanonicalForm(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(schemasDir, "examples/farmhands/weathervane.v1/valid/hedera-btc-eth-notes.json"))
	if err != nil {
		t.Fatal(err)
	}
	s, _, err := Check(b, nil)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(s.Canonical, b) || s.Hash != Hash(s.Canonical) {
		t.Fatal("pretty fixture should canonicalize to different bytes with the hash of the canonical form")
	}
	again, _, err := Check(s.Canonical, nil)
	if err != nil || !bytes.Equal(again.Canonical, s.Canonical) || again.Weathervane.Notes != s.Weathervane.Notes {
		t.Fatal("canonical form is not stable")
	}
}

// Each Weathervane version validates against its own schema. Unknown versions fail at /schemaVersion.
func TestSchemaVersionSelectsTheSchema(t *testing.T) {
	v2, err := os.ReadFile(filepath.Join(schemasDir, "examples/farmhands/weathervane.v2/valid/hedera-btc-defaults.json"))
	if err != nil {
		t.Fatal(err)
	}
	s, err := Valid(v2, nil)
	if err != nil || s.Schema != "weathervane.v2" || s.WeathervaneV2 == nil || s.Weathervane != nil || s.Farmhand != FarmhandWeathervane {
		t.Fatalf("v2: %+v %v", s, err)
	}
	v1, err := os.ReadFile(filepath.Join(schemasDir, "examples/farmhands/weathervane.v1/valid/hedera-btc-eth-notes.json"))
	if err != nil {
		t.Fatal(err)
	}
	if s, err := Valid(v1, nil); err != nil || s.Schema != "weathervane.v1" || s.Weathervane == nil || s.WeathervaneV2 != nil {
		t.Fatalf("v1: %+v %v", s, err)
	}
	v3 := readFixture(t, "weathervane.v3/valid/exit-before-expiry.json")
	trend, err := Valid(v3, nil)
	if err != nil || trend.Schema != "weathervane.v3" || trend.WeathervaneV3 == nil ||
		!trend.WeathervaneV3.ExitBeforeExpiry || trend.WeathervaneV2 != nil {
		t.Fatalf("v3: %+v %v", trend, err)
	}
	got := tokensOf(trend)
	want := tokensOf(s)
	if !reflect.DeepEqual(got, want) || len(got) != 2 || got[1] != common.HexToAddress(s.WeathervaneV2.Asset) {
		t.Fatalf("v3 assets %v, v2 assets %v", got, want)
	}
	v4 := bytes.Replace(v3, []byte(`"schemaVersion": "3"`), []byte(`"schemaVersion": "4"`), 1)
	if _, issues, err := Check(v4, nil); err != nil || len(issues) != 1 || issues[0] != (Issue{CodeSchemaInvalid, "/schemaVersion"}) {
		t.Fatalf("v4: %v %v", issues, err)
	}
}

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(schemasDir, "examples/farmhands", name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// trench-digger.v1 and trench-digger.v2 both validate, each against its own schema. v1 accepts the newsGate member
// its schema allows, and v2 decodes the exit: absent is hold, and only takeProfit reports TakeProfit.
func TestTrenchDiggerVersions(t *testing.T) {
	s, err := Valid(readFixture(t, "trench-digger.v1/valid/news-gate-off.json"), nil)
	if err != nil || s.Schema != "trench-digger.v1" || s.TrenchDigger == nil || s.TrenchDiggerV2 != nil || s.TrenchDigger.NewsGate != "off" {
		t.Fatalf("v1: %+v %v", s, err)
	}
	s, err = Valid(readFixture(t, "trench-digger.v2/valid/exit-absent.json"), nil)
	if err != nil || s.Schema != "trench-digger.v2" || s.TrenchDiggerV2 == nil || s.TrenchDigger != nil || s.Farmhand != FarmhandTrenchDigger {
		t.Fatalf("v2: %+v %v", s, err)
	}
	if d := s.TrenchDiggerV2; d.Exit != nil || d.Exit.TakeProfit() || d.BuySize != "10" || d.Rulebook != "trench-digger-2.0.0" {
		t.Fatalf("exit-absent: %+v", d)
	}
	if st, as := s.Assets(); st != common.HexToAddress(s.TrenchDiggerV2.Stable) || len(as) != 1 ||
		as[0] != common.HexToAddress(s.TrenchDiggerV2.Assets[0]) {
		t.Fatalf("assets %v %v", st, as)
	}
	s, err = Valid(readFixture(t, "trench-digger.v2/valid/hold-explicit.json"), nil)
	if err != nil || s.TrenchDiggerV2.Exit == nil || s.TrenchDiggerV2.Exit.Mode != ExitHold || s.TrenchDiggerV2.Exit.TakeProfit() ||
		s.TrenchDiggerV2.Exit.UpPct != nil {
		t.Fatalf("hold: %+v %v", s.TrenchDiggerV2, err)
	}
	s, err = Valid(readFixture(t, "trench-digger.v2/valid/take-profit-stop.json"), nil)
	e := s.TrenchDiggerV2.Exit
	if err != nil || !e.TakeProfit() || *e.UpPct != 10 || *e.SellSharePct != 50 || *e.After != "stop" {
		t.Fatalf("takeProfit: %+v %v", e, err)
	}
	again, err := Valid(s.Canonical, nil)
	if err != nil || !bytes.Equal(again.Canonical, s.Canonical) || !reflect.DeepEqual(again.TrenchDiggerV2, s.TrenchDiggerV2) {
		t.Fatal("canonical form is not stable")
	}
}

// A take-profit exit needs a live sell grant for each asset; hold and an absent exit need none.
func TestTrenchDiggerExitSellGrant(t *testing.T) {
	var c struct {
		Permit permitFixture `json:"permit"`
	}
	if err := json.Unmarshal(readFixture(t, "trench-digger.v2/rules/take-profit-sell-not-granted.json"), &c); err != nil {
		t.Fatal(err)
	}
	buyOnly := c.Permit.permit(t)
	for name, want := range map[string][]Issue{
		"exit-absent.json":                   nil,
		"hold-explicit.json":                 nil,
		"take-profit-stop.json":              {{CodeSellNotGranted, "/assets/0"}},
		"take-profit-repeat-bounds-min.json": {{CodeSellNotGranted, "/assets/0"}},
	} {
		_, issues, err := Check(readFixture(t, "trench-digger.v2/valid/"+name), buyOnly)
		if err != nil || !reflect.DeepEqual(issues, want) {
			t.Errorf("%s: %v %v, want %v", name, issues, err, want)
		}
	}
	// The same settings as v1, which never sells, need no sell grant either.
	if _, issues, err := Check(readFixture(t, "trench-digger.v1/valid/hedera-btc-drop.json"), buyOnly); err != nil || len(issues) != 0 {
		t.Errorf("v1: %v %v", issues, err)
	}
}

// The exit's schema failures point at the member that caused them.
func TestTrenchDiggerExitSchemaPaths(t *testing.T) {
	for name, path := range map[string]string{
		"up-4.json": "/exit/upPct", "up-fraction.json": "/exit/upPct", "share-30.json": "/exit/sellSharePct",
		"after-unknown.json": "/exit/after", "hold-with-uppct.json": "/exit/upPct", "mode-unknown.json": "/exit/mode",
		"takeprofit-missing-after.json": "/exit", "exit-extra-member.json": "/exit",
	} {
		_, issues, err := Check(readFixture(t, "trench-digger.v2/invalid/"+name), nil)
		if err != nil || len(issues) != 1 || issues[0] != (Issue{CodeSchemaInvalid, path}) {
			t.Errorf("%s: %v %v, want %s", name, issues, err, path)
		}
	}
}

func TestRequiredOracleWithCheckOffHasItsOwnReason(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(schemasDir, "examples/farmhands/trench-digger.v1/rules/amount-above-cap.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Settings json.RawMessage `json:"settings"`
		Permit   permitFixture   `json:"permit"`
	}
	if err := json.Unmarshal(b, &fixture); err != nil {
		t.Fatal(err)
	}
	permit := fixture.Permit.permit(t)
	permit.StableDecimals = nil
	permit.RequireOracle = true
	var data Common
	if err := json.Unmarshal(fixture.Settings, &data); err != nil {
		t.Fatal(err)
	}
	permit.Tokens = []PermitToken{{Address: common.HexToAddress(data.Stable), Allowed: true, OracleCheckDisabled: true}}
	_, issues, err := Check(fixture.Settings, permit)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(issues, func(i Issue) bool { return i.Code == CodeVaultOracleRequired && i.Path == "/stable" }) {
		t.Fatalf("expected vault-specific hold, got %v", issues)
	}
}
