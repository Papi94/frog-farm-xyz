package settings

import (
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/ethereum/go-ethereum/common"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Farmhand names with a settings schema.
const (
	FarmhandTrenchDigger = "trench-digger"
	FarmhandBalancer     = "balancer"
	FarmhandWeathervane  = "weathervane"
)

// Farmhands lists the Farmhands with settings, in a fixed order.
var Farmhands = []string{FarmhandTrenchDigger, FarmhandBalancer, FarmhandWeathervane}

// SchemaIDs lists every settings schema, <farmhand>.v<schemaVersion>, in a fixed order. A document selects its
// schema by its farmhand and schemaVersion members. weathervane.v1, the basket accumulator, stays readable so its
// settings history still verifies; weathervane.v2 is the trend rider the runner runs. trench-digger.v1 stays readable
// next to trench-digger.v2, which adds the optional exit.
var SchemaIDs = []string{"trench-digger.v1", "trench-digger.v2", "balancer.v1", "weathervane.v1", "weathervane.v2", "weathervane.v3"}

// schemaFS holds copies of schemas/farmhands/<schema id>.schema.json. go:embed cannot reach outside the module, so
// TestEmbeddedSchemasMatchSpec fails when a copy differs. Refresh them from backend/ with
//
//	cp ../schemas/farmhands/{trench-digger.v1,trench-digger.v2,balancer.v1,weathervane.v1,weathervane.v2,weathervane.v3}.schema.json internal/settings/schemas/
//
//go:embed schemas/*.schema.json
var schemaFS embed.FS

// Common holds the members every settings document has.
type Common struct {
	SchemaVersion string `json:"schemaVersion"`
	Farmhand      string `json:"farmhand"`
	Rulebook      string `json:"rulebook"`
	ChainID       uint64 `json:"chainId"`
	Stable        string `json:"stable"`
	// MaxSlippageBps is the owner's slippage limit below a fresh venue quote, 1 to 500 basis points, or nil when the
	// document omits it, which means DefaultMaxSlippageBps. Only trench-digger and balancer documents and
	// weathervane.v2 and v3 can carry it.
	MaxSlippageBps *int `json:"maxSlippageBps,omitempty"`
}

// Slippage limits for maxSlippageBps (design.md, "Price check optional").
const (
	// DefaultMaxSlippageBps applies when the settings omit maxSlippageBps: 0.5%.
	DefaultMaxSlippageBps = 50
	// MaxSlippageBpsLimit is the largest maxSlippageBps the schemas accept: 5%.
	MaxSlippageBpsLimit = 500
)

// Trigger is one Trench Digger dip trigger. Days is 0 for drop24hPct.
type Trigger struct {
	Kind string      `json:"kind"`
	Days int         `json:"days,omitempty"`
	Pct  json.Number `json:"pct"`
}

// TrenchDigger is trench-digger.v1. NewsGate is "" when absent, which means on.
type TrenchDigger struct {
	Common
	Assets              []string     `json:"assets"`
	Triggers            []Trigger    `json:"triggers"`
	BuySize             string       `json:"buySize"`
	DeeperDipMultiplier *json.Number `json:"deeperDipMultiplier,omitempty"`
	CooldownHours       int          `json:"cooldownHours"`
	MaxBuysPerDay       int          `json:"maxBuysPerDay"`
	PriceSource         string       `json:"priceSource"`
	MaxSourceGapPct     json.Number  `json:"maxSourceGapPct"`
	NewsGate            string       `json:"newsGate,omitempty"`
}

// Trench Digger exit modes.
const (
	ExitHold       = "hold"
	ExitTakeProfit = "takeProfit"
)

// TrenchDiggerExit is trench-digger.v2's exit. With mode hold the other members are nil; with mode takeProfit they
// are all set: UpPct 5 to 500, SellSharePct 25, 50 or 100, After stop or repeat.
type TrenchDiggerExit struct {
	Mode         string  `json:"mode"`
	UpPct        *int    `json:"upPct,omitempty"`
	SellSharePct *int    `json:"sellSharePct,omitempty"`
	After        *string `json:"after,omitempty"`
}

// TakeProfit reports whether the exit is a take-profit. A nil exit, which the document omitted, is hold.
func (e *TrenchDiggerExit) TakeProfit() bool {
	return e != nil && e.Mode == ExitTakeProfit
}

// TrenchDiggerV2 is trench-digger.v2: every trench-digger.v1 member, with the same meaning, plus the optional exit.
// Exit is nil when absent, which means hold.
type TrenchDiggerV2 struct {
	TrenchDigger
	Exit *TrenchDiggerExit `json:"exit,omitempty"`
}

// BalancerAsset is one Balancer basket entry.
type BalancerAsset struct {
	Asset     string `json:"asset"`
	TargetPct int    `json:"targetPct"`
}

// Balancer is balancer.v1.
type Balancer struct {
	Common
	StableTargetPct int             `json:"stableTargetPct"`
	Basket          []BalancerAsset `json:"basket"`
	BandPts         int             `json:"bandPts"`
	StepUsd         string          `json:"stepUsd"`
}

// WeathervaneAsset is one Weathervane basket entry.
type WeathervaneAsset struct {
	Asset        string `json:"asset"`
	TargetPct    int    `json:"targetPct"`
	TrimAbovePct int    `json:"trimAbovePct"`
}

// WeathervaneV2 is weathervane.v2, the trend rider. hysteresisPct is a JSON number; the optional members are nil
// when absent.
type WeathervaneV2 struct {
	Common
	Asset             string      `json:"asset"`
	MADays            int         `json:"maDays"`
	HysteresisPct     json.Number `json:"hysteresisPct"`
	RiskOnSharePct    int         `json:"riskOnSharePct"`
	RebalanceBandPct  int         `json:"rebalanceBandPct"`
	LossParkPct       int         `json:"lossParkPct"`
	OnPark            string      `json:"onPark"`
	ResumeNonce       uint64      `json:"resumeNonce"`
	FillCostAlertBps  *int        `json:"fillCostAlertBps,omitempty"`
	DecisionModel     string      `json:"decisionModel"`
	ModelThresholdPct *int        `json:"modelThresholdPct,omitempty"`
	NewsGate          string      `json:"newsGate"`
}

// WeathervaneV3 extends the trend rider with the owner's final-day exit choice.
type WeathervaneV3 struct {
	WeathervaneV2
	ExitBeforeExpiry bool `json:"exitBeforeExpiry,omitempty"`
}

// Weathervane is weathervane.v1.
type Weathervane struct {
	Common
	Basket        []WeathervaneAsset `json:"basket"`
	Comfort       string             `json:"comfort"`
	DecisionModel string             `json:"decisionModel"`
	NewsCaution   string             `json:"newsCaution"`
	Execution     string             `json:"execution"`
	Notes         string             `json:"notes,omitempty"`
}

// Settings is a decoded settings document. Exactly one of the typed members is set when the schema passed.
type Settings struct {
	Farmhand string
	// Schema is the schema id, such as weathervane.v2, once the document named a known Farmhand and schema version.
	Schema    string
	Rulebook  string
	ChainID   uint64
	Canonical []byte
	Hash      common.Hash

	TrenchDigger   *TrenchDigger
	TrenchDiggerV2 *TrenchDiggerV2
	Balancer       *Balancer
	Weathervane    *Weathervane
	WeathervaneV2  *WeathervaneV2
	WeathervaneV3  *WeathervaneV3
}

// Issue is one schema or rule failure, with a JSON Pointer to the field that caused it.
type Issue struct {
	Code string `json:"code"`
	Path string `json:"path"`
}

// Permit is the on-chain context the permit rules compare settings with: the chain, the time, the stable's
// decimals, and the Farmhand operator's grants. A nil StableDecimals skips the amount rules, for callers such as the
// indexer that do not read token decimals.
//
// Tokens, when non-nil, holds the vault's settings for the stable and every asset; the token rules then require
// each to be whitelisted, oracle-checked, at or below the default spread and feed age, and, for tokens whose feed was
// read, answered within its maximum age with a positive price. A token missing from a non-nil Tokens is not allowed.
type Permit struct {
	ChainID        uint64
	Now            uint64
	StableDecimals *uint8
	Grants         []PermitGrant
	Tokens         []PermitToken
	RequireOracle  bool
	// GuardedAdapters are the chain's guarded adapters whose oracleRequired() profile is false: they enforce a TWAP
	// price bound on-chain and accept swaps with a token's price check off (unbounded-price). A guarded adapter in
	// its production profile refuses such swaps, so it is not listed.
	GuardedAdapters []common.Address
}

// Default token limits for a default Farmhand (design.md, "Token whitelist and price bound").
const (
	// DefaultMaxSpreadBps is the recommended per-token spread.
	DefaultMaxSpreadBps = 100
	// DefaultMaxStaleness is the longest recommended feed age: a 24 h heartbeat plus one hour.
	DefaultMaxStaleness = 90000
)

// PermitToken is a vault's token setting (getToken or the latest TokenSet) and, when FeedRead is set, its feed's
// latest answer at the permit's time.
type PermitToken struct {
	Address             common.Address
	Allowed             bool
	OracleCheckDisabled bool
	Feed                common.Address
	MaxSpreadBps        uint16
	MaxStaleness        uint32
	FeedRead            bool
	FeedUpdatedAt       uint64
	FeedAnswer          *big.Int
}

// PermitGrant is one vault grant as the permit rules see it.
type PermitGrant struct {
	GrantID *big.Int
	// Adapter is the grant's adapter, or zero when the caller did not read it; unbounded-price then treats it as a
	// plain adapter.
	Adapter                common.Address
	In, Out                common.Address
	MaxAmountPerTrade      *big.Int
	TotalBudget            *big.Int
	Expiry                 uint64
	Revoked                bool
	Invalidated            bool
	MaxExecutionsPerWindow uint32
	WindowSeconds          uint32
}

// live returns the live grant in → out with the highest grant ID, or nil.
func (p *Permit) live(in, out common.Address) *PermitGrant { return p.Live(in, out, nil) }

// Live returns the live grant in → out with the highest grant ID among the permit's grants for which keep returns
// true (all of them when keep is nil), or nil. A grant is live when it is not revoked and expires after the permit's
// time.
func (p *Permit) Live(in, out common.Address, keep func(id *big.Int) bool) *PermitGrant {
	var best *PermitGrant
	for i := range p.Grants {
		g := &p.Grants[i]
		if g.Revoked || g.Invalidated || g.Expiry <= p.Now || g.In != in || g.Out != out || g.GrantID == nil {
			continue
		}
		if keep != nil && !keep(g.GrantID) {
			continue
		}
		if best == nil || g.GrantID.Cmp(best.GrantID) > 0 {
			best = g
		}
	}
	return best
}

var compiled = sync.OnceValues(func() (map[string]*jsonschema.Schema, error) {
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	out := map[string]*jsonschema.Schema{}
	for _, id := range SchemaIDs {
		file := "schemas/" + id + ".schema.json"
		b, err := schemaFS.ReadFile(file)
		if err != nil {
			return nil, err
		}
		doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			return nil, fmt.Errorf("settings schema %s: %w", file, err)
		}
		url := "embedded:///" + file
		if err := c.AddResource(url, doc); err != nil {
			return nil, err
		}
		s, err := c.Compile(url)
		if err != nil {
			return nil, fmt.Errorf("settings schema %s: %w", file, err)
		}
		out[id] = s
	}
	return out, nil
})

