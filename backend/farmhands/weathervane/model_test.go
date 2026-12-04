package weathervane

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"math/big"
	"reflect"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
)

// fakeModel answers every buy check the same way and records the questions.
type fakeModel struct {
	ans   sdk.BuyAnswer
	err   error
	wait  bool // block until the context ends
	calls int
	qs    []sdk.BuyQuestion
}

func (f *fakeModel) Model() string { return "liquid/d1.3-ultra-20261130" }
func (f *fakeModel) AskBuy(ctx context.Context, q sdk.BuyQuestion) (sdk.BuyAnswer, error) {
	f.calls++
	f.qs = append(f.qs, q)
	if f.wait {
		<-ctx.Done()
		return sdk.BuyAnswer{}, ctx.Err()
	}
	return f.ans, f.err
}

func answer(p float64, consistent bool) *fakeModel {
	return &fakeModel{ans: sdk.BuyAnswer{PBuy: p, Consistent: consistent, Detail: map[string]any{"requestHash": "0xabc"}}}
}

// tied is an answer in which one ask's top options tied.
func tied(p float64) *fakeModel {
	return &fakeModel{ans: sdk.BuyAnswer{PBuy: p, Consistent: false, Tie: true}}
}

// reviewed evaluates the snapshot and then runs the buy review, as the runner does, returning both outcomes.
func reviewed(t *testing.T, set string, b *sdktest.Builder, m sdk.DecisionModel) (before, after sdk.Outcome) {
	t.Helper()
	e, err := sdk.NewEngine(Spec(), []byte(set), sdk.Options{Model: m})
	if err != nil {
		t.Fatal(err)
	}
	snap := b.Build()
	before = e.Evaluate(context.Background(), snap)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	after = e.ReviewBuy(ctx, snap, before)
	return before, after
}

func modelSettings(mode string, extra ...string) string {
	m := map[string]string{"decisionModel": `"` + mode + `"`}
	if len(extra) == 1 {
		m["modelThresholdPct"] = extra[0]
	}
	return settings(m)
}

// Markets that propose a buy, a trim, a risk-off exit, and a park exit to cash.
func buyMarket() *sdktest.Builder { return mkt(now, flipOn) }

func sellMarkets() map[string]*sdktest.Builder {
	return map[string]*sdktest.Builder{
		"trim":     mkt(now, stayOn).AssetBalance(big.NewInt(1_600_000)).StableBalance(sdktest.USDC(200)),
		"risk-off": mkt(now, flipOff).AssetBalance(big.NewInt(1_000_000)).StableBalance(sdktest.USDC(500)),
		"final":    mkt(now, stayOff).AssetBalance(big.NewInt(30_000)),
		"park-exit": mkt(now, flipOn).AssetBalance(big.NewInt(1_000_000)).Edit(func(s *sdk.Snapshot) {
			s.Book.Parked = &sdk.Park{At: now.Add(-time.Hour), Code: CodeParkedHolding}
		}),
	}
}

func same(t *testing.T, name string, a, b sdk.Outcome) {
	t.Helper()
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	if string(ja) != string(jb) {
		t.Fatalf("%s: the review changed the outcome\nbefore %s\nafter  %s", name, ja, jb)
	}
}

// Sells are never asked and never changed, whatever the model would say and in every mode.
func TestModelNeverVetoesSells(t *testing.T) {
	models := map[string]*fakeModel{
		"zero":     answer(0, true),
		"split":    answer(0.9, false),
		"error":    {err: errors.New("decision model refused a question")},
		"nan":      answer(math.NaN(), true),
		"too slow": {wait: true},
	}
	for mname, m := range models {
		for _, mode := range []string{ModelShadow, ModelOn} {
			for name, b := range sellMarkets() {
				set := modelSettings(mode)
				if name == "park-exit" {
					set = settings(map[string]string{"decisionModel": `"` + mode + `"`, "onPark": `"exit-to-cash"`})
				}
				before, after := reviewed(t, set, b, m)
				if before.Action != sdk.ActionSell {
					t.Fatalf("%s: setup proposes %s, not a sell (%+v)", name, before.Action, before.Hold)
				}
				same(t, mode+"/"+mname+"/"+name, before, after)
				if after.Review != nil {
					t.Fatalf("%s: a sell was reviewed", name)
				}
			}
		}
		if m.calls != 0 {
			t.Fatalf("%s: the model was asked about a sell %d times", mname, m.calls)
		}
	}
}

