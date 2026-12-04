package trenchdigger

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strconv"
	"strings"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// SettingsSchema is the settings schema id: schemas/farmhands/trench-digger.v1.schema.json.
const SettingsSchema = "trench-digger.v1"

// Trigger kinds.
const (
	TriggerDrop24h   = "drop24hPct"
	TriggerBelowHigh = "belowHighPct"
	TriggerBelowAvg  = "belowAvgPct"
)

// Price sources.
const (
	SourceCoinbase  = "coinbase"
	SourceChainlink = "chainlink"
)

// Trigger is one dip trigger. Percentages are held in basis points, rounded in the safe direction: a trigger's
// threshold rounds up, so it never fires on a smaller dip than the owner wrote.
type Trigger struct {
	Kind string `json:"kind"`
	// Days is the look-back for belowHighPct and belowAvgPct; zero for drop24hPct.
	Days int `json:"days,omitempty"`
	// Bps is the threshold: 400 is 4%.
	Bps int64 `json:"bps"`
}

// Settings are Trench Digger's decoded settings.
type Settings struct {
	ChainID  uint64    `json:"chainId"`
	Stable   string    `json:"stable"`
	Assets   []string  `json:"assets"`
	Triggers []Trigger `json:"triggers"`
	// BuySize is the stable amount per buy as written, such as "20"; the strategy converts it with the stable's
	// decimals.
	BuySize string `json:"buySize"`
	// MultiplierBps is deeperDipMultiplier in basis points, rounded down (15000 is 1.5), or zero when not set.
	MultiplierBps   int64  `json:"multiplierBps,omitempty"`
	CooldownHours   int    `json:"cooldownHours"`
	MaxBuysPerDay   int    `json:"maxBuysPerDay"`
	PriceSource     string `json:"priceSource"`
	MaxSourceGapBps int64  `json:"maxSourceGapBps"`
	// NewsGate is true unless the document sets newsGate to off.
	NewsGate bool `json:"newsGate"`
}

type wire struct {
	SchemaVersion       *string           `json:"schemaVersion"`
	Farmhand            *string           `json:"farmhand"`
	Rulebook            *string           `json:"rulebook"`
	ChainID             json.RawMessage   `json:"chainId"`
	Stable              *string           `json:"stable"`
	Assets              []string          `json:"assets"`
	Triggers            []json.RawMessage `json:"triggers"`
	BuySize             *string           `json:"buySize"`
	DeeperDipMultiplier json.RawMessage   `json:"deeperDipMultiplier"`
	CooldownHours       json.RawMessage   `json:"cooldownHours"`
	MaxBuysPerDay       json.RawMessage   `json:"maxBuysPerDay"`
	PriceSource         *string           `json:"priceSource"`
	MaxSourceGapPct     json.RawMessage   `json:"maxSourceGapPct"`
	NewsGate            *string           `json:"newsGate"`
}

var (
	addressPattern = regexp.MustCompile(`^0x[0-9a-f]{40}$`)
	amountPattern  = regexp.MustCompile(`^(0|[1-9][0-9]{0,11})(\.[0-9]{0,17}[1-9])?$`)
)

