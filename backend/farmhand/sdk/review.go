package sdk

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
)

// A buy review is the one place a Farmhand may consult something outside the snapshot, such as a decision model,
// before it trades. It runs after Evaluate, so Strategy.Decide and the engine stay pure, and it is deliberately
// narrow:
//
//   - it sees only sized buys: the engine never calls a reviewer on a hold or a sell, so a review can never delay a
//     risk-off exit or a trim;
//   - it can only veto the buy or lower its size: it cannot start a trade, change the side, or raise the amount, and
//     a lowered amount still has to clear the minimum trade;
//   - whatever it returns that does not fit those rules, including a panic, holds the buy, so it fails closed for
//     buys only.
//
// A reviewer may also attach a note, a typed reason that changes nothing, such as a decision model's reading in
// shadow, and an audit detail.

// Reviewer checks a sized buy after Evaluate. ReviewBuy may call out, bounded by ctx.
type Reviewer interface {
	Name() string
	ReviewBuy(ctx context.Context, s Snapshot, o Outcome) Review
}

// Review is a reviewer's answer. The zero value passes the buy unchanged.
type Review struct {
	// Veto holds the buy with this reason.
	Veto *Reason
	// CapIn lowers the buy to at most this amount of the stable; it is ignored when it is not lower. CapReason
	// explains it.
	CapIn     *big.Int
	CapReason *Reason
	// Note is a typed reason recorded with the outcome that changes nothing, such as a shadow reading. On a buy that
	// goes ahead it is added to the decision's reasons.
	Note *Reason
	// Detail is recorded in the audit log only, as JSON of at most MaxReviewDetailBytes.
	Detail any
}

// MaxReviewDetailBytes bounds a review's audit detail.
const MaxReviewDetailBytes = 4096

// Review effects in ReviewRecord.
const (
	ReviewPass  = "pass"
	ReviewVeto  = "veto"
	ReviewCap   = "cap"
	ReviewError = "error"
)

// ReviewRecord is the audit record of a review.
type ReviewRecord struct {
	Reviewer string `json:"reviewer"`
	// Effect is pass, veto, cap, or error.
	Effect string          `json:"effect"`
	Veto   *Reason         `json:"veto,omitempty"`
	Cap    *Reason         `json:"cap,omitempty"`
	Note   *Reason         `json:"note,omitempty"`
	Detail json.RawMessage `json:"detail,omitempty"`
}

// DecisionModel is a pinned decision model the runner lends to a reviewer. The SDK never calls it itself, and a
// reviewer gets one only through Spec.Reviewer.
type DecisionModel interface {
	// Model is the pinned model id.
	Model() string
	// AskBuy asks whether a proposed buy should go ahead, given typed facts only.
	AskBuy(ctx context.Context, q BuyQuestion) (BuyAnswer, error)
}

// BuyQuestion is everything a decision model sees about a proposed buy: a code-owned mandate key and typed facts.
// There is no free text: facts are fields, and the runner sends only names from closed sets and whole counts, so no
// headline, note, address, or price reaches the model.
type BuyQuestion struct {
	// Mandate names the code-owned mandate sentence, such as "weathervane".
	Mandate string
	// Facts are the typed facts, in the order the model sees them.
	Facts []Field
}

// Validate checks the mandate key and the facts: only name and count fields, at most MaxReasonFields, unique keys.
func (q BuyQuestion) Validate() error {
	if !specNamePattern.MatchString(q.Mandate) || len(q.Mandate) > 48 {
		return errors.New("invalid mandate key")
	}
	if len(q.Facts) == 0 || len(q.Facts) > MaxReasonFields {
		return fmt.Errorf("a buy question needs 1 to %d facts", MaxReasonFields)
	}
	seen := map[string]bool{}
	for _, f := range q.Facts {
		if err := f.Validate(); err != nil {
			return err
		}
		if f.Kind != KindName && f.Kind != KindCount {
			return fmt.Errorf("fact %s: only names and counts reach a model", f.Key)
		}
		if seen[f.Key] {
			return fmt.Errorf("fact %s repeated", f.Key)
		}
		seen[f.Key] = true
	}
	return nil
}

// BuyAnswer is a decision model's typed reading of a proposed buy.
type BuyAnswer struct {
	// PBuy is the probability that the buy should go ahead, averaged over every way the question was asked.
	PBuy float64 `json:"pBuy"`
	// Consistent is false when the asks disagreed, such as the two option orders picking different answers, or when
	// one ask tied.
	Consistent bool `json:"consistent"`
	// Tie is true when an ask's top options had exactly the same probability, so it picked no answer. Consistent is
	// false too; Tie tells a tie apart from a real disagreement.
	Tie bool `json:"tie,omitempty"`
	// Detail is the model client's audit detail, such as request hashes and per-order probabilities.
	Detail any `json:"detail,omitempty"`
}

// Validate checks PBuy is a probability.
func (a BuyAnswer) Validate() error {
	if math.IsNaN(a.PBuy) || a.PBuy < 0 || a.PBuy > 1 {
		return errors.New("probability out of range")
	}
	return nil
}

