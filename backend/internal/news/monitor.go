package news

import (
	"context"
	"sort"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/signals"
)

// Registered is one item source with whether R25 requires it.
type Registered struct {
	Source   signals.Source[[]Item]
	Required bool
}

// SourceStatus is one source's health in a snapshot.
type SourceStatus struct {
	Source   string    `json:"source"`
	Required bool      `json:"required"`
	OK       bool      `json:"ok"`
	LastOK   time.Time `json:"lastOk,omitzero"`
	// Err is a fixed failure code, never source text.
	Err string `json:"err,omitempty"`
}

// Monitor polls the news sources and keeps the last good reading of each. It runs in one goroutine.
type Monitor struct {
	Sources []Registered
	Storm   signals.Source[Storm]
	Seen    Seen

	last     map[string]signals.Reading[[]Item]
	errs     map[string]string
	storm    *signals.Reading[Storm]
	stormErr string
}

// NewMonitor returns a monitor over the sources.
func NewMonitor(storm signals.Source[Storm], seen Seen, sources ...Registered) *Monitor {
	if seen == nil {
		seen = MemorySeen{}
	}
	return &Monitor{Sources: sources, Storm: storm, Seen: seen, last: map[string]signals.Reading[[]Item]{}, errs: map[string]string{}}
}

// Poll fetches every source once. A failure keeps the previous good reading, which then ages out of health.
func (m *Monitor) Poll(ctx context.Context, now time.Time) {
	for _, r := range m.Sources {
		name := r.Source.Name()
		rd, err := r.Source.Fetch(ctx)
		if err != nil {
			m.errs[name] = "fetch-failed"
			continue
		}
		for i := range rd.Value {
			it := &rd.Value[i]
			if it.FirstSeenAt.IsZero() {
				it.FirstSeenAt = m.Seen.FirstSeen(it.ItemID, now)
			}
		}
		m.last[name], m.errs[name] = rd, ""
	}
	if m.Storm != nil {
		if rd, err := m.Storm.Fetch(ctx); err != nil {
			m.stormErr = "fetch-failed"
		} else {
			m.storm, m.stormErr = &rd, ""
		}
	}
}

// Snapshot is the news state for one tick, typed throughout.
type Snapshot struct {
	AsOf    time.Time      `json:"asOf"`
	Flags   []Flag         `json:"flags"`
	Sources []SourceStatus `json:"sources"`
	// Healthy is R25: every required source polled successfully within PollMaxAge.
	Healthy bool `json:"healthy"`
	// Macro is the event whose quiet window contains AsOf (R20).
	Macro *MacroEvent `json:"macro,omitempty"`
	// SevereScopes lists every scope with an active severe flag, including any beyond the MaxFlags in Flags.
	SevereScopes []Scope `json:"severeScopes,omitempty"`
	// Storm is R24's reading, nil when unknown.
	Storm *Storm `json:"storm,omitempty"`
	// Hashes bind the snapshot to its rulebook.
	TaxonomyHash   string `json:"taxonomyHash"`
	SourceListHash string `json:"sourceListHash"`
	FOMCTableHash  string `json:"fomcTableHash"`
}

// Snapshot builds the snapshot at now from the last good readings.
func (m *Monitor) Snapshot(now time.Time) Snapshot {
	s := Snapshot{AsOf: now, Healthy: true, TaxonomyHash: TaxonomyHash, SourceListHash: SourceListHash, FOMCTableHash: FOMCTableHash}
	var items []Item
	var macro []MacroEvent
	for _, r := range m.Sources {
		name := r.Source.Name()
		st := SourceStatus{Source: name, Required: r.Required, Err: m.errs[name]}
		rd, ok := m.last[name]
		if ok {
			st.LastOK = rd.FetchedAt
			st.OK = !rd.FetchedAt.After(now) && now.Sub(rd.FetchedAt) <= PollMaxAge
		}
		if !st.OK && st.Err == "" {
			st.Err = "stale"
		}
		if !st.OK && r.Required {
			s.Healthy = false
		}
		s.Sources = append(s.Sources, st)
		if !ok {
			continue
		}
		for _, it := range rd.Value {
			switch it.Category {
			case CatMacroScheduled:
				macro = append(macro, MacroEvent{Kind: string(it.Source), At: it.PublishedAt})
			case CatMacroRelease:
				// An official release opens the window after it (an unscheduled statement included).
				macro = append(macro, MacroEvent{Kind: string(it.Source), At: it.PublishedAt})
			default:
				items = append(items, it)
			}
		}
	}
	sort.Slice(s.Sources, func(i, j int) bool { return s.Sources[i].Source < s.Sources[j].Source })
	s.Flags = Flags(items, now)
	seen := map[Scope]bool{}
	for _, it := range items {
		if it.Severity == SevSevere && it.active(now) && !seen[it.Scope] {
			seen[it.Scope] = true
			s.SevereScopes = append(s.SevereScopes, it.Scope)
		}
	}
	sort.Slice(s.SevereScopes, func(i, j int) bool { return s.SevereScopes[i] < s.SevereScopes[j] })
	if e, ok := InQuietWindow(macro, now); ok {
		s.Macro = &e
	}
	if m.storm != nil && m.storm.Fresh(now) {
		st := m.storm.Value
		s.Storm = &st
	}
	return s
}

// Facts are the news inputs of a Farmhand's guide rules for its scope.
type Facts struct {
	// Healthy is R25; SevereFlag is R18 (a severe flag in scope); MacroWindow is R20; Storm is R24, true when the
	// storm reading is unknown (fail closed: it only blocks buys).
	Healthy      bool `json:"healthy"`
	SevereFlag   bool `json:"severe"`
	MacroWindow  bool `json:"macroWindow"`
	Storm        bool `json:"storm"`
	StormUnknown bool `json:"stormUnknown"`
}

// Facts reduces the snapshot to a scope's rule inputs.
func (s Snapshot) Facts(scope []Scope) Facts {
	in := map[Scope]bool{}
	for _, sc := range scope {
		in[sc] = true
	}
	f := Facts{Healthy: s.Healthy, MacroWindow: s.Macro != nil, StormUnknown: s.Storm == nil}
	f.Storm = f.StormUnknown || s.Storm.Storm
	for _, sc := range s.SevereScopes {
		f.SevereFlag = f.SevereFlag || in[sc]
	}
	return f
}
