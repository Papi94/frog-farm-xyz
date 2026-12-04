// Package provider asks a decision provider for a categorical answer (hold, buy, or sell) and a confidence.
//
// Providers never produce sizes, prices, routes, or minimum outputs. Their output is untrusted and is decoded strictly
// before policy sees it.
package provider

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/modelid"
)

// Provider names. Every allow-list of provider names (params, decision.v1, and this package) uses these.
const (
	NameJEV        = "jev"
	NameMock       = "mock"
	NameOpenRouter = "openrouter"
	// NameRules marks an answer from an SDK rules strategy, which asks no model. Its model is the strategy's rulebook
	// id, such as "trench-digger-1.0.0".
	NameRules = "rules"
)

// KnownName reports whether name is a supported decision provider.
func KnownName(name string) bool {
	return name == NameJEV || name == NameMock || name == NameOpenRouter || name == NameRules
}

// Answer is a provider's validated answer.
type Answer struct {
	Provider      string                      `json:"provider"`
	Model         string                      `json:"model"`
	Choice        decision.Choice             `json:"choice"`
	Confidence    float64                     `json:"confidence"`
	Probabilities map[decision.Choice]float64 `json:"probabilities,omitempty"`
	// Reading holds the detail behind a multi-question answer (OpenRouter). It goes to the private audit log only;
	// signed reports carry just the provider name, model, choice, and confidence.
	Reading *Reading `json:"reading,omitempty"`
}

// Strategy describes the template the provider decides for.
type Strategy struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	Notes   string `json:"notes,omitempty"`
}

// Input is everything a provider sees: the strategy, the owner's bounded notes, and the provider view of the
// snapshot. It never contains addresses, grant IDs, credentials, signing material, or news text.
type Input struct {
	Strategy Strategy    `json:"strategy"`
	Market   market.View `json:"market"`
	// Situation is the bucket-only view used by rules-led Farmhands. When set, the OpenRouter provider sends it
	// instead of Market, so the model sees no prices. JEV never sends it.
	Situation *Situation `json:"-"`
	// Allowed restricts the options offered to the model. Empty means hold, buy, and sell. Hold is always offered.
	Allowed []decision.Choice `json:"-"`
}

// Provider returns a categorical decision for one tick.
type Provider interface {
	Name() string
	Model() string
	Decide(ctx context.Context, in Input) (Answer, error)
}

// Validate checks an answer's choice, confidence, and probabilities.
func (a Answer) Validate() error {
	if !KnownName(a.Provider) {
		return fmt.Errorf("unknown provider %q", a.Provider)
	}
	if !modelid.Valid(a.Model) {
		return errors.New("invalid model name")
	}
	if !a.Choice.Valid() {
		return fmt.Errorf("unknown choice %q", a.Choice)
	}
	if !unit(a.Confidence) {
		return errors.New("confidence must be within [0, 1]")
	}
	for k, v := range a.Probabilities {
		if !k.Valid() || !unit(v) {
			return errors.New("invalid probability entry")
		}
	}
	return nil
}

func unit(v float64) bool { return !math.IsNaN(v) && v >= 0 && v <= 1 }

// Mock is a deterministic provider for dry runs and tests.
type Mock struct {
	ModelName  string
	Choice     decision.Choice
	Confidence float64
	Calls      int
}

// NewMock returns a mock that always gives the same answer.
func NewMock(model string, choice decision.Choice, confidence float64) *Mock {
	return &Mock{ModelName: model, Choice: choice, Confidence: confidence}
}

// ParseMockAnswer parses "choice:confidence", for example "buy:0.9". Empty means "hold:1".
func ParseMockAnswer(s string) (decision.Choice, float64, error) {
	if s == "" {
		return decision.ChoiceHold, 1, nil
	}
	c, conf, ok := strings.Cut(s, ":")
	if !ok {
		return "", 0, errors.New("mock answer must be choice:confidence")
	}
	f, err := strconv.ParseFloat(conf, 64)
	if err != nil || !unit(f) || !decision.Choice(c).Valid() {
		return "", 0, errors.New("mock answer must be hold|buy|sell:<0..1>")
	}
	return decision.Choice(c), f, nil
}

func (m *Mock) Name() string  { return "mock" }
func (m *Mock) Model() string { return m.ModelName }

// Decide returns the configured answer.
func (m *Mock) Decide(ctx context.Context, _ Input) (Answer, error) {
	if err := ctx.Err(); err != nil {
		return Answer{}, err
	}
	m.Calls++
	a := Answer{Provider: "mock", Model: m.ModelName, Choice: m.Choice, Confidence: m.Confidence}
	return a, a.Validate()
}
