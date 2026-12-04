package weathervane

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// The trend rider reads v2 settings and v3 settings with the optional final-day exit.
const (
	SettingsSchemaV2 = "weathervane.v2"
	SettingsSchema   = "weathervane.v3"
)

// Park behaviours.
const (
	OnParkHold       = "hold"
	OnParkExitToCash = "exit-to-cash"
)

// News Gate modes. The decision model modes are in model.go.
const (
	GateOn  = "on"
	GateOff = "off"
)

// Settings are Weathervane's decoded settings. Percentages are held in basis points.
type Settings struct {
	schema  string
	ChainID uint64 `json:"chainId"`
	Stable  string `json:"stable"`
	Asset   string `json:"asset"`
	// MADays is the moving average length in completed daily closes.
	MADays int `json:"maDays"`
	// HysteresisBps is the flip buffer: 300 is 3%.
	HysteresisBps    int64  `json:"hysteresisBps"`
	RiskOnShareBps   int64  `json:"riskOnShareBps"`
	RebalanceBandBps int64  `json:"rebalanceBandBps"`
	LossParkBps      int64  `json:"lossParkBps"`
	OnPark           string `json:"onPark"`
	ResumeNonce      int64  `json:"resumeNonce"`
	// FillCostAlertBps is the owner's alert line, or zero for the chain default (see FillCostAlertDefault).
	FillCostAlertBps int64 `json:"fillCostAlertBps,omitempty"`
	// DecisionModel is off, shadow, or on; ModelThresholdBps is the buy probability a buy needs when it is on.
	DecisionModel     string `json:"decisionModel"`
	ModelThresholdBps int64  `json:"modelThresholdBps"`
	NewsGate          string `json:"newsGate"`
	ExitBeforeExpiry  bool   `json:"exitBeforeExpiry,omitempty"`
	// MaxSlippageBps is the signed quote slippage limit, defaulting to 50 when omitted.
	MaxSlippageBps   int64 `json:"maxSlippageBps"`
	explicitSlippage bool
}

// Defaults returns the default settings for a chain, stable, and asset: MA 50, 3% buffer, 60% share, 10 point band,
// 12% park line, hold on park, decision model off with a 55% threshold, News Gate on.
func Defaults(chainID uint64, stable, asset string) Settings {
	return Settings{
		schema: SettingsSchemaV2, ChainID: chainID, Stable: stable, Asset: asset, MADays: 50, HysteresisBps: 300, RiskOnShareBps: 6000,
		RebalanceBandBps: 1000, LossParkBps: 1200, OnPark: OnParkHold, DecisionModel: ModelOff,
		ModelThresholdBps: DefaultModelThresholdPct * 100, NewsGate: GateOn, MaxSlippageBps: 50,
	}
}

type wire struct {
	SchemaVersion    *string         `json:"schemaVersion"`
	Farmhand         *string         `json:"farmhand"`
	Rulebook         *string         `json:"rulebook"`
	ChainID          json.RawMessage `json:"chainId"`
	Stable           *string         `json:"stable"`
	Asset            *string         `json:"asset"`
	MADays           json.RawMessage `json:"maDays"`
	HysteresisPct    json.RawMessage `json:"hysteresisPct"`
	RiskOnSharePct   json.RawMessage `json:"riskOnSharePct"`
	RebalanceBandPct json.RawMessage `json:"rebalanceBandPct"`
	LossParkPct      json.RawMessage `json:"lossParkPct"`
	OnPark           *string         `json:"onPark"`
	ResumeNonce      json.RawMessage `json:"resumeNonce"`
	FillCostAlertBps json.RawMessage `json:"fillCostAlertBps"`
	DecisionModel    *string         `json:"decisionModel"`
	ModelThreshold   json.RawMessage `json:"modelThresholdPct"`
	NewsGate         *string         `json:"newsGate"`
	ExitBeforeExpiry json.RawMessage `json:"exitBeforeExpiry"`
	MaxSlippageBps   json.RawMessage `json:"maxSlippageBps"`
}

var addressPattern = regexp.MustCompile(`^0x[0-9a-f]{40}$`)

