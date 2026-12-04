package strategy

import (
	"context"
	"errors"
	"fmt"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// stageModel is the decidedBy value for verdicts settled by the decision model.
const stageModel = "S6"

func modelSpec(name string) Spec {
	return Spec{Name: name, Kind: KindModel, UsesModel: true, Sells: true, New: func(d Deps) (Strategy, error) {
		if d.NewProvider == nil {
			return nil, errors.New("model strategy needs a provider constructor")
		}
		p, err := d.NewProvider(name)
		if err != nil {
			return nil, err
		}
		if p.Name() != name {
			return nil, fmt.Errorf("provider constructor returned %q for %q", p.Name(), name)
		}
		return &modelStrategy{p: p}, nil
	}}
}

// modelStrategy adapts a decision provider. The provider's answer is untrusted: it is validated, checked against the
// offered options, and reduced to a choice and confidence.
type modelStrategy struct{ p provider.Provider }

func (m *modelStrategy) Name() string  { return m.p.Name() }
func (m *modelStrategy) Model() string { return m.p.Model() }
func (m *modelStrategy) Kind() Kind    { return KindModel }

func (m *modelStrategy) Decide(ctx context.Context, in Input) (Verdict, error) {
	allowed, err := provider.AllowedOptions(in.Model.Allowed)
	if err != nil {
		return hold(HoldConfigError, stageModel), err
	}
	ans, err := m.p.Decide(ctx, in.Model)
	if err != nil {
		reason := HoldModelUnavailable
		if provider.HoldCode(err) == provider.HoldInvalidModelAnswer {
			reason = HoldInvalidModelAnswer
		}
		if errors.Is(err, provider.ErrNotes) || errors.Is(err, provider.ErrNoState) || errors.Is(err, provider.ErrOrderNotApplied) {
			reason = HoldConfigError
		}
		return hold(reason, stageModel), err
	}
	if err := ans.Validate(); err != nil || ans.Provider != m.p.Name() {
		return hold(HoldInvalidModelAnswer, stageModel), fmt.Errorf("invalid provider answer: %v", err)
	}
	offered := false
	for _, c := range allowed {
		offered = offered || c == ans.Choice
	}
	if !offered {
		return hold(HoldInvalidModelAnswer, stageModel), fmt.Errorf("provider chose %s outside the allowed set", ans.Choice)
	}
	if ans.Choice == decision.ChoiceHold {
		v := hold(HoldModelSaysWait, stageModel)
		v.Confidence = ans.Confidence
		if r := ans.Reading; r != nil {
			switch r.HoldReason {
			case provider.HoldModelOrdersDisagree:
				v.Hold = HoldModelOrdersDisagree
			case provider.HoldModelTie:
				v.Hold = HoldModelBelowBar
			}
		}
		return v, nil
	}
	return Verdict{Choice: ans.Choice, Confidence: ans.Confidence, DecidedBy: stageModel}, nil
}
