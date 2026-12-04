package reporter

import (
	"encoding/json"
	"os"
)

// coalescer counts, per grant, the consecutive ticks whose hold has the same reason code and state (hold.v2
// coalesce): the count including this tick, and when the run began. A trade on the grant ends the run. With a path the
// counters persist across restarts in the unit's state directory, written atomically after every change; a counter
// file that cannot be read starts fresh, which only restarts the runs. Worker only.
type coalescer struct {
	path string
	runs map[string]coalesceRun
}

type coalesceRun struct {
	Code    string `json:"code"`
	State   string `json:"state"`
	Count   uint64 `json:"count"`
	SinceAt int64  `json:"sinceAt"`
}

func openCoalescer(path string) *coalescer {
	c := &coalescer{path: path, runs: map[string]coalesceRun{}}
	if path == "" {
		return c
	}
	if b, err := os.ReadFile(path); err == nil {
		var runs map[string]coalesceRun
		if json.Unmarshal(b, &runs) == nil {
			for g, r := range runs {
				if r.Count > 0 {
					c.runs[g] = r
				}
			}
		}
	}
	return c
}

// hold records a hold on grant at checkedAt and returns its run's count and start.
func (c *coalescer) hold(grant, code, state string, checkedAt int64) (uint64, int64) {
	r, ok := c.runs[grant]
	if ok && r.Code == code && r.State == state && checkedAt >= r.SinceAt && r.Count < maxCoalesceCount {
		r.Count++
	} else {
		r = coalesceRun{Code: code, State: state, Count: 1, SinceAt: checkedAt}
	}
	c.runs[grant] = r
	c.save()
	return r.Count, r.SinceAt
}

// reset ends grant's run, after a trade.
func (c *coalescer) reset(grant string) {
	if _, ok := c.runs[grant]; !ok {
		return
	}
	delete(c.runs, grant)
	c.save()
}

func (c *coalescer) save() {
	if c.path == "" {
		return
	}
	if b, err := json.Marshal(c.runs); err == nil {
		_ = WriteFileAtomic(c.path, b, 0o600)
	}
}