// DecodeSettings strictly decodes and validates a trench-digger.v1 document. It mirrors the JSON schema's types and
// bounds, and adds two rules the schema states in prose: each asset appears once, and no asset is the stable.
func DecodeSettings(raw []byte) (Settings, error) {
	var w wire
	if err := sdk.DecodeStrict(raw, &w); err != nil {
		return Settings{}, err
	}
	switch {
	case w.SchemaVersion == nil || *w.SchemaVersion != "1":
		return Settings{}, errors.New(`schemaVersion must be "1"`)
	case w.Farmhand == nil || *w.Farmhand != Name:
		return Settings{}, errors.New(`farmhand must be "trench-digger"`)
	case w.Rulebook == nil || *w.Rulebook != Rulebook:
		return Settings{}, fmt.Errorf("rulebook must be %q", Rulebook)
	case w.ChainID == nil || w.Stable == nil || w.Assets == nil || w.Triggers == nil || w.BuySize == nil ||
		w.CooldownHours == nil || w.MaxBuysPerDay == nil || w.PriceSource == nil || w.MaxSourceGapPct == nil:
		return Settings{}, errors.New("missing required setting")
	}
	nums := map[string]*json.Number{}
	for name, raw := range map[string]json.RawMessage{
		"chainId": w.ChainID, "deeperDipMultiplier": w.DeeperDipMultiplier, "cooldownHours": w.CooldownHours,
		"maxBuysPerDay": w.MaxBuysPerDay, "maxSourceGapPct": w.MaxSourceGapPct,
	} {
		n, err := number(raw)
		if err != nil {
			return Settings{}, fmt.Errorf("%s: %w", name, err)
		}
		nums[name] = n
	}
	var s Settings
	chain, err := integer(*nums["chainId"], 1, 4294967295)
	if err != nil {
		return Settings{}, fmt.Errorf("chainId: %w", err)
	}
	s.ChainID = uint64(chain)
	if !addressPattern.MatchString(*w.Stable) {
		return Settings{}, errors.New("stable must be a lowercase 0x address")
	}
	s.Stable = *w.Stable
	if len(w.Assets) < 1 || len(w.Assets) > 12 {
		return Settings{}, errors.New("assets must list 1 to 12 tokens")
	}
	seen := map[string]bool{}
	for _, a := range w.Assets {
		if !addressPattern.MatchString(a) {
			return Settings{}, errors.New("each asset must be a lowercase 0x address")
		}
		if a == s.Stable {
			return Settings{}, errors.New("an asset is the stable")
		}
		if seen[a] {
			return Settings{}, errors.New("an asset is listed twice")
		}
		seen[a] = true
		s.Assets = append(s.Assets, a)
	}
	if len(w.Triggers) < 1 || len(w.Triggers) > 6 {
		return Settings{}, errors.New("triggers must list 1 to 6 triggers")
	}
	for i, tr := range w.Triggers {
		t, err := decodeTrigger(tr)
		if err != nil {
			return Settings{}, fmt.Errorf("triggers[%d]: %w", i, err)
		}
		s.Triggers = append(s.Triggers, t)
	}
	if len(*w.BuySize) > 31 || !amountPattern.MatchString(*w.BuySize) || *w.BuySize == "0" {
		return Settings{}, errors.New("buySize must be a positive decimal string with one spelling")
	}
	s.BuySize = *w.BuySize
	if mult := nums["deeperDipMultiplier"]; mult != nil {
		m, err := ratio(*mult, 10_000, false)
		if err != nil {
			return Settings{}, fmt.Errorf("deeperDipMultiplier: %w", err)
		}
		if above, ok := cmp(*mult, "1"); !ok || above <= 0 || !atMost(*mult, "3") {
			return Settings{}, errors.New("deeperDipMultiplier must be above 1 and at most 3")
		}
		s.MultiplierBps = m
	}
	cd, err := integer(*nums["cooldownHours"], 1, 168)
	if err != nil {
		return Settings{}, fmt.Errorf("cooldownHours: %w", err)
	}
	mx, err := integer(*nums["maxBuysPerDay"], 1, 24)
	if err != nil {
		return Settings{}, fmt.Errorf("maxBuysPerDay: %w", err)
	}
	s.CooldownHours, s.MaxBuysPerDay = int(cd), int(mx)
	switch *w.PriceSource {
	case SourceCoinbase, SourceChainlink:
		s.PriceSource = *w.PriceSource
	default:
		return Settings{}, errors.New("priceSource must be coinbase or chainlink")
	}
	gap := *nums["maxSourceGapPct"]
	if !atLeast(gap, "0.1") || !atMost(gap, "10") {
		return Settings{}, errors.New("maxSourceGapPct must be within 0.1 and 10")
	}
	// A gap limit rounds down, and the Farmhand holds on a gap at or above it, so it never tolerates more than written.
	if s.MaxSourceGapBps, err = ratio(gap, 100, false); err != nil {
		return Settings{}, fmt.Errorf("maxSourceGapPct: %w", err)
	}
	s.NewsGate = true
	if w.NewsGate != nil {
		switch *w.NewsGate {
		case "on":
		case "off":
			s.NewsGate = false
		default:
			return Settings{}, errors.New("newsGate must be on or off")
		}
	}
	return s, nil
}