// Check canonicalizes doc, validates it against its Farmhand's schema and the cross-field rules, and returns the
// decoded settings with every rule issue in rule order. permit may be nil, which runs only the context-free rules.
//
// The error is non-nil only when doc cannot be read as settings at all: bad-json, duplicate-key, or too-large. A
// schema failure is the single issue schema-invalid, and the rules do not run.
func Check(doc []byte, permit *Permit) (Settings, []Issue, error) {
	canonical, err := Canonical(doc)
	if err != nil {
		return Settings{}, nil, err
	}
	s := Settings{Canonical: canonical, Hash: Hash(canonical)}
	var head Common
	_ = json.Unmarshal(canonical, &head) // a wrong shape leaves zero values; the schema check below reports it
	s.Farmhand, s.Rulebook, s.ChainID = head.Farmhand, head.Rulebook, head.ChainID
	schemas, err := compiled()
	if err != nil {
		return s, nil, err
	}
	if !knownFarmhand(head.Farmhand) {
		s.Farmhand = ""
		return s, []Issue{{Code: CodeSchemaInvalid, Path: "/farmhand"}}, nil
	}
	id := head.Farmhand + ".v" + head.SchemaVersion
	sch, ok := schemas[id]
	if !ok {
		return s, []Issue{{Code: CodeSchemaInvalid, Path: "/schemaVersion"}}, nil
	}
	s.Schema = id
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(canonical))
	if err != nil {
		return s, nil, fail(CodeBadJSON, "")
	}
	if err := sch.Validate(inst); err != nil {
		return s, []Issue{{Code: CodeSchemaInvalid, Path: schemaPath(err)}}, nil
	}
	r := &rules{permit: permit}
	switch id {
	case "trench-digger.v1":
		var d TrenchDigger
		if err := decodeStrict(canonical, &d); err != nil {
			return s, nil, err
		}
		s.TrenchDigger = &d
		r.trenchDigger(&d, false)
	case "trench-digger.v2":
		var d TrenchDiggerV2
		if err := decodeStrict(canonical, &d); err != nil {
			return s, nil, err
		}
		s.TrenchDiggerV2 = &d
		r.trenchDigger(&d.TrenchDigger, d.Exit.TakeProfit())
	case "balancer.v1":
		var d Balancer
		if err := decodeStrict(canonical, &d); err != nil {
			return s, nil, err
		}
		s.Balancer = &d
		r.balancer(&d)
	case "weathervane.v1":
		var d Weathervane
		if err := decodeStrict(canonical, &d); err != nil {
			return s, nil, err
		}
		s.Weathervane = &d
		r.weathervane(&d)
	case "weathervane.v2":
		var d WeathervaneV2
		if err := decodeStrict(canonical, &d); err != nil {
			return s, nil, err
		}
		s.WeathervaneV2 = &d
		r.weathervaneV2(&d)
	case "weathervane.v3":
		var d WeathervaneV3
		if err := decodeStrict(canonical, &d); err != nil {
			return s, nil, err
		}
		s.WeathervaneV3 = &d
		r.weathervaneV2(&d.WeathervaneV2)
	}
	return s, r.sorted(), nil
}

