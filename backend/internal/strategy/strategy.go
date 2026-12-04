// Package strategy holds the Farmhand strategy registry. A strategy only answers hold, buy, or sell with a confidence,
// or a typed hold reason. It never sets a size, a price, a route, or a minimum output: code sizes the trade and the
// minimum output is always the vault's oracle floor (see BuildOrder).
//
// Two kinds are registered. Model strategies (jev, mock, openrouter) ask a decision provider. Rules strategies are
// decided by rules over typed chain and market facts: rules.dca (Hopper, the Steady Buyer) never calls a model, and
// rules.weathervane asks one only from Phase B, where the model can veto a firm almanac lean or (in Phase C) allow a
// larger tier, but never start a trade or unblock a rule.
package strategy

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sort"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// Kind says whether a strategy asks a decision model.
type Kind string

const (
	KindModel Kind = "model"
	KindRules Kind = "rules"
)

// HoldReason is a typed reason for a hold. Every skip a strategy makes carries one.
type HoldReason string

// Hold reasons. They match the hold.v2 reason codes in the decision-model specification.
const (
	HoldNotDue              HoldReason = "not-due"
	HoldWithinBand          HoldReason = "within-band"
	HoldBudgetSpent         HoldReason = "budget-spent"
	HoldWindow              HoldReason = "window"
	HoldPriceStale          HoldReason = "price-stale"
	HoldMarketClosed        HoldReason = "market-closed"
	HoldNewsUnknown         HoldReason = "news-unknown"
	HoldAlmanacNotFirm      HoldReason = "almanac-not-firm"
	HoldModelSaysWait       HoldReason = "model-says-wait"
	HoldBuysPaused          HoldReason = "buys-paused"
	HoldWaitingForIndexer   HoldReason = "waiting-for-indexer"
	HoldOperatorGasLow      HoldReason = "operator-gas-low"
	HoldAdapterInventory    HoldReason = "adapter-inventory"
	HoldPermitExpired       HoldReason = "permit-expired"
	HoldConfigError         HoldReason = "config-error"
	HoldRuleBlock           HoldReason = "rule-block"
	HoldGuardPaused         HoldReason = "guard-paused"
	HoldGuardParked         HoldReason = "guard-parked"
	HoldModelBelowBar       HoldReason = "model-below-bar"
	HoldModelOrdersDisagree HoldReason = "model-orders-disagree"
	HoldChecksDisagree      HoldReason = "checks-disagree"
	HoldAlmanacDisagrees    HoldReason = "almanac-disagrees"
	HoldModelUnavailable    HoldReason = "model-unavailable"
	HoldInvalidModelAnswer  HoldReason = "invalid-model-answer"
	HoldTooSmall            HoldReason = "too-small"
)

var holdReasons = map[HoldReason]bool{
	HoldNotDue: true, HoldWithinBand: true, HoldBudgetSpent: true, HoldWindow: true, HoldPriceStale: true,
	HoldMarketClosed: true, HoldNewsUnknown: true, HoldAlmanacNotFirm: true, HoldModelSaysWait: true,
	HoldBuysPaused: true, HoldWaitingForIndexer: true, HoldOperatorGasLow: true, HoldAdapterInventory: true,
	HoldPermitExpired: true, HoldConfigError: true, HoldRuleBlock: true, HoldGuardPaused: true, HoldGuardParked: true,
	HoldModelBelowBar: true, HoldModelOrdersDisagree: true, HoldChecksDisagree: true, HoldAlmanacDisagrees: true,
	HoldModelUnavailable: true, HoldInvalidModelAnswer: true, HoldTooSmall: true,
}

// Valid reports whether r is a known hold reason.
func (r HoldReason) Valid() bool { return holdReasons[r] }