// A confident model never makes a buy bigger: the order is the one Evaluate sized.
func TestModelNeverEnlargesABuy(t *testing.T) {
	for _, mode := range []string{ModelShadow, ModelOn} {
		before, after := reviewed(t, modelSettings(mode), buyMarket(), answer(1, true))
		if before.Action != sdk.ActionBuy || after.Action != sdk.ActionBuy {
			t.Fatalf("%s: %s then %s", mode, before.Action, after.Action)
		}
		if after.Order.AmountIn.Cmp(before.Order.AmountIn) != 0 || after.Order.LimitedBy != before.Order.LimitedBy ||
			after.Order.AmountIn.Cmp(sdktest.USDC(20)) != 0 {
			t.Fatalf("%s: order %+v, was %+v", mode, after.Order, before.Order)
		}
		if after.Journal != before.Journal {
			t.Fatalf("%s: journal %q", mode, after.Journal)
		}
	}
}

// In shadow the model's reading is recorded, in the audit detail and as a note on the decision, and the action, the
// order, and the journal stay exactly as the rules decided.
func TestModelShadowNeverChangesTheAction(t *testing.T) {
	cases := []struct {
		name string
		m    *fakeModel
		note sdk.Code
		line string
	}{
		{"pass", answer(0.62, true), CodeModelShadowPass,
			"Shadow check only. The decision model would have let this buy through, 0.62 against the 0.55 bar."},
		{"weak", answer(0.41, true), CodeModelShadowVeto,
			"Shadow check only. The decision model would have skipped this buy as weak, 0.41 against the 0.55 bar."},
		{"split", answer(0.9, false), CodeModelShadowSplit,
			"Shadow check only. The decision model would have skipped this buy because its answers changed when its two choices were swapped."},
		{"tie", tied(0.5), CodeModelShadowTie,
			"Shadow check only. The decision model would have skipped this buy because it rated buying and holding exactly even."},
		{"error", &fakeModel{err: errors.New("unexpected provider status: 503")}, CodeModelShadowError,
			"Shadow check only. The decision model did not give a usable answer, which would have held this buy back."},
		{"timeout", &fakeModel{wait: true}, CodeModelShadowError, ""},
	}
	for _, c := range cases {
		before, after := reviewed(t, modelSettings(ModelShadow), buyMarket(), c.m)
		if after.Action != before.Action || after.Action != sdk.ActionBuy || after.Hold != nil ||
			!reflect.DeepEqual(after.Order, before.Order) || after.Journal != before.Journal || after.DecidedBy != before.DecidedBy {
			t.Fatalf("%s: shadow changed the decision: %+v", c.name, after)
		}
		if c.m.calls != 1 {
			t.Fatalf("%s: asked %d times", c.name, c.m.calls)
		}
		note, ok := reason(after, c.note)
		if !ok || after.Review == nil || after.Review.Effect != sdk.ReviewPass || after.Review.Note == nil ||
			after.Review.Note.Code != c.note || len(after.Reasons) != len(before.Reasons)+1 {
			t.Fatalf("%s: reasons %+v review %+v", c.name, after.Reasons, after.Review)
		}
		if c.line != "" {
			if got, _ := sdk.Render(journal[c.note], note.Fields); got != c.line {
				t.Fatalf("%s: note reads %q", c.name, got)
			}
		}
		var d modelDetail
		if err := json.Unmarshal(after.Review.Detail, &d); err != nil || d.Mode != ModelShadow || d.ThresholdBps != 5500 || len(d.Facts) != 4 {
			t.Fatalf("%s: detail %s %v", c.name, after.Review.Detail, err)
		}
	}
}