func knownFarmhand(fh string) bool {
	for _, f := range Farmhands {
		if f == fh {
			return true
		}
	}
	return false
}

// Valid is Check that also fails on any issue, with the first issue's code.
func Valid(doc []byte, permit *Permit) (Settings, error) {
	s, issues, err := Check(doc, permit)
	if err != nil {
		return s, err
	}
	if len(issues) > 0 {
		return s, fail(issues[0].Code, issues[0].Path)
	}
	return s, nil
}

func decodeStrict(b []byte, v any) error {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	dec.UseNumber()
	if err := dec.Decode(v); err != nil {
		// The schema already passed, so this is a mismatch between the schema and the Go types.
		return fail(CodeSchemaInvalid, "typed decode: "+err.Error())
	}
	return nil
}

// schemaPath returns the instance location of the first leaf schema error, as a JSON Pointer.
func schemaPath(err error) string {
	var ve *jsonschema.ValidationError
	if !errors.As(err, &ve) {
		return ""
	}
	for len(ve.Causes) > 0 {
		ve = ve.Causes[0]
	}
	var b strings.Builder
	for _, tok := range ve.InstanceLocation {
		b.WriteByte('/')
		b.WriteString(strings.NewReplacer("~", "~0", "/", "~1").Replace(tok))
	}
	return b.String()
}