func decodeTrigger(raw json.RawMessage) (Trigger, error) {
	var w struct {
		Kind *string         `json:"kind"`
		Days json.RawMessage `json:"days"`
		Pct  json.RawMessage `json:"pct"`
	}
	if err := sdk.DecodeStrict(raw, &w); err != nil {
		return Trigger{}, err
	}
	pct, err := number(w.Pct)
	if err != nil {
		return Trigger{}, fmt.Errorf("pct: %w", err)
	}
	if w.Kind == nil || pct == nil {
		return Trigger{}, errors.New("a trigger needs kind and pct")
	}
	days, err := number(w.Days)
	if err != nil {
		return Trigger{}, fmt.Errorf("days: %w", err)
	}
	t := Trigger{Kind: *w.Kind}
	var minPct, maxPct string
	switch t.Kind {
	case TriggerDrop24h:
		if days != nil {
			return Trigger{}, errors.New("drop24hPct takes no days")
		}
		minPct, maxPct = "0.5", "50"
	case TriggerBelowHigh, TriggerBelowAvg:
		if days == nil {
			return Trigger{}, fmt.Errorf("%s needs days", t.Kind)
		}
		d, err := integer(*days, 1, 90)
		if err != nil {
			return Trigger{}, fmt.Errorf("days: %w", err)
		}
		t.Days = int(d)
		minPct, maxPct = "1", "80"
	default:
		return Trigger{}, fmt.Errorf("unknown trigger kind %q", t.Kind)
	}
	if !atLeast(*pct, minPct) || !atMost(*pct, maxPct) {
		return Trigger{}, fmt.Errorf("pct must be within %s and %s", minPct, maxPct)
	}
	bps, err := ratio(*pct, 100, true)
	if err != nil {
		return Trigger{}, err
	}
	t.Bps = bps
	return t, nil
}

// number reads a JSON number. A missing member is nil; null, strings, and every other type are errors, because
// encoding/json would otherwise accept a quoted number as a json.Number.
func number(raw json.RawMessage) (*json.Number, error) {
	if raw == nil {
		return nil, nil
	}
	if len(raw) == 0 || !(raw[0] == '-' || (raw[0] >= '0' && raw[0] <= '9')) {
		return nil, errors.New("must be a number")
	}
	n := json.Number(raw)
	if _, ok := rat(n); !ok {
		return nil, errors.New("must be a number")
	}
	return &n, nil
}

// rat converts a JSON number, refusing an exponent beyond 30 in magnitude before converting, because big.Rat would
// expand an exponent such as 1e99999999 into a huge integer.
func rat(n json.Number) (*big.Rat, bool) {
	s := n.String()
	if len(s) > 32 {
		return nil, false
	}
	if i := strings.IndexAny(s, "eE"); i >= 0 {
		e, err := strconv.Atoi(strings.TrimLeft(s[i+1:], "+"))
		if err != nil || e > 30 || e < -30 {
			return nil, false
		}
	}
	return new(big.Rat).SetString(s)
}

// integer accepts a JSON number with an integral value within [lo, hi], as JSON Schema's "integer" does (6.0 counts).
func integer(n json.Number, lo, hi int64) (int64, error) {
	r, ok := rat(n)
	if !ok || !r.IsInt() || !r.Num().IsInt64() {
		return 0, errors.New("must be an integer")
	}
	v := r.Num().Int64()
	if v < lo || v > hi {
		return 0, fmt.Errorf("must be within %d and %d", lo, hi)
	}
	return v, nil
}

// ratio returns n * scale, rounded up or down to an integer.
func ratio(n json.Number, scale int64, up bool) (int64, error) {
	r, ok := rat(n)
	if !ok || r.Sign() < 0 {
		return 0, errors.New("must be a non-negative number")
	}
	r.Mul(r, new(big.Rat).SetInt64(scale))
	q, m := new(big.Int).QuoRem(r.Num(), r.Denom(), new(big.Int))
	if up && m.Sign() > 0 {
		q.Add(q, big.NewInt(1))
	}
	if !q.IsInt64() {
		return 0, errors.New("out of range")
	}
	return q.Int64(), nil
}

func cmp(n json.Number, lit string) (int, bool) {
	a, ok := rat(n)
	if !ok {
		return 0, false
	}
	b, _ := new(big.Rat).SetString(lit)
	return a.Cmp(b), true
}

func atLeast(n json.Number, lit string) bool { c, ok := cmp(n, lit); return ok && c >= 0 }
func atMost(n json.Number, lit string) bool  { c, ok := cmp(n, lit); return ok && c <= 0 }
