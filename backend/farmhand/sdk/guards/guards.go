// Package guards holds reusable SDK guards. Each one only vetoes; none can raise a size. A strategy lists the guards
// it wants in its Parts, with its own reason codes, and declares those codes and their journal templates in its Spec.
package guards

import (
	"context"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// BookReadable vetoes every tick while the book could not be read, so pacing guards never see an empty book by
// mistake.
type BookReadable struct{ Code sdk.Code }

func (g BookReadable) Name() string { return "book" }
func (g BookReadable) Pre(_ context.Context, s sdk.Snapshot) sdk.Check {
	if !s.Book.Readable {
		return sdk.Veto(sdk.R(g.Code))
	}
	return sdk.Pass()
}
func (BookReadable) Post(context.Context, sdk.Snapshot, sdk.Order) sdk.Check { return sdk.Pass() }

// Cooldown vetoes while the last trade on the focus asset and side is less than Every old. The veto carries the wait
// left as "wait" and the time it ends as "next".
//
// By default it vetoes the whole tick before the strategy runs. With OrdersOnly it checks only sized orders on Side,
// after the strategy, so a strategy that also trades the other side, such as a take-profit sale, is not held by it.
type Cooldown struct {
	Side       sdk.Action
	Every      time.Duration
	Code       sdk.Code
	OrdersOnly bool
}

func (g Cooldown) Name() string { return "cooldown" }
func (g Cooldown) Pre(_ context.Context, s sdk.Snapshot) sdk.Check {
	if g.OrdersOnly {
		return sdk.Pass()
	}
	return g.check(s)
}
func (g Cooldown) Post(_ context.Context, s sdk.Snapshot, o sdk.Order) sdk.Check {
	if !g.OrdersOnly || o.Side != g.Side {
		return sdk.Pass()
	}
	return g.check(s)
}

func (g Cooldown) check(s sdk.Snapshot) sdk.Check {
	last, ok := s.Book.Last(s.Asset.Token.Symbol, g.Side)
	if !ok {
		return sdk.Pass()
	}
	next := last.Time.Add(g.Every)
	if s.Now.Before(next) {
		return sdk.Veto(sdk.R(g.Code, sdk.Seconds("every", g.Every), sdk.Seconds("wait", next.Sub(s.Now).Round(time.Minute)), sdk.At("next", next)))
	}
	return sdk.Pass()
}

// DailyLimit vetoes once Max trades on the focus asset and side landed in the last 24 hours. The veto carries the
// count as "count" and the limit as "max". OrdersOnly works as for Cooldown.
type DailyLimit struct {
	Side       sdk.Action
	Max        int
	Code       sdk.Code
	OrdersOnly bool
}

func (g DailyLimit) Name() string { return "daily-limit" }
func (g DailyLimit) Pre(_ context.Context, s sdk.Snapshot) sdk.Check {
	if g.OrdersOnly {
		return sdk.Pass()
	}
	return g.check(s)
}
func (g DailyLimit) Post(_ context.Context, s sdk.Snapshot, o sdk.Order) sdk.Check {
	if !g.OrdersOnly || o.Side != g.Side {
		return sdk.Pass()
	}
	return g.check(s)
}

func (g DailyLimit) check(s sdk.Snapshot) sdk.Check {
	n := s.Book.CountSince(s.Asset.Token.Symbol, g.Side, s.Now.Add(-24*time.Hour))
	if n >= g.Max {
		return sdk.Veto(sdk.R(g.Code, sdk.Count("count", int64(n)), sdk.Count("max", int64(g.Max))))
	}
	return sdk.Pass()
}