// HoldReasons lists every hold reason, sorted.
func HoldReasons() []HoldReason {
	out := make([]HoldReason, 0, len(holdReasons))
	for r := range holdReasons {
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// GuardState is a safeguard outcome a strategy can signal. The runner persists it and signs guard reports.
type GuardState string

const (
	GuardPaused     GuardState = "paused"
	GuardBuysPaused GuardState = "buys-paused"
	GuardParked     GuardState = "parked"
)

// GuardTrip reports that a safeguard tripped on this tick.
type GuardTrip struct {
	ID    string     `json:"id"`
	State GuardState `json:"state"`
}

// Verdict is a strategy's whole answer for one tick: an action and a confidence, or a typed hold.
type Verdict struct {
	Choice     decision.Choice `json:"choice"`
	Confidence float64         `json:"confidence"`
	// Hold is set exactly when Choice is hold.
	Hold HoldReason `json:"hold,omitempty"`
	// DecidedBy names the rule, gate, or stage that settled the verdict, such as "R26" or "S2.peg".
	DecidedBy string `json:"decidedBy"`
	// NextLookAt is when the outcome can next change, when the strategy knows it (for example the next buy time).
	NextLookAt time.Time  `json:"nextLookAt,omitzero"`
	Trip       *GuardTrip `json:"trip,omitempty"`
}

// Validate checks the verdict's shape: a known choice, a confidence in [0, 1], and a hold reason exactly on holds.
func (v Verdict) Validate() error {
	if !v.Choice.Valid() {
		return fmt.Errorf("unknown choice %q", v.Choice)
	}
	if math.IsNaN(v.Confidence) || v.Confidence < 0 || v.Confidence > 1 {
		return errors.New("confidence must be within [0, 1]")
	}
	if v.Choice == decision.ChoiceHold {
		if !v.Hold.Valid() {
			return fmt.Errorf("hold without a known reason (%q)", v.Hold)
		}
	} else if v.Hold != "" {
		return errors.New("a trade must not carry a hold reason")
	}
	if v.DecidedBy == "" {
		return errors.New("missing decidedBy")
	}
	return nil
}

func hold(reason HoldReason, by string) Verdict {
	return Verdict{Choice: decision.ChoiceHold, Hold: reason, DecidedBy: by}
}

// Input carries what any strategy may read on one tick. Each strategy reads only its own part and holds with
// config-error when that part is missing.
type Input struct {
	Now time.Time
	// Model is the provider input for model strategies.
	Model provider.Input
	// DCA is the typed fact set for rules.dca.
	DCA *DCAFacts
	// Wx is the typed fact set for rules.weathervane.
	Wx *WxTick
}

// Strategy answers one tick.
type Strategy interface {
	// Name is the registry key, such as "openrouter" or "rules.dca".
	Name() string
	// Model identifies what decides: a provider model id, or a rules id such as "dca-1.1.0".
	Model() string
	Kind() Kind
	// Decide returns a valid verdict. On any failure it returns a hold verdict with a typed reason; the error, when
	// non-nil, is for the audit record only.
	Decide(ctx context.Context, in Input) (Verdict, error)
}

// Deps are what factories may need. NewProvider builds a configured decision provider by name (jev, mock, or
// openrouter); the farmhand command passes its own constructor so credentials stay in config.
type Deps struct {
	NewProvider func(name string) (provider.Provider, error)
	DCA         DCAParams
	// Weathervane settings, its guard log, and the Phase C evidence gate (NoEvidence when nil). From Phase B it asks
	// the provider named WeathervaneProvider (openrouter by default).
	Weathervane         WxParams
	WeathervaneProvider string
	GuardLog            GuardLog
	Evidence            EvidenceGate
}

// Spec describes a registered strategy.
type Spec struct {
	Name string
	Kind Kind
	// UsesModel and UsesNews state what the strategy may read. Rules strategies never call a model.
	UsesModel bool
	UsesNews  bool
	// Sells is false for buy-only strategies.
	Sells bool
	New   func(Deps) (Strategy, error)
}

var registry = map[string]Spec{
	provider.NameJEV:        modelSpec(provider.NameJEV),
	provider.NameMock:       modelSpec(provider.NameMock),
	provider.NameOpenRouter: modelSpec(provider.NameOpenRouter),
	NameDCA: {Name: NameDCA, Kind: KindRules, Sells: false, New: func(d Deps) (Strategy, error) {
		return NewDCA(d.DCA)
	}},
	NameWeathervane: {Name: NameWeathervane, Kind: KindRules, UsesModel: true, UsesNews: true, Sells: true, New: newWeathervane},
}

func newWeathervane(d Deps) (Strategy, error) {
	var model provider.Provider
	if d.Weathervane.Phase == PhaseB || d.Weathervane.Phase == PhaseC {
		if d.NewProvider == nil {
			return nil, errors.New("rules.weathervane needs a provider constructor from phase B")
		}
		name := d.WeathervaneProvider
		if name == "" {
			name = provider.NameOpenRouter
		}
		p, err := d.NewProvider(name)
		if err != nil {
			return nil, err
		}
		model = p
	}
	return NewWeathervane(d.Weathervane, model, d.GuardLog, d.Evidence)
}

// Names lists the registered strategies, sorted.
func Names() []string {
	out := make([]string, 0, len(registry))
	for n := range registry {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

// Lookup returns a strategy's spec.
func Lookup(name string) (Spec, bool) {
	s, ok := registry[name]
	return s, ok
}

// New builds a registered strategy.
func New(name string, d Deps) (Strategy, error) {
	s, ok := registry[name]
	if !ok {
		return nil, fmt.Errorf("unknown strategy %q", name)
	}
	return s.New(d)
}