// ReviewBuy runs the engine's reviewer, if it has one, on an outcome from Evaluate for the same snapshot. Only a buy
// with an order is reviewed; every other outcome is returned unchanged and the reviewer is not called. The reviewer
// gets its own deep copy of the snapshot and of the outcome. The result can only be the same buy, a smaller buy, or a
// hold.
func (e *Engine) ReviewBuy(ctx context.Context, snap Snapshot, out Outcome) Outcome {
	if e.reviewer == nil || out.Action != ActionBuy || out.Order == nil || out.Order.Side != ActionBuy {
		return out
	}
	snap = snap.Clone()
	snap.Settings = e.Settings()
	snap.FutureSkew = e.opts.FutureSkew
	o := out.clone()
	ctxFields := e.contextFields(snap)
	by := "review:" + e.reviewerName
	rec := &ReviewRecord{Reviewer: e.reviewerName}
	o.Review = rec
	hold := func(r Reason) Outcome {
		r = r.clone()
		o.Action, o.Hold, o.DecidedBy, o.Order = ActionHold, &r, by, nil
		o.Journal = journalLine(e.spec, r, ctxFields)
		o.Context, o.State = cloneFields(ctxFields), e.spec.StateOf(r.Code)
		return o
	}

	view, err := e.view(snap)
	if err != nil {
		rec.Effect = ReviewError
		o.Error = "settings no longer decode"
		return hold(R(CodeConfigError))
	}
	rv, err := callReview(func() Review { return e.reviewer.ReviewBuy(ctx, view, out.clone()) })
	if err != nil {
		rec.Effect = ReviewError
		o.Error = "reviewer " + e.reviewerName + ": " + err.Error()
		return hold(R(CodeStrategyError))
	}
	if rv.Detail != nil {
		if b, err := json.Marshal(rv.Detail); err == nil && len(b) <= MaxReviewDetailBytes {
			rec.Detail = b
		}
	}
	if rv.Note != nil {
		if err := rv.Note.Validate(); err != nil {
			rec.Effect = ReviewError
			o.Error = boundError("review note: " + err.Error())
			return hold(R(CodeInvalidIntent))
		}
		n := rv.Note.clone()
		rec.Note = &n
	}
	if rv.Veto != nil {
		if err := rv.Veto.Validate(); err != nil {
			rec.Effect = ReviewError
			o.Error = boundError("review veto: " + err.Error())
			return hold(R(CodeInvalidIntent))
		}
		v := rv.Veto.clone()
		rec.Effect, rec.Veto = ReviewVeto, &v
		return hold(v)
	}
	rec.Effect = ReviewPass
	if capIn := cloneInt(rv.CapIn); capIn != nil && capIn.Cmp(o.Order.AmountIn) < 0 {
		if capIn.Sign() <= 0 || !e.worthTrading(capIn, snap.Stable) {
			rec.Effect = ReviewCap
			return hold(R(CodeTooSmall))
		}
		o.Order.AmountIn, o.Order.LimitedBy = capIn, by
		rec.Effect = ReviewCap
		if rv.CapReason != nil && rv.CapReason.Validate() == nil {
			c := rv.CapReason.clone()
			rec.Cap = &c
			if len(o.Caps) < MaxReasons {
				o.Caps = append(o.Caps, c)
			}
		}
	}
	if rec.Note != nil && len(o.Reasons) < MaxReasons {
		o.Reasons = append(o.Reasons, rec.Note.clone())
	}
	if len(o.Reasons) > 0 {
		ctxFields = append(ctxFields, Amount("amount", o.Order.AmountIn, snap.Stable.Decimals, snap.Stable.Symbol))
		o.Journal = journalLine(e.spec, o.Reasons[0], ctxFields)
		o.Context = cloneFields(ctxFields)
	}
	return o
}

// HasReviewer reports whether the engine reviews buys.
func (e *Engine) HasReviewer() bool { return e.reviewer != nil }

func callReview(f func() Review) (r Review, err error) {
	defer func() {
		if recover() != nil {
			r, err = Review{}, errPanic
		}
	}()
	return f(), nil
}

// clone deep-copies an outcome.
func (o Outcome) clone() Outcome {
	out := o
	if o.Hold != nil {
		h := o.Hold.clone()
		out.Hold = &h
	}
	if o.Intent != nil {
		in := *o.Intent
		in.AmountIn = cloneInt(in.AmountIn)
		out.Intent = &in
	}
	cloneReasons := func(rs []Reason) []Reason {
		if rs == nil {
			return nil
		}
		c := make([]Reason, len(rs))
		for i, r := range rs {
			c[i] = r.clone()
		}
		return c
	}
	out.Reasons, out.Caps, out.Watch = cloneReasons(o.Reasons), cloneReasons(o.Caps), cloneReasons(o.Watch)
	out.Context = cloneFields(o.Context)
	if o.Order != nil {
		ord := o.Order.clone()
		out.Order = &ord
	}
	out.Signals = append([]SignalState(nil), o.Signals...)
	if o.Review != nil {
		r := *o.Review
		r.Detail = append(json.RawMessage(nil), o.Review.Detail...)
		for _, p := range []**Reason{&r.Veto, &r.Cap, &r.Note} {
			if *p != nil {
				c := (*p).clone()
				*p = &c
			}
		}
		out.Review = &r
	}
	return out
}