// rules collects issues tagged with their rule order, then sorts them stably so issues of one rule stay in document
// order.
type rules struct {
	permit *Permit
	issues []rankedIssue
}

type rankedIssue struct {
	rank int
	Issue
}

// Rule ranks, matching the order table in schemas/farmhands/README.md.
var ruleRank = map[string]int{
	CodeAssetIsStable: 1, CodeDuplicateAsset: 2, CodeTriggerDuplicate: 3, CodeBasketSum: 4, CodeBasketTargetTotal: 5,
	CodeTrimNotAboveTarget: 6, CodeBandOutsideRange: 7, CodeExecutionUnavailable: 8, CodeChainMismatch: 9,
	vault.CodeGrantInvalidated: 10, CodeBuyNotGranted: 10, CodeSellNotGranted: 11, CodeAmountPrecision: 12, CodeAmountAboveCap: 13,
	CodeMaxBuysAboveRate: 14, CodeTokenNotAllowed: 15, CodeOracleCheckDisabled: 16, CodeVaultOracleRequired: 16, CodeSpreadAboveDefault: 17,
	CodeStalenessAboveDefault: 18, CodeFeedStale: 19, CodeFeedAnswerInvalid: 20, CodeUnboundedPrice: 21,
}

// tokens runs the token rules for the stable and then each asset.
func (r *rules) tokens(stable string, assets []string, path func(int) string) {
	if r.permit == nil || r.permit.Tokens == nil {
		return
	}
	check := func(addr, at string) {
		var t *PermitToken
		for i := range r.permit.Tokens {
			if r.permit.Tokens[i].Address == common.HexToAddress(addr) {
				t = &r.permit.Tokens[i]
				break
			}
		}
		switch {
		case t == nil || !t.Allowed:
			r.add(CodeTokenNotAllowed, at)
			return
		case t.OracleCheckDisabled:
			if r.permit.RequireOracle {
				r.add(CodeVaultOracleRequired, at)
				return
			}
			// The owner turned the vault's price check off for the token. That is a supported choice: the runner then
			// bounds every trade by a fresh venue quote less the owner's slippage limit. The spread, staleness, and
			// feed settings only configure the on-chain check, so they are not checked.
			return
		case t.Feed == (common.Address{}):
			// The vault refuses an allowed, checked token without a feed, so this only comes from a malformed permit.
			r.add(CodeOracleCheckDisabled, at)
			return
		}
		if t.MaxSpreadBps > DefaultMaxSpreadBps {
			r.add(CodeSpreadAboveDefault, at)
		}
		if t.MaxStaleness == 0 || t.MaxStaleness > DefaultMaxStaleness {
			r.add(CodeStalenessAboveDefault, at)
		}
		if t.FeedRead {
			if t.FeedUpdatedAt > r.permit.Now || r.permit.Now-t.FeedUpdatedAt > uint64(t.MaxStaleness) {
				r.add(CodeFeedStale, at)
			}
			if t.FeedAnswer == nil || t.FeedAnswer.Sign() <= 0 {
				r.add(CodeFeedAnswerInvalid, at)
			}
		}
	}
	check(stable, "/stable")
	for i, a := range assets {
		check(a, path(i))
	}
}