// With the model on, errors, refusals, and invalid answers hold buys, and only buys.
func TestModelErrorsHoldBuysOnly(t *testing.T) {
	for name, m := range map[string]*fakeModel{
		"refusal":    {err: errors.New("decision model refused a question: action")},
		"http":       {err: errors.New("unexpected provider status: 503")},
		"timeout":    {wait: true},
		"nan":        answer(math.NaN(), true),
		"above one":  answer(1.2, true),
		"negative":   answer(-0.1, true),
		"no answer:": {err: context.Canceled},
	} {
		_, after := reviewed(t, modelSettings(ModelOn), buyMarket(), m)
		wantHold(t, after, CodeModelFallback,
			"Skipped a buy. The decision model did not give a usable answer, so the buy waits for a clear check.")
		if after.DecidedBy != "review:"+ReviewerName || after.Order != nil || after.Review.Effect != sdk.ReviewVeto {
			t.Fatalf("%s: %+v", name, after)
		}
		for sname, b := range sellMarkets() {
			if sname == "park-exit" {
				continue
			}
			before, after := reviewed(t, modelSettings(ModelOn), b, m)
			same(t, name+"/"+sname, before, after)
		}
	}
	// A buy the model cannot be asked about, because its facts are missing, also holds.
	r := NewModelReviewer(Settings{DecisionModel: ModelOn, ModelThresholdBps: 5500}, answer(0.9, true))
	rv := r.ReviewBuy(context.Background(), buyMarket().Build(), sdk.Outcome{Action: sdk.ActionBuy})
	if rv.Veto == nil || rv.Veto.Code != CodeModelFallback {
		t.Fatalf("review without facts: %+v", rv)
	}
}

// Disagreeing option orders veto a buy, however high the averaged probability.
func TestModelOrderDisagreementVetoes(t *testing.T) {
	_, after := reviewed(t, modelSettings(ModelOn), buyMarket(), answer(0.95, false))
	wantHold(t, after, CodeModelDisagree,
		"Skipped a buy. The decision model gave different answers when its two choices were swapped, so the entry is not clear.")
}

// A tie is its own veto, not an order disagreement, whatever the averaged probability, and the audit detail says so.
func TestModelTieVetoes(t *testing.T) {
	for _, p := range []float64{0.5, 0.9} {
		_, after := reviewed(t, modelSettings(ModelOn), buyMarket(), tied(p))
		wantHold(t, after, CodeModelTie,
			"Skipped a buy. The decision model rated buying and holding exactly even, so the entry is not clear.")
		var d modelDetail
		if err := json.Unmarshal(after.Review.Detail, &d); err != nil || !d.Tie || d.Consistent || d.Verdict != string(CodeModelTie) {
			t.Fatalf("detail %s %v", after.Review.Detail, err)
		}
	}
}

// The threshold: below it vetoes with the reading in the journal, at it passes with a confirming note.
func TestModelThreshold(t *testing.T) {
	_, after := reviewed(t, modelSettings(ModelOn), buyMarket(), answer(0.41, true))
	wantHold(t, after, CodeModelVeto, "Skipped a buy. The decision model judged this entry weak, 0.41 against the 0.55 bar.")
	if p, _ := after.Hold.Field("prob"); p.Int != 4100 {
		t.Fatalf("prob field %+v", p)
	}
	// Just under the bar never reads as the bar.
	_, after = reviewed(t, modelSettings(ModelOn), buyMarket(), answer(0.54996, true))
	wantHold(t, after, CodeModelVeto, "Skipped a buy. The decision model judged this entry weak, 0.5499 against the 0.55 bar.")

	before, after := reviewed(t, modelSettings(ModelOn), buyMarket(), answer(0.55, true))
	wantTrade(t, after, sdk.ActionBuy, sdktest.USDC(20), CodeTrendOn, before.Journal)
	if n, ok := reason(after, CodeModelConfirm); !ok {
		t.Fatalf("no confirming note: %+v", after.Reasons)
	} else if got, _ := sdk.Render(journal[CodeModelConfirm], n.Fields); got != "The decision model backed this buy, 0.55 against the 0.55 bar." {
		t.Fatalf("note reads %q", got)
	}
	_, after = reviewed(t, modelSettings(ModelOn, "60"), buyMarket(), answer(0.58, true))
	wantHold(t, after, CodeModelVeto, "Skipped a buy. The decision model judged this entry weak, 0.58 against the 0.60 bar.")
}

