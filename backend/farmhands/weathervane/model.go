package weathervane

import (
	"context"
	"errors"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// The decision model is a buy veto only. Weathervane never asks it about a sell, so it can never delay a risk-off exit
// or a trim, and it never sizes, starts, or flips a trade: it runs as the SDK's buy reviewer, after Decide, and the
// engine accepts nothing from it but a veto. The Pulse Reader study found why: the model agreed with deterministic
// regime labels 95% of the time but vetoed 20 of 20 deterministic risk-off sells.
//
// With decisionModel shadow, every buy proposal is asked and the reading is recorded in the audit log and as a note
// on the decision, without changing it. With decisionModel on, a buy is skipped when the averaged probability for the
// buy is below the owner's threshold, when the two option orders disagree, or when anything fails: the check fails
// closed for buys only.
//
// The model sees typed facts only: the trend distance bucket, the volatility bucket, the regime's age in days, and the
// share held in whole percent. Weathervane has no typed funding source, so funding context is not sent. There is no
// free text, no price, and no headline.

// Decision model modes.
const (
	ModelOff    = "off"
	ModelShadow = "shadow"
	ModelOn     = "on"
)

// Model threshold bounds, in percent of probability: the averaged buy probability must reach the threshold. At 50 or
// more, a buy both orders voted against can never pass.
const (
	DefaultModelThresholdPct = 55
	MinModelThresholdPct     = 50
	MaxModelThresholdPct     = 80
)

// ModelMandate is the code-owned mandate key the model is asked under.
const ModelMandate = "weathervane"

// ReviewerName is the buy reviewer's name in outcomes: decisions it settles have DecidedBy "review:decision-model".
const ReviewerName = "decision-model"

// Trend distance buckets: the completed daily close against its moving average.
const (
	DistWellBelow = "well-below"
	DistBelow     = "below"
	DistJustAbove = "just-above"
	DistAbove     = "above"
	DistWellAbove = "well-above"
	DistStretched = "stretched"
	maxRegimeDays = 999
)

// TrendDistance buckets a signed distance from the average in basis points: below -3%, below 0, under 3%, under 8%,
// under 15%, and 15% or more above.
func TrendDistance(distBps int64) string {
	switch {
	case distBps < -300:
		return DistWellBelow
	case distBps < 0:
		return DistBelow
	case distBps < 300:
		return DistJustAbove
	case distBps < 800:
		return DistAbove
	case distBps < 1500:
		return DistWellAbove
	default:
		return DistStretched
	}
}

var errNoFacts = errors.New("the buy carries no trend reading")

// BuyFacts derives the model's facts for a proposed buy from the outcome's trend reason and the snapshot: the trend
// distance bucket, the volatility bucket, the regime's age in whole days, and the share held in whole percent. It
// reports false when a fact cannot be derived.
func BuyFacts(snap sdk.Snapshot, out sdk.Outcome) ([]sdk.Field, bool) {
	var trend sdk.Reason
	for _, r := range out.Reasons {
		if r.Code == CodeTrend {
			trend = r
		}
	}
	dist, ok1 := trend.Field("dist")
	since, ok2 := trend.Field("since")
	if !ok1 || !ok2 || dist.Kind != sdk.KindBps || since.Kind != sdk.KindTime {
		return nil, false
	}
	hourly, _ := sdk.FreshSignal[sdk.Candles](snap, sdk.SignalKey(RoleHourlyLong, snap.Asset.Market))
	weather, ok := ComputeWeather(NewHourly(snap.Now, hourly.Value))
	if !ok {
		return nil, false
	}
	a := snap.Asset.Token
	if a.Oracle == nil || a.Oracle.PriceE8 <= 0 {
		return nil, false
	}
	assetE8 := usdOf(a.Balance, a.Decimals, a.Oracle.PriceE8)
	fieldE8 := assetE8 + toE8(snap.Stable.Balance, snap.Stable.Decimals)
	if fieldE8 <= 0 {
		return nil, false
	}
	days := int64(snap.Now.Sub(time.Unix(since.Int, 0)) / day)
	return []sdk.Field{
		sdk.Name("trendDistance", TrendDistance(dist.Int)),
		sdk.Name("volatility", weather.Bucket),
		sdk.Count("regimeAgeDays", min(max(days, 0), maxRegimeDays)),
		sdk.Count("shareHeldPct", min(max(assetE8*100/fieldE8, 0), 100)),
	}, true
}

// Judge applies the veto rule to a model answer: a failure or invalid answer is model-fallback, an ask whose top
// options tied is model-tie, disagreeing orders are model-disagree, and an averaged buy probability below the
// threshold is model-veto. An empty code passes.
// Probabilities are compared in whole basis points, rounded down, as the journal shows them.
func Judge(a sdk.BuyAnswer, err error, thresholdBps int64) sdk.Code {
	switch {
	case err != nil || a.Validate() != nil:
		return CodeModelFallback
	case a.Tie:
		return CodeModelTie
	case !a.Consistent:
		return CodeModelDisagree
	case sdk.ProbBps(a.PBuy) < thresholdBps:
		return CodeModelVeto
	default:
		return ""
	}
}

// ModelReviewer is Weathervane's buy reviewer.
type ModelReviewer struct {
	mode         string
	thresholdBps int64
	model        sdk.DecisionModel
}

// NewModelReviewer returns the reviewer for settings whose decisionModel is shadow or on.
func NewModelReviewer(s Settings, m sdk.DecisionModel) *ModelReviewer {
	return &ModelReviewer{mode: s.DecisionModel, thresholdBps: s.ModelThresholdBps, model: m}
}

func (r *ModelReviewer) Name() string { return ReviewerName }

// modelDetail is the review's audit detail.
type modelDetail struct {
	Mode         string      `json:"mode"`
	Verdict      string      `json:"verdict"`
	ThresholdBps int64       `json:"thresholdBps"`
	PBuyBps      int64       `json:"pBuyBps"`
	Consistent   bool        `json:"consistent"`
	Tie          bool        `json:"tie,omitempty"`
	Facts        []sdk.Field `json:"facts,omitempty"`
	Failure      string      `json:"failure,omitempty"`
	Model        string      `json:"model,omitempty"`
	Reading      any         `json:"reading,omitempty"`
}

// ReviewBuy asks the model about the proposed buy. In shadow it only records the reading; when on it vetoes per Judge.
// It never caps and never touches anything but a buy, which the engine guarantees by never calling it otherwise.
func (r *ModelReviewer) ReviewBuy(ctx context.Context, snap sdk.Snapshot, out sdk.Outcome) sdk.Review {
	d := modelDetail{Mode: r.mode, ThresholdBps: r.thresholdBps}
	facts, ok := BuyFacts(snap, out)
	var ans sdk.BuyAnswer
	err := errNoFacts
	if ok {
		d.Facts = facts
		if r.model != nil {
			d.Model = r.model.Model()
			ans, err = r.model.AskBuy(ctx, sdk.BuyQuestion{Mandate: ModelMandate, Facts: facts})
		} else {
			err = errors.New("no decision model")
		}
	}
	code := Judge(ans, err, r.thresholdBps)
	switch {
	case err != nil && (errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil):
		d.Failure = "timeout"
	case err != nil:
		d.Failure = "error"
	case code == CodeModelFallback:
		d.Failure = "invalid"
	}
	if code != CodeModelFallback {
		d.PBuyBps, d.Consistent, d.Tie, d.Reading = sdk.ProbBps(ans.PBuy), ans.Consistent, ans.Tie, ans.Detail
	}
	d.Verdict = "pass"
	if code != "" {
		d.Verdict = string(code)
	}
	prob, bar := sdk.Prob("prob", ans.PBuy), sdk.Field{Key: "bar", Kind: sdk.KindProb, Int: r.thresholdBps}

	if r.mode != ModelOn {
		note := map[sdk.Code]sdk.Reason{
			"":                sdk.R(CodeModelShadowPass, prob, bar),
			CodeModelVeto:     sdk.R(CodeModelShadowVeto, prob, bar),
			CodeModelDisagree: sdk.R(CodeModelShadowSplit),
			CodeModelTie:      sdk.R(CodeModelShadowTie),
			CodeModelFallback: sdk.R(CodeModelShadowError),
		}[code]
		return sdk.Review{Note: &note, Detail: d}
	}
	switch code {
	case "":
		note := sdk.R(CodeModelConfirm, prob, bar)
		return sdk.Review{Note: &note, Detail: d}
	case CodeModelVeto:
		v := sdk.R(code, prob, bar)
		return sdk.Review{Veto: &v, Detail: d}
	default:
		v := sdk.R(code)
		return sdk.Review{Veto: &v, Detail: d}
	}
}