// unbounded runs unbounded-price, on mainnets only: for each asset in order, the live buy grant and, when the document
// sells, the live sell grant must have an on-chain price bound. A grant whose stable or asset has the vault's price
// check off has one only through a guarded adapter (minout.PriceBound); through a plain adapter the vault requires
// just a non-zero minimum, so an operator could fill at any price. Reported once per asset. On testnets the web app
// warns instead.
func (r *rules) unbounded(c Common, assets []string, needSell bool, path func(int) string) {
	p := r.permit
	if p == nil || p.Tokens == nil || !minout.Mainnet(p.ChainID) {
		return
	}
	off := func(addr common.Address) bool {
		for _, t := range p.Tokens {
			if t.Address == addr {
				return t.Allowed && t.OracleCheckDisabled
			}
		}
		return false
	}
	guarded := func(a common.Address) bool { return a != (common.Address{}) && slices.Contains(p.GuardedAdapters, a) }
	stable := common.HexToAddress(c.Stable)
	for i, a := range assets {
		asset := common.HexToAddress(a)
		if !off(stable) && !off(asset) {
			continue
		}
		gs := []*PermitGrant{p.live(stable, asset)}
		if needSell {
			gs = append(gs, p.live(asset, stable))
		}
		for _, g := range gs {
			if g != nil && minout.PriceBound(false, guarded(g.Adapter)) == minout.BoundNone {
				r.add(CodeUnboundedPrice, path(i))
				break
			}
		}
	}
}