// The model sees four typed facts and nothing else.
func TestModelFacts(t *testing.T) {
	m := answer(0.7, true)
	reviewed(t, modelSettings(ModelShadow), buyMarket().AssetBalance(big.NewInt(400_000)), m)
	if len(m.qs) != 1 {
		t.Fatalf("asked %d times", len(m.qs))
	}
	q := m.qs[0]
	if err := q.Validate(); err != nil || q.Mandate != ModelMandate {
		t.Fatalf("question %+v: %v", q, err)
	}
	got := map[string]sdk.Field{}
	for _, f := range q.Facts {
		got[f.Key] = f
	}
	// flipOn closed 3.02% above the average yesterday; 0.004 tWBTC is $200 of a $1,200 field.
	if len(q.Facts) != 4 || got["trendDistance"].Text != DistAbove || got["regimeAgeDays"].Int != 1 ||
		got["shareHeldPct"].Int != 16 {
		t.Fatalf("facts %+v", q.Facts)
	}
	if v := got["volatility"]; v.Kind != sdk.KindName || (v.Text != WeatherCalm && v.Text != WeatherNormal) {
		t.Fatalf("volatility %+v", v)
	}
	for in, want := range map[int64]string{-301: DistWellBelow, -1: DistBelow, 0: DistJustAbove, 299: DistJustAbove,
		300: DistAbove, 799: DistAbove, 800: DistWellAbove, 1500: DistStretched} {
		if TrendDistance(in) != want {
			t.Errorf("TrendDistance(%d) = %s, want %s", in, TrendDistance(in), want)
		}
	}
}

// Off never builds a reviewer or asks the model; shadow and on refuse to start without one.
func TestModelStartup(t *testing.T) {
	m := answer(0.1, true)
	e, err := sdk.NewEngine(Spec(), []byte(modelSettings(ModelOff)), sdk.Options{Model: m})
	if err != nil || e.HasReviewer() {
		t.Fatalf("off: %v reviewer %v", err, e.HasReviewer())
	}
	before, after := reviewed(t, modelSettings(ModelOff), buyMarket(), m)
	same(t, "off", before, after)
	if m.calls != 0 {
		t.Fatal("off asked the model")
	}
	for _, mode := range []string{ModelShadow, ModelOn} {
		if _, err := sdk.NewEngine(Spec(), []byte(modelSettings(mode)), sdk.Options{}); err == nil {
			t.Fatalf("%s started without a decision model", mode)
		}
		e, err := sdk.NewEngine(Spec(), []byte(modelSettings(mode)), sdk.Options{Model: m})
		if err != nil || !e.HasReviewer() {
			t.Fatalf("%s: %v", mode, err)
		}
	}
}

func TestJudge(t *testing.T) {
	for _, c := range []struct {
		a    sdk.BuyAnswer
		err  error
		code sdk.Code
	}{
		{sdk.BuyAnswer{PBuy: 0.55, Consistent: true}, nil, ""},
		{sdk.BuyAnswer{PBuy: 0.5499, Consistent: true}, nil, CodeModelVeto},
		{sdk.BuyAnswer{PBuy: 0.9, Consistent: false}, nil, CodeModelDisagree},
		{sdk.BuyAnswer{PBuy: 0.9, Consistent: false, Tie: true}, nil, CodeModelTie},
		{sdk.BuyAnswer{PBuy: 0.5, Consistent: false, Tie: true}, errors.New("x"), CodeModelFallback},
		{sdk.BuyAnswer{PBuy: 0.9, Consistent: true}, errors.New("x"), CodeModelFallback},
		{sdk.BuyAnswer{PBuy: math.Inf(1), Consistent: true}, nil, CodeModelFallback},
	} {
		if got := Judge(c.a, c.err, 5500); got != c.code {
			t.Errorf("%+v %v: %q, want %q", c.a, c.err, got, c.code)
		}
	}
}
