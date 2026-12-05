package sdk

import (
	"context"
	"fmt"
	"strings"
)

// State is what a Farmhand is doing after a tick, as a code. The engine maps a hold's deciding code to a state with
// Spec.States, defaulting to StateWaiting, and a trade to StateBuying or StateSelling. Reports carry it so the app
// can say "waiting", "paused", or "parked" without reading prose.
type State string

const (
	// StateStarting is the indexer's state for a plan with no report yet. The engine never sets it.
	StateStarting State = "starting"
	// StateWaiting: nothing to do yet; the default for a hold.
	StateWaiting State = "waiting"
	// StateHolding: on target, holding what it bought.
	StateHolding State = "holding"
	// StatePaused: a rule pauses trading for a while, such as a cooldown or a news window.
	StatePaused State = "paused"
	// StateParked: stopped until the owner reviews and resumes.
	StateParked State = "parked"
	// StateFinished: the plan's goal is met and the Farmhand buys no more.
	StateFinished State = "finished"
	// StateBuying and StateSelling are a trade's states.
	StateBuying  State = "buying"
	StateSelling State = "selling"
)

// holdState reports whether s is a state a hold may map to.
func holdState(s State) bool {
	switch s {
	case StateWaiting, StateHolding, StatePaused, StateParked, StateFinished:
		return true
	}
	return false
}

// MaxWatch bounds the watch lines of one outcome.
const MaxWatch = 3

// Watcher is optional on a Strategy and on a Guard. Watch says what would make the Farmhand act next, as up to
// MaxWatch typed reasons with the numbers the rule computes, such as the price a dip buy waits for. Like Decide it
// must be a pure function of the snapshot. The engine asks the strategy first, then each guard in order, once the
// tick's inputs passed the permit, oracle, and signal checks, and keeps the first MaxWatch valid lines. A panic or an
// invalid line is dropped: watch lines never change the decision.
type Watcher interface {
	Watch(ctx context.Context, s Snapshot) []Reason
}

// Watch codes every strategy may use without declaring them. Each has a built-in template.
const (
	// CodeWatchDip: a dip buy of amount waits for the price to fall to price, on trigger.
	CodeWatchDip Code = "watch-dip"
	// CodeWatchTakeProfit: a take-profit sale waits for the position to be worth value.
	CodeWatchTakeProfit Code = "watch-take-profit"
	// CodeWatchNews: buying pauses at a time, 4 hours before a scheduled event (the News Gate blackout).
	CodeWatchNews Code = "watch-news"
	// CodeWatchBuyLine and CodeWatchCashLine: a daily close above or below price turns a trend on or off.
	CodeWatchBuyLine  Code = "watch-buy-line"
	CodeWatchCashLine Code = "watch-cash-line"
	// CodeWatchCloseAt: the next daily close is checked at a time.
	CodeWatchCloseAt Code = "watch-close-at"
)

var builtinWatch = map[Code]string{
	CodeWatchDip:        "Buys {amount} if the price falls to {price}.",
	CodeWatchTakeProfit: "Sells to take profit when the position is worth {value}.",
	CodeWatchNews:       "Buying pauses at {at}, 4 hours before {event}.",
	CodeWatchBuyLine:    "Buys after a daily close above {price}.",
	CodeWatchCashLine:   "Moves to cash after a daily close below {price}.",
	CodeWatchCloseAt:    "The next daily close is checked at {at}.",
}

// WatchCodes lists the built-in watch codes.
func WatchCodes() []Code {
	return []Code{CodeWatchDip, CodeWatchTakeProfit, CodeWatchNews, CodeWatchBuyLine, CodeWatchCashLine, CodeWatchCloseAt}
}

// IsWatchCode reports whether c is a built-in watch code.
func IsWatchCode(c Code) bool { _, ok := builtinWatch[c]; return ok }

// Template returns the journal template for a code of the spec: the spec's own, or a built-in engine or watch
// template.
func Template(spec Spec, c Code) (string, bool) {
	if t, ok := spec.Journal[c]; ok {
		return t, true
	}
	if t, ok := builtinJournal[c]; ok {
		return t, true
	}
	t, ok := builtinWatch[c]
	return t, ok
}

// BuiltinTemplate returns the built-in template of an engine code or a watch code.
func BuiltinTemplate(c Code) (string, bool) {
	if t, ok := builtinJournal[c]; ok {
		return t, true
	}
	t, ok := builtinWatch[c]
	return t, ok
}

// Placeholders returns the distinct field keys a valid template names, in order of first use.
func Placeholders(t string) []string {
	keys, err := placeholders(t)
	if err != nil {
		return nil
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		if !seen[k] {
			seen[k] = true
			out = append(out, k)
		}
	}
	return out
}

// StateOf is the state the spec gives a hold decided by code: Spec.States, defaulting to StateWaiting.
func (s Spec) StateOf(c Code) State {
	if st, ok := s.States[c]; ok {
		return st
	}
	return StateWaiting
}

// checkStates validates Spec.States: each code is declared or built in, and each state is a hold state.
func (s Spec) checkStates() error {
	for c, st := range s.States {
		_, builtin := builtinJournal[c]
		if !s.declares(c) && !builtin {
			return fmt.Errorf("%s: state for undeclared code %s", s.Name, c)
		}
		if !holdState(st) {
			return fmt.Errorf("%s: code %s maps to %q, which is not a hold state", s.Name, c, st)
		}
	}
	return nil
}

// watch collects the outcome's watch lines: the strategy's, then each guard's, at most MaxWatch valid ones with
// distinct codes. Each call gets its own fresh snapshot.
func (e *Engine) watch(ctx context.Context, fresh func() Snapshot) []Reason {
	var out []Reason
	seen := map[Code]bool{}
	add := func(rs []Reason) {
		for _, r := range rs {
			if len(out) >= MaxWatch {
				return
			}
			if seen[r.Code] || r.Validate() != nil || !e.watchable(r.Code) {
				continue
			}
			seen[r.Code] = true
			out = append(out, r.clone())
		}
	}
	if w, ok := e.parts.Strategy.(Watcher); ok {
		add(callWatch(func() []Reason { return w.Watch(ctx, fresh()) }))
	}
	for _, g := range e.parts.Guards {
		if w, ok := g.(Watcher); ok {
			add(callWatch(func() []Reason { return w.Watch(ctx, fresh()) }))
		}
	}
	return out
}

// watchable reports whether a watch line's code has a template: a built-in watch code or one the spec declares.
func (e *Engine) watchable(c Code) bool {
	if IsWatchCode(c) {
		return true
	}
	_, ok := e.spec.Journal[c]
	return ok && strings.HasPrefix(string(c), "watch-")
}

func callWatch(f func() []Reason) (rs []Reason) {
	defer func() {
		if recover() != nil {
			rs = nil
		}
	}()
	return f()
}