func (r *rules) add(code, path string) {
	r.issues = append(r.issues, rankedIssue{ruleRank[code], Issue{code, path}})
}

func (r *rules) sorted() []Issue {
	if len(r.issues) == 0 {
		return nil
	}
	sort.SliceStable(r.issues, func(i, j int) bool { return r.issues[i].rank < r.issues[j].rank })
	out := make([]Issue, len(r.issues))
	for i, x := range r.issues {
		out[i] = x.Issue
	}
	return out
}

// assets runs the rules shared by every asset list: not the stable, no repeats.
func (r *rules) assets(stable string, assets []string, path func(int) string) {
	seen := map[string]bool{}
	for i, a := range assets {
		if a == stable {
			r.add(CodeAssetIsStable, path(i))
		}
		if seen[a] {
			r.add(CodeDuplicateAsset, path(i))
		}
		seen[a] = true
	}
}

// grants runs chain-mismatch and the grant presence rules, and returns each asset's live buy grant (nil if none).
func (r *rules) grants(c Common, assets []string, needSell bool, path func(int) string) []*PermitGrant {
	p := r.permit
	if c.ChainID != p.ChainID {
		r.add(CodeChainMismatch, "/chainId")
	}
	stable := common.HexToAddress(c.Stable)
	buys := make([]*PermitGrant, len(assets))
	for i, a := range assets {
		asset := common.HexToAddress(a)
		buys[i] = p.live(stable, asset)
		if buys[i] == nil {
			r.add(p.missingGrantCode(stable, asset, CodeBuyNotGranted), path(i))
		}
		if needSell && p.live(asset, stable) == nil {
			r.add(p.missingGrantCode(asset, stable, CodeSellNotGranted), path(i))
		}
	}
	return buys
}

func (p *Permit) missingGrantCode(in, out common.Address, fallback string) string {
	for _, g := range p.Grants {
		if g.Invalidated && g.In == in && g.Out == out {
			return vault.CodeGrantInvalidated
		}
	}
	return fallback
}

func assetPath(i int) string  { return "/assets/" + strconv.Itoa(i) }
func basketPath(i int) string { return "/basket/" + strconv.Itoa(i) + "/asset" }

// trenchDigger runs the Trench Digger rules, the same for v1 and v2. needSell is set for a v2 take-profit exit, which
// sells each asset back to the stable, so each asset also needs a live sell grant; hold never sells and needs none.
func (r *rules) trenchDigger(d *TrenchDigger, needSell bool) {
	r.assets(d.Stable, d.Assets, assetPath)
	type key struct {
		kind string
		days int
	}
	seen := map[key]bool{}
	for i, t := range d.Triggers {
		k := key{t.Kind, t.Days}
		if seen[k] {
			r.add(CodeTriggerDuplicate, "/triggers/"+strconv.Itoa(i))
		}
		seen[k] = true
	}
	if r.permit == nil {
		return
	}
	buys := r.grants(d.Common, d.Assets, needSell, assetPath)
	r.tokens(d.Stable, d.Assets, assetPath)
	r.unbounded(d.Common, d.Assets, needSell, assetPath)
	if r.permit.StableDecimals != nil {
		raw, ok := rawAmount(d.BuySize, *r.permit.StableDecimals)
		if !ok {
			r.add(CodeAmountPrecision, "/buySize")
		} else {
			var deepest *big.Int
			if d.DeeperDipMultiplier != nil {
				m, ok := new(big.Rat).SetString(d.DeeperDipMultiplier.String())
				if ok {
					q := new(big.Rat).Mul(new(big.Rat).SetInt(raw), new(big.Rat).Mul(m, m))
					deepest = new(big.Int).Quo(q.Num(), q.Denom())
				}
			}
			for _, g := range buys {
				if g == nil {
					continue
				}
				if raw.Cmp(g.MaxAmountPerTrade) > 0 {
					r.add(CodeAmountAboveCap, "/buySize")
				}
				if deepest != nil && deepest.Cmp(g.MaxAmountPerTrade) > 0 {
					r.add(CodeAmountAboveCap, "/deeperDipMultiplier")
				}
			}
		}
	}
	for _, g := range buys {
		if g == nil || g.WindowSeconds == 0 {
			continue
		}
		windows := (86400 + uint64(g.WindowSeconds) - 1) / uint64(g.WindowSeconds)
		if uint64(d.MaxBuysPerDay) > uint64(g.MaxExecutionsPerWindow)*windows {
			r.add(CodeMaxBuysAboveRate, "/maxBuysPerDay")
		}
	}
}