// DecodeSettings strictly decodes v2 or v3. Both require the asset and the stable to differ.
func DecodeSettings(raw []byte) (Settings, error) {
	var w wire
	if err := sdk.DecodeStrict(raw, &w); err != nil {
		return Settings{}, err
	}
	switch {
	case w.SchemaVersion == nil || (*w.SchemaVersion != "2" && *w.SchemaVersion != "3"):
		return Settings{}, errors.New(`schemaVersion must be "2" or "3"`)
	case *w.SchemaVersion == "2" && w.ExitBeforeExpiry != nil:
		return Settings{}, errors.New("exitBeforeExpiry requires weathervane.v3")
	case *w.SchemaVersion == "2" && w.MaxSlippageBps != nil:
		return Settings{}, errors.New("maxSlippageBps requires weathervane.v3")
	case w.Farmhand == nil || *w.Farmhand != Name:
		return Settings{}, errors.New(`farmhand must be "weathervane"`)
	case w.Rulebook == nil || *w.Rulebook != Rulebook:
		return Settings{}, fmt.Errorf("rulebook must be %q", Rulebook)
	case w.ChainID == nil || w.Stable == nil || w.Asset == nil || w.MADays == nil || w.HysteresisPct == nil ||
		w.RiskOnSharePct == nil || w.RebalanceBandPct == nil || w.LossParkPct == nil || w.OnPark == nil ||
		w.ResumeNonce == nil || w.DecisionModel == nil || w.NewsGate == nil:
		return Settings{}, errors.New("missing required setting")
	}
	s := Settings{schema: SettingsSchemaV2, ModelThresholdBps: DefaultModelThresholdPct * 100, MaxSlippageBps: 50}
	if *w.SchemaVersion == "3" {
		s.schema = SettingsSchema
		switch string(w.ExitBeforeExpiry) {
		case "true":
			s.ExitBeforeExpiry = true
		case "":
		default:
			return Settings{}, errors.New("exitBeforeExpiry must be true when present")
		}
	}
	ints := []struct {
		name   string
		raw    json.RawMessage
		lo, hi int64
		set    func(int64)
	}{
		{"chainId", w.ChainID, 1, 4294967295, func(v int64) { s.ChainID = uint64(v) }},
		{"maDays", w.MADays, 20, 200, func(v int64) { s.MADays = int(v) }},
		{"riskOnSharePct", w.RiskOnSharePct, 10, 80, func(v int64) { s.RiskOnShareBps = v * 100 }},
		{"rebalanceBandPct", w.RebalanceBandPct, 5, 15, func(v int64) { s.RebalanceBandBps = v * 100 }},
		{"lossParkPct", w.LossParkPct, 8, 20, func(v int64) { s.LossParkBps = v * 100 }},
		{"resumeNonce", w.ResumeNonce, 0, 4294967295, func(v int64) { s.ResumeNonce = v }},
		{"fillCostAlertBps", w.FillCostAlertBps, 10, 140, func(v int64) { s.FillCostAlertBps = v }},
		{"maxSlippageBps", w.MaxSlippageBps, 1, 500, func(v int64) {
			s.MaxSlippageBps, s.explicitSlippage = v, true
		}},
		{"modelThresholdPct", w.ModelThreshold, MinModelThresholdPct, MaxModelThresholdPct, func(v int64) { s.ModelThresholdBps = v * 100 }},
	}
	for _, f := range ints {
		n, err := number(f.raw)
		if err != nil {
			return Settings{}, fmt.Errorf("%s: %w", f.name, err)
		}
		if n == nil {
			continue // only optional values can be absent here
		}
		v, err := integer(*n, f.lo, f.hi)
		if err != nil {
			return Settings{}, fmt.Errorf("%s: %w", f.name, err)
		}
		f.set(v)
	}
	h, err := number(w.HysteresisPct)
	if err != nil {
		return Settings{}, fmt.Errorf("hysteresisPct: %w", err)
	}
	r, ok := rat(*h)
	if !ok || r.Sign() < 0 || r.Cmp(big.NewRat(10, 1)) > 0 {
		return Settings{}, errors.New("hysteresisPct must be within 0 and 10")
	}
	r.Mul(r, big.NewRat(100, 1))
	s.HysteresisBps = new(big.Int).Quo(r.Num(), r.Denom()).Int64()

	if !addressPattern.MatchString(*w.Stable) || !addressPattern.MatchString(*w.Asset) {
		return Settings{}, errors.New("stable and asset must be lowercase 0x addresses")
	}
	if *w.Asset == *w.Stable {
		return Settings{}, errors.New("the asset is the stable")
	}
	s.Stable, s.Asset = *w.Stable, *w.Asset
	switch *w.OnPark {
	case OnParkHold, OnParkExitToCash:
		s.OnPark = *w.OnPark
	default:
		return Settings{}, errors.New("onPark must be hold or exit-to-cash")
	}
	switch *w.DecisionModel {
	case ModelOff, ModelShadow, ModelOn:
		s.DecisionModel = *w.DecisionModel
	default:
		return Settings{}, errors.New("decisionModel must be off, shadow, or on")
	}
	switch *w.NewsGate {
	case GateOn, GateOff:
		s.NewsGate = *w.NewsGate
	default:
		return Settings{}, errors.New("newsGate must be on or off")
	}
	return s, nil
}

// codec reports the signed document's schema so older v2 settings keep their identity in the runner.
type codec struct{}

func (codec) Schema() string    { return SettingsSchema }
func (codec) Schemas() []string { return []string{SettingsSchemaV2, SettingsSchema} }
func (codec) Decode(raw []byte) (any, error) {
	return DecodeSettings(raw)
}
func (codec) SchemaOf(raw []byte) (string, error) {
	s, err := DecodeSettings(raw)
	return s.schema, err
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

func rat(n json.Number) (*big.Rat, bool) {
	if len(n) > 32 {
		return nil, false
	}
	return new(big.Rat).SetString(n.String())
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
