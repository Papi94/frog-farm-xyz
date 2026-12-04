package settings

import (
	"bytes"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"reflect"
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
	p := &Permit{ChainID: f.ChainID, Now: f.Now, StableDecimals: &d}
	for _, g := range f.Grants {
		p.Grants = append(p.Grants, PermitGrant{
			GrantID: bigDec(t, g.GrantID), In: g.In, Out: g.Out,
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
			if (s.TrenchDigger != nil) != (fh == "trench-digger.v1") || (s.Balancer != nil) != (fh == "balancer.v1") ||
				(s.Weathervane != nil) != (fh == "weathervane.v1") || (s.WeathervaneV2 != nil) != (fh == "weathervane.v2") {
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

// A document selects its schema by farmhand and schemaVersion: weathervane.v1 and weathervane.v2 both validate, each
// against its own schema, and an unknown version is schema-invalid at /schemaVersion.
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
	v3 := bytes.Replace(v2, []byte(`"schemaVersion": "2"`), []byte(`"schemaVersion": "3"`), 1)
	if bytes.Equal(v3, v2) {
		t.Fatal("fixture spelling changed")
	}
	if _, issues, err := Check(v3, nil); err != nil || len(issues) != 1 || issues[0] != (Issue{CodeSchemaInvalid, "/schemaVersion"}) {
		t.Fatalf("v3: %v %v", issues, err)
	}
	if got := tokensOf(s); len(got) != 2 || got[1] != common.HexToAddress(s.WeathervaneV2.Asset) {
		t.Fatalf("tokens %v", got)
	}
}
