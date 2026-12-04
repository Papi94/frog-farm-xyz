package sdk

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"time"
)

// Reading is one typed fetch result with its provenance: the source name, the time the data describes, when it was
// fetched, and how long it stays fresh.
type Reading[T any] struct {
	Source    string        `json:"source"`
	At        time.Time     `json:"at"`
	FetchedAt time.Time     `json:"fetchedAt"`
	MaxAge    time.Duration `json:"maxAge"`
	Value     T             `json:"value"`
}

// Fresh reports whether the reading's data is at most MaxAge old at now and not from the future. A reading without a
// time or a max age is never fresh.
func (r Reading[T]) Fresh(now time.Time) bool { return fresh(r.At, r.MaxAge, now) }

// Age is how old the reading's data is at now.
func (r Reading[T]) Age(now time.Time) time.Duration { return now.Sub(r.At) }

func fresh(at time.Time, maxAge time.Duration, now time.Time) bool {
	return !at.IsZero() && maxAge > 0 && !at.After(now) && now.Sub(at) <= maxAge
}

// SignalSource fetches one kind of typed reading. Implementations bound their own time, response size, and parsing,
// and return an error rather than a partial reading. The shape (Name plus Fetch returning a typed Reading) matches the
// Weathervane signal sources, so those can be adapted without changes to their logic.
type SignalSource[T any] interface {
	Name() string
	Fetch(ctx context.Context) (Reading[T], error)
}

// Signal is a Reading with its value type erased, as the runner stores it in a Snapshot. Strategies read it back
// with the typed helper SignalAs.
type Signal struct {
	Source    string        `json:"source"`
	At        time.Time     `json:"at"`
	FetchedAt time.Time     `json:"fetchedAt"`
	MaxAge    time.Duration `json:"maxAge"`
	Value     any           `json:"value"`
}

// Fresh reports whether the signal's data is at most MaxAge old at now.
func (s Signal) Fresh(now time.Time) bool { return fresh(s.At, s.MaxAge, now) }

// AnySource is a SignalSource with its value type erased. Build one with Erase.
type AnySource interface {
	Name() string
	FetchSignal(ctx context.Context) (Signal, error)
}

// Erase wraps a typed source so the runner can hold sources of different value types in one list.
func Erase[T any](s SignalSource[T]) AnySource { return erased[T]{s} }

type erased[T any] struct{ s SignalSource[T] }

func (e erased[T]) Name() string { return e.s.Name() }

func (e erased[T]) FetchSignal(ctx context.Context) (Signal, error) {
	r, err := e.s.Fetch(ctx)
	if err != nil {
		return Signal{}, err
	}
	if r.Source != e.s.Name() {
		return Signal{}, fmt.Errorf("source %q returned a reading named %q", e.s.Name(), r.Source)
	}
	return Signal{Source: r.Source, At: r.At, FetchedAt: r.FetchedAt, MaxAge: r.MaxAge, Value: r.Value}, nil
}

// SignalAs returns the named signal as a typed Reading. It reports false when the signal is absent or holds another
// value type. It does not check freshness; use FreshSignal for that.
func SignalAs[T any](s Snapshot, name string) (Reading[T], bool) {
	sig, ok := s.Signals[name]
	if !ok {
		return Reading[T]{}, false
	}
	v, ok := sig.Value.(T)
	if !ok {
		return Reading[T]{}, false
	}
	return Reading[T]{Source: sig.Source, At: sig.At, FetchedAt: sig.FetchedAt, MaxAge: sig.MaxAge, Value: v}, true
}

// FreshSignal returns the named signal as a typed Reading only when it is present, of type T, and fresh at s.Now.
func FreshSignal[T any](s Snapshot, name string) (Reading[T], bool) {
	r, ok := SignalAs[T](s, name)
	if !ok || !r.Fresh(s.Now) {
		return Reading[T]{}, false
	}
	return r, true
}

// SignalKey names a per-market signal: the role, a slash, and the reference market, such as
// "coinbase.ticker/BTC-USD". Sources the runner builds for a role use this name, and strategies look signals up by it.
func SignalKey(role, market string) string { return role + "/" + market }

// FetchStatus records how one source fetch went, without error text.
type FetchStatus struct {
	Source string `json:"source"`
	OK     bool   `json:"ok"`
	// Category is a fixed failure category: timeout, error, or mismatch.
	Category string `json:"category,omitempty"`
}

// ErrSourceTimeout marks a source that did not answer within the gather timeout.
var ErrSourceTimeout = errors.New("signal source timed out")

// Gather fetches every source concurrently, each bounded by timeout, and returns the readings by source name plus a
// status per source sorted by name. A failed source is simply absent from the map; the engine then treats any
// required signal it should have produced as stale. Error text is not returned, because it can carry URLs.
func Gather(ctx context.Context, sources []AnySource, timeout time.Duration) (map[string]Signal, []FetchStatus) {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	out := make(map[string]Signal, len(sources))
	status := make([]FetchStatus, 0, len(sources))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, src := range sources {
		wg.Add(1)
		go func(src AnySource) {
			defer wg.Done()
			cctx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			sig, err := src.FetchSignal(cctx)
			st := FetchStatus{Source: src.Name(), OK: err == nil}
			switch {
			case err == nil:
			case errors.Is(err, context.DeadlineExceeded) || errors.Is(cctx.Err(), context.DeadlineExceeded):
				st.Category = "timeout"
			default:
				st.Category = "error"
			}
			mu.Lock()
			defer mu.Unlock()
			if err == nil {
				if _, dup := out[sig.Source]; dup {
					st.OK, st.Category = false, "mismatch"
				} else {
					out[sig.Source] = sig
				}
			}
			status = append(status, st)
		}(src)
	}
	wg.Wait()
	sort.Slice(status, func(i, j int) bool { return status[i].Source < status[j].Source })
	return out, status
}
