package ingest

import (
	"context"
	"log/slog"
	"net/http"
	"sort"
	"sync"
	"time"
)

// PathIngestMetrics serves the outcome counters on the private house ingest listener.
const PathIngestMetrics = "/v1/ingest/metrics"

// Metrics counts ingest outcomes by route, status, and code (Codex I5), including rate-limit, body, and method or
// path refusals. It holds no request content. Every refusal still goes to the log at Debug only; LogEvery writes one
// Info summary per interval instead, so a flood cannot amplify the log.
type Metrics struct {
	mu     sync.Mutex
	counts map[MetricKey]uint64
	logged map[MetricKey]uint64
}

// MetricKey is one counter.
type MetricKey struct {
	Route  string `json:"route"`
	Status string `json:"status"`
	Code   string `json:"code"`
}

// MetricCount is one counter's value.
type MetricCount struct {
	MetricKey
	Count uint64 `json:"count"`
}

// NewMetrics returns empty counters.
func NewMetrics() *Metrics {
	return &Metrics{counts: map[MetricKey]uint64{}, logged: map[MetricKey]uint64{}}
}

func (m *Metrics) record(route string, o outcome) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.counts[MetricKey{Route: route, Status: o.status, Code: o.code}]++
	m.mu.Unlock()
}

// Snapshot returns every counter, sorted.
func (m *Metrics) Snapshot() []MetricCount {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]MetricCount, 0, len(m.counts))
	for k, v := range m.counts {
		out = append(out, MetricCount{MetricKey: k, Count: v})
	}
	sortCounts(out)
	return out
}

func sortCounts(c []MetricCount) {
	sort.Slice(c, func(i, j int) bool {
		a, b := c[i].MetricKey, c[j].MetricKey
		if a.Route != b.Route {
			return a.Route < b.Route
		}
		if a.Status != b.Status {
			return a.Status < b.Status
		}
		return a.Code < b.Code
	})
}

// ServeHTTP serves the counters as JSON.
func (m *Metrics) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"counters": m.Snapshot()})
}

// LogEvery logs the counters that changed in each interval, at Info, until ctx ends.
func (m *Metrics) LogEvery(ctx context.Context, logger *slog.Logger, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			for _, d := range m.delta() {
				logger.Info("ingest outcomes", "route", d.Route, "status", d.Status, "code", d.Code, "count", d.Count)
			}
		}
	}
}

func (m *Metrics) delta() []MetricCount {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []MetricCount
	for k, v := range m.counts {
		if d := v - m.logged[k]; d > 0 {
			out = append(out, MetricCount{MetricKey: k, Count: d})
			m.logged[k] = v
		}
	}
	sortCounts(out)
	return out
}
