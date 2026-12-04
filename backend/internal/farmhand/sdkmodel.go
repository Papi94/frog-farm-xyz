package farmhand

import (
	"context"
	"fmt"
	"strings"
	"unicode"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// BuyChecker is the OpenRouter buy check, as SDKModel uses it.
type BuyChecker interface {
	Model() string
	DecideBuy(ctx context.Context, in provider.BuyInput) (provider.BuyAnswer, error)
}

// SDKModel lends the pinned OpenRouter decision model to an SDK strategy's buy reviewer. It turns the SDK's typed
// question into the provider's buy check: name fields become labels and count fields whole numbers, and keys become
// snake_case. Nothing else can be sent.
type SDKModel struct{ Checker BuyChecker }

// Model is the pinned model id.
func (m SDKModel) Model() string { return m.Checker.Model() }

// AskBuy asks the buy check. The answer's detail is the provider's reading, for the audit log.
func (m SDKModel) AskBuy(ctx context.Context, q sdk.BuyQuestion) (sdk.BuyAnswer, error) {
	if err := q.Validate(); err != nil {
		return sdk.BuyAnswer{}, fmt.Errorf("%w: %s", provider.ErrNoState, err)
	}
	in := provider.BuyInput{Strategy: q.Mandate}
	for _, f := range q.Facts {
		bf := provider.BuyFact{Key: snake(f.Key)}
		switch f.Kind {
		case sdk.KindName:
			bf.Label = f.Text
		case sdk.KindCount:
			v := f.Int
			bf.Int = &v
		default:
			return sdk.BuyAnswer{}, fmt.Errorf("%w: fact %s is not a name or a count", provider.ErrNoState, f.Key)
		}
		in.Facts = append(in.Facts, bf)
	}
	a, err := m.Checker.DecideBuy(ctx, in)
	if err != nil {
		return sdk.BuyAnswer{}, err
	}
	return sdk.BuyAnswer{PBuy: a.PBuy, Consistent: a.Agree, Tie: a.HoldReason == provider.HoldModelTie, Detail: a}, nil
}

// snake turns a camelCase field key into snake_case: regimeAgeDays is regime_age_days.
func snake(k string) string {
	var b strings.Builder
	for i, r := range k {
		if unicode.IsUpper(r) {
			if i > 0 {
				b.WriteByte('_')
			}
			r = unicode.ToLower(r)
		}
		b.WriteRune(r)
	}
	return b.String()
}