func (r *rules) balancer(d *Balancer) {
	assets := make([]string, len(d.Basket))
	sum := d.StableTargetPct
	for i, b := range d.Basket {
		assets[i] = b.Asset
		sum += b.TargetPct
	}
	r.assets(d.Stable, assets, basketPath)
	if sum != 100 {
		r.add(CodeBasketSum, "/basket")
	}
	for i, b := range d.Basket {
		if b.TargetPct-d.BandPts < 1 || b.TargetPct+d.BandPts > 99 {
			r.add(CodeBandOutsideRange, "/basket/"+strconv.Itoa(i)+"/targetPct")
		}
	}
	if r.permit == nil {
		return
	}
	buys := r.grants(d.Common, assets, true, basketPath)
	r.tokens(d.Stable, assets, basketPath)
	r.unbounded(d.Common, assets, true, basketPath)
	if r.permit.StableDecimals != nil {
		raw, ok := rawAmount(d.StepUsd, *r.permit.StableDecimals)
		if !ok {
			r.add(CodeAmountPrecision, "/stepUsd")
			return
		}
		for _, g := range buys {
			if g != nil && raw.Cmp(g.MaxAmountPerTrade) > 0 {
				r.add(CodeAmountAboveCap, "/stepUsd")
			}
		}
	}
}

func (r *rules) weathervane(d *Weathervane) {
	assets := make([]string, len(d.Basket))
	total := 0
	for i, b := range d.Basket {
		assets[i] = b.Asset
		total += b.TargetPct
	}
	r.assets(d.Stable, assets, basketPath)
	if total > 90 {
		r.add(CodeBasketTargetTotal, "/basket")
	}
	for i, b := range d.Basket {
		if b.TrimAbovePct <= b.TargetPct {
			r.add(CodeTrimNotAboveTarget, "/basket/"+strconv.Itoa(i)+"/trimAbovePct")
		}
	}
	if d.Execution == "orders" {
		r.add(CodeExecutionUnavailable, "/execution")
	}
	if r.permit == nil {
		return
	}
	r.grants(d.Common, assets, true, basketPath)
	r.tokens(d.Stable, assets, basketPath)
	r.unbounded(d.Common, assets, true, basketPath)
}

// weathervaneV2 runs the v2 and v3 trend rules: the asset is not the stable and, with a permit, the chain matches,
// the asset has a live buy and sell grant, and the tokens pass the token rules. It has no amount rules: the permit's
// per-trade cap and budget size every trade.
func (r *rules) weathervaneV2(d *WeathervaneV2) {
	at := func(int) string { return "/asset" }
	assets := []string{d.Asset}
	r.assets(d.Stable, assets, at)
	if r.permit == nil {
		return
	}
	r.grants(d.Common, assets, true, at)
	r.tokens(d.Stable, assets, at)
	r.unbounded(d.Common, assets, true, at)
}

// rawAmount converts a schema-valid decimal amount to raw units. It fails when the amount has more fractional digits
// than decimals.
func rawAmount(s string, decimals uint8) (*big.Int, bool) {
	whole, frac, _ := strings.Cut(s, ".")
	if len(frac) > int(decimals) {
		return nil, false
	}
	v, ok := new(big.Int).SetString(whole+frac+strings.Repeat("0", int(decimals)-len(frac)), 10)
	return v, ok
}
