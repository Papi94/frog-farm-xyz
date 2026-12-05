package store

// The heartbeat and the grouped activity feed (PLAN 2.7). Both are built on read from the plan index, the chain
// facts, and the stored reports. They hold codes and numbers only: addresses and hashes are lowercase hex, and
// amounts and times are decimal strings, as schemas/indexer/{heartbeat,activity}.v1.schema.json require.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"math/big"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Limits from the read schemas.
const (
	maxHeartbeatReports = 64 // heartbeat.v1 bounds both reports and invalidatedGrants at 64.
	maxRawEvents        = 64
	maxTradeReports     = 8
	maxItemGrants       = 32
	// ActivityDefaultLimit and ActivityMaxLimit bound ?limit on /activity.
	ActivityDefaultLimit = 30
	ActivityMaxLimit     = 100
	// MaxVaultEvents bounds the decoded vault events kept per vault for hire, stop, settings-update, and owner-call
	// items. Past it the oldest transactions' events are dropped, so those items leave the feed; plans, grants,
	// trades, and reports are unaffected because they come from the base state.
	MaxVaultEvents = 20_000
	// MaxActivityItems bounds a vault's feed: only the newest items are served and cached.
	MaxActivityItems = 10_000
)

// feedCache holds each vault's built and sorted activity feed with the change counters it was built at. A request
// reuses the feed until the vault changes or the plan configuration does, so /activity costs one page copy, not a
// rebuild of the vault's history.
type feedCache struct {
	mu    sync.Mutex
	feeds map[common.Address]*cachedFeed
}

type cachedFeed struct {
	gen, cfgGen uint64
	items       []activityItem
}

// txEvent is one decoded vault event, kept per vault in chain order for the activity feed.
type txEvent struct {
	Name      string
	Block     uint64
	BlockTime uint64
	TxHash    common.Hash
	LogIndex  uint
	Args      map[string]any
}

func lowerHex(b []byte) string { return hexutil.Encode(b) }

func lowerAddr(a common.Address) string { return strings.ToLower(a.Hex()) }

// argValue flattens a decoded ABI value to the raw event args form: a string, a boolean, or a string array.
func argValue(v any) (any, bool) {
	switch x := v.(type) {
	case common.Address:
		return lowerAddr(x), true
	case *big.Int:
		return x.String(), true
	case bool:
		return x, true
	case uint8:
		return strconv.FormatUint(uint64(x), 10), true
	case uint16:
		return strconv.FormatUint(uint64(x), 10), true
	case uint32:
		return strconv.FormatUint(uint64(x), 10), true
	case uint64:
		return strconv.FormatUint(x, 10), true
	case [32]byte:
		return lowerHex(x[:]), true
	case [4]byte:
		return lowerHex(x[:]), true
	case [][32]byte:
		if len(x) > 64 {
			return nil, false
		}
		out := make([]string, len(x))
		for i, h := range x {
			out[i] = lowerHex(h[:])
		}
		return out, true
	}
	return nil, false
}

// onVaultLog records a vault event that the base state applied without error.
func (ix *planIndex) onVaultLog(v common.Address, name string, l RawLog) {
	ev, ok := vault.ABI.Events[name]
	if !ok {
		return
	}
	args := map[string]any{}
	topic := 1
	var vals []any
	if nonIndexed := ev.Inputs.NonIndexed(); len(nonIndexed) > 0 {
		var err error
		if vals, err = nonIndexed.Unpack(l.Data); err != nil {
			return
		}
	}
	vi := 0
	for _, in := range ev.Inputs {
		var val any
		if in.Indexed {
			if topic >= len(l.Topics) {
				return
			}
			t := l.Topics[topic]
			topic++
			switch in.Type.String() {
			case "address":
				val = lowerAddr(common.BytesToAddress(t[12:]))
			case "uint256":
				val = new(big.Int).SetBytes(t[:]).String()
			default:
				val = lowerHex(t[:])
			}
		} else {
			if vi >= len(vals) {
				return
			}
			var good bool
			if val, good = argValue(vals[vi]); !good {
				return
			}
			vi++
		}
		args[in.Name] = val
	}
	if ix.txEvents == nil {
		ix.txEvents = map[common.Address][]txEvent{}
	}
	ix.bump(v)
	evs := append(ix.txEvents[v], txEvent{Name: name, Block: l.Block, BlockTime: l.BlockTime, TxHash: l.TxHash,
		LogIndex: l.Index, Args: args})
	if len(evs) > MaxVaultEvents {
		// Drop the oldest quarter, rounded up to a transaction boundary, into a new array so the memory is freed.
		drop := len(evs) / 4
		for drop < len(evs)-1 && evs[drop].TxHash == evs[drop-1].TxHash && evs[drop].Block == evs[drop-1].Block {
			drop++
		}
		evs = append([]txEvent(nil), evs[drop:]...)
	}
	ix.txEvents[v] = evs
}

// HeartbeatLiveness is the liveness object of heartbeat.v1.
type HeartbeatLiveness struct {
	Status      string  `json:"status"`
	LastCheckAt *string `json:"lastCheckAt"`
	NextCheckAt *string `json:"nextCheckAt"`
}

// HeartbeatExecution is the latestExecution object of heartbeat.v1.
type HeartbeatExecution struct {
	GrantID      string `json:"grantId"`
	TxHash       string `json:"txHash"`
	Block        uint64 `json:"block"`
	BlockTime    string `json:"blockTime"`
	TokenIn      string `json:"tokenIn"`
	TokenOut     string `json:"tokenOut"`
	AmountIn     string `json:"amountIn"`
	AmountOut    string `json:"amountOut"`
	MinAmountOut string `json:"minAmountOut"`
}

// Heartbeat is the body of GET /v1/vaults/{vault}/heartbeat (heartbeat.v1).
type Heartbeat struct {
	ChainID           uint64              `json:"chainId"`
	Vault             string              `json:"vault"`
	PlanID            *string             `json:"planId"`
	PlanKind          *string             `json:"planKind"`
	SettingsStatus    *string             `json:"settingsStatus"`
	SettingsInvalid   *string             `json:"settingsInvalidCode"`
	SettingsHash      *string             `json:"settingsHash"`
	IndexedBlock      uint64              `json:"indexedBlock"`
	Liveness          *HeartbeatLiveness  `json:"liveness"`
	Reports           []ReportRecord      `json:"reports"`
	LatestExecution   *HeartbeatExecution `json:"latestExecution"`
	InvalidatedGrants []string            `json:"invalidatedGrants,omitempty"`
}

func u64s(n uint64) string { return strconv.FormatUint(n, 10) }

// strPtr is nil for the empty string, which the plan model uses for an absent code.
func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func hashPtr(h *common.Hash) *string {
	if h == nil {
		return nil
	}
	s := lowerHex(h[:])
	return &s
}

func livenessView(l Liveness) *HeartbeatLiveness {
	out := &HeartbeatLiveness{Status: l.Status}
	if l.LastCheckAt != nil {
		s := u64s(*l.LastCheckAt)
		out.LastCheckAt = &s
	}
	if l.NextCheckAt != nil {
		s := u64s(*l.NextCheckAt)
		out.NextCheckAt = &s
	}
	return out
}

type newestRecord struct {
	grantID string
	rec     ReportRecord
}

// Heartbeat returns the vault's heartbeat at now (unix seconds), or false for an unknown vault.
func (s *Store) Heartbeat(vaultAddr common.Address, now uint64) (Heartbeat, bool) {
	s.mu.RLock()
	v := s.st.vaults[vaultAddr]
	if v == nil {
		s.mu.RUnlock()
		return Heartbeat{}, false
	}
	hb := Heartbeat{ChainID: s.meta.ChainID, Vault: lowerAddr(vaultAddr), Reports: []ReportRecord{}}
	if s.st.cursor != nil {
		hb.IndexedBlock = s.st.cursor.Block
	}
	in := s.planInputLocked(v, now)
	balances := s.planCfg.Balances
	// The newest report per grant and the newest execution per grant, for every grant; filtered to the plan below.
	newest := map[string]*Report{}
	for _, id := range v.grantOrder {
		g := v.grants[id]
		if st := s.st.streams[StreamKey{Vault: v.Address, GrantID: id, Operator: g.Operator}]; st != nil && len(st.reports) > 0 {
			newest[id] = st.reports[len(st.reports)-1]
		}
	}
	lastExec := map[string]Execution{}
	for _, e := range v.executions {
		lastExec[e.GrantID] = e
	}
	s.mu.RUnlock()

	fillBalances(&in, vaultAddr, balances)
	plans := EvaluatePlans(in)
	p := plans.Current
	if p == nil {
		return hb, true
	}
	id := lowerHex(p.PlanID[:])
	hb.PlanID, hb.SettingsHash, hb.Liveness = &id, hashPtr(p.SettingsHash), livenessView(p.Liveness)
	hb.PlanKind, hb.SettingsStatus, hb.SettingsInvalid = strPtr(p.Kind), strPtr(p.SettingsStatus), strPtr(p.SettingsInvalidCode)
	var recs []*Report
	var latest *Execution
	for _, g := range p.Grants {
		if g.Invalidated && len(hb.InvalidatedGrants) < maxHeartbeatReports {
			hb.InvalidatedGrants = append(hb.InvalidatedGrants, g.GrantID)
		}
		if r := newest[g.GrantID]; r != nil {
			recs = append(recs, r)
		}
		if e, ok := lastExec[g.GrantID]; ok && (latest == nil || e.Block > latest.Block ||
			(e.Block == latest.Block && e.LogIndex > latest.LogIndex)) {
			e := e
			latest = &e
		}
	}
	sort.SliceStable(recs, func(i, j int) bool {
		a, b := recs[i], recs[j]
		if a.Record.ReceivedAt != b.Record.ReceivedAt {
			return a.Record.ReceivedAt > b.Record.ReceivedAt
		}
		return a.Parsed.Sequence > b.Parsed.Sequence
	})
	for _, r := range recs {
		if len(hb.Reports) == maxHeartbeatReports {
			break
		}
		hb.Reports = append(hb.Reports, r.Record)
	}
	if latest != nil {
		hb.LatestExecution = &HeartbeatExecution{
			GrantID: latest.GrantID, TxHash: lowerHex(latest.TxHash[:]), Block: latest.Block,
			BlockTime: u64s(latest.BlockTime), TokenIn: lowerAddr(latest.TokenIn), TokenOut: lowerAddr(latest.TokenOut),
			AmountIn: latest.AmountIn, AmountOut: latest.AmountOut, MinAmountOut: latest.MinAmountOut,
		}
	}
	return hb, true
}

// Activity items (activity.v1). Each carries its sort time; items are served newest first.

// ActivityChecks is a run of identical holds on one grant.
type ActivityChecks struct {
	ID         string       `json:"id"`
	Kind       string       `json:"kind"`
	From       string       `json:"from"`
	To         string       `json:"to"`
	Count      string       `json:"count"`
	GrantID    string       `json:"grantId"`
	ReasonCode string       `json:"reasonCode"`
	State      *string      `json:"state"`
	Latest     ReportRecord `json:"latest"`
}

// ActivityTrade is one Executed event with its decision and execution-context records.
type ActivityTrade struct {
	ID           string         `json:"id"`
	Kind         string         `json:"kind"`
	Time         string         `json:"time"`
	Block        uint64         `json:"block"`
	TxHash       string         `json:"txHash"`
	GrantID      string         `json:"grantId"`
	Side         string         `json:"side"`
	TokenIn      string         `json:"tokenIn"`
	TokenOut     string         `json:"tokenOut"`
	AmountIn     string         `json:"amountIn"`
	AmountOut    string         `json:"amountOut"`
	MinAmountOut string         `json:"minAmountOut"`
	Reports      []ReportRecord `json:"reports"`
}

// ActivityRawEvent is a decoded vault event of a hire transaction.
type ActivityRawEvent struct {
	Event    string         `json:"event"`
	LogIndex uint           `json:"logIndex"`
	Args     map[string]any `json:"args"`
}

// ActivityHire is a plan's hire transaction.
type ActivityHire struct {
	ID             string             `json:"id"`
	Kind           string             `json:"kind"`
	Time           string             `json:"time"`
	Block          uint64             `json:"block"`
	TxHash         string             `json:"txHash"`
	PlanID         string             `json:"planId"`
	PlanKind       string             `json:"planKind"`
	Farmhand       *string            `json:"farmhand"`
	SettingsStatus *string            `json:"settingsStatus"`
	SettingsCode   *string            `json:"settingsInvalidCode"`
	ReplacedPlanID *string            `json:"replacedPlanId"`
	Grants         []string           `json:"grants"`
	SettingsHash   *string            `json:"settingsHash"`
	Raw            []ActivityRawEvent `json:"raw"`
}

// ActivityStop is a transaction that revoked plan grants without hiring.
type ActivityStop struct {
	ID      string   `json:"id"`
	Kind    string   `json:"kind"`
	Time    string   `json:"time"`
	Block   uint64   `json:"block"`
	TxHash  string   `json:"txHash"`
	PlanID  string   `json:"planId"`
	Grants  []string `json:"grants"`
	Partial bool     `json:"partial"`
}

// ActivityInvalidation describes the grants first cancelled by a token protection change in this transaction.
type ActivityInvalidation struct {
	ID         string   `json:"id"`
	Kind       string   `json:"kind"`
	Time       string   `json:"time"`
	Block      uint64   `json:"block"`
	TxHash     string   `json:"txHash"`
	Grants     []string `json:"grants"`
	GrantCount uint64   `json:"grantCount"`
}

// ActivitySettingsUpdate is a valid settings-only transaction for the plan's Farmhand.
type ActivitySettingsUpdate struct {
	ID           string `json:"id"`
	Kind         string `json:"kind"`
	Time         string `json:"time"`
	Block        uint64 `json:"block"`
	TxHash       string `json:"txHash"`
	PlanID       string `json:"planId"`
	SettingsHash string `json:"settingsHash"`
}

// ActivityOwnerCall is an OwnerCallExecuted event.
type ActivityOwnerCall struct {
	ID       string `json:"id"`
	Kind     string `json:"kind"`
	Time     string `json:"time"`
	Block    uint64 `json:"block"`
	TxHash   string `json:"txHash"`
	Target   string `json:"target"`
	Selector string `json:"selector"`
}

// ActivityPage is the body of GET /v1/vaults/{vault}/activity (activity.v1).
type ActivityPage struct {
	ChainID    uint64  `json:"chainId"`
	Vault      string  `json:"vault"`
	Items      []any   `json:"items"`
	NextCursor *string `json:"nextCursor"`
}

// activityItem is an item with its position in the feed: newest first by time, then by a hash of the id. The tie
// break is arbitrary but fixed, so a cursor (time and key of the last item served) pages without gaps or repeats.
type activityItem struct {
	time uint64
	key  string
	// tx groups chain items for the id suffix; logIndex makes a second item of one transaction unique.
	tx       common.Hash
	logIndex uint
	primary  bool
	item     any
	setID    func(string)
}

func itemKey(id string) string {
	sum := sha256.Sum256([]byte(id))
	return hex.EncodeToString(sum[:12])
}

// ErrBadCursor is returned by Activity for a cursor it did not issue.
var ErrBadCursor = errors.New("store: bad activity cursor")

var cursorRe = regexp.MustCompile(`^(0|[1-9][0-9]{0,12})_([0-9a-f]{24})$`)

// Activity returns one page of the vault's grouped activity, newest first. cursor is empty for the first page.
// It returns false for an unknown vault.
func (s *Store) Activity(vaultAddr common.Address, cursor string, limit int) (ActivityPage, bool, error) {
	var curTime uint64
	var curKey string
	if cursor != "" {
		m := cursorRe.FindStringSubmatch(cursor)
		if m == nil {
			return ActivityPage{}, false, ErrBadCursor
		}
		curTime, _ = strconv.ParseUint(m[1], 10, 64)
		curKey = m[2]
	}
	if limit < 1 || limit > ActivityMaxLimit {
		limit = ActivityDefaultLimit
	}
	items, found := s.feed(vaultAddr)
	if !found {
		return ActivityPage{}, false, nil
	}
	page := ActivityPage{ChainID: s.meta.ChainID, Vault: lowerAddr(vaultAddr), Items: []any{}}
	start := 0
	if cursor != "" {
		start = sort.Search(len(items), func(i int) bool {
			return items[i].time < curTime || (items[i].time == curTime && items[i].key < curKey)
		})
	}
	end := min(len(items), start+limit)
	for _, it := range items[start:end] {
		page.Items = append(page.Items, it.item)
	}
	if end < len(items) && end > start {
		last := items[end-1]
		c := u64s(last.time) + "_" + last.key
		page.NextCursor = &c
	}
	return page, true, nil
}

// feed returns the vault's sorted feed from the cache, or builds it when the vault or the configuration changed
// since. Only the snapshot is taken under the store's read lock: the items are built, keyed, and sorted after it is
// released, so a rebuild never holds up the follower's writes.
func (s *Store) feed(vaultAddr common.Address) ([]activityItem, bool) {
	s.mu.RLock()
	v := s.st.vaults[vaultAddr]
	if v == nil {
		s.mu.RUnlock()
		return nil, false
	}
	gen, cfgGen := s.st.plan.gen[vaultAddr], s.planCfgGen
	s.feeds.mu.Lock()
	if f := s.feeds.feeds[vaultAddr]; f != nil && f.gen == gen && f.cfgGen == cfgGen {
		s.feeds.mu.Unlock()
		s.mu.RUnlock()
		return f.items, true
	}
	s.feeds.mu.Unlock()
	snap := s.activitySnapshotLocked(v)
	s.mu.RUnlock()

	items := snap.build()
	sort.Slice(items, func(i, j int) bool {
		if items[i].time != items[j].time {
			return items[i].time > items[j].time
		}
		return items[i].key > items[j].key
	})
	if len(items) > MaxActivityItems {
		items = append([]activityItem(nil), items[:MaxActivityItems]...)
	}
	s.feeds.mu.Lock()
	if s.feeds.feeds == nil {
		s.feeds.feeds = map[common.Address]*cachedFeed{}
	}
	// A slower build of an older snapshot never replaces a newer feed.
	if f := s.feeds.feeds[vaultAddr]; f == nil || (f.gen <= gen && f.cfgGen <= cfgGen) {
		s.feeds.feeds[vaultAddr] = &cachedFeed{gen: gen, cfgGen: cfgGen, items: items}
	}
	s.feeds.mu.Unlock()
	return items, true
}

// activitySnapshot is what the feed needs from the store, copied under the read lock. Reports, events, settings
// records, and executions are immutable once applied, so the snapshot holds them by value or pointer.
type activitySnapshot struct {
	in       PlanInput
	events   []txEvent
	settings []settings.Record
	trades   []tradeSnap
	streams  []streamSnap
}

type tradeSnap struct {
	Execution
	reports []ReportRecord
}

type streamSnap struct {
	grantID string
	reports []snapReport
}

type snapReport struct {
	r    *Report
	info reportInfo
}

func (s *Store) activitySnapshotLocked(v *vaultState) *activitySnapshot {
	snap := &activitySnapshot{
		in:       s.planInputLocked(v, 0),
		events:   s.st.plan.txEvents[v.Address],
		settings: v.settings.history[:len(v.settings.history):len(v.settings.history)],
	}
	for _, e := range v.executions {
		t := tradeSnap{Execution: e}
		if st := s.st.streams[StreamKey{Vault: v.Address, GrantID: e.GrantID, Operator: e.Operator}]; st != nil {
			for _, key := range st.contexts[e.TxHash] {
				ctx := st.bySeq[key]
				if ctx == nil {
					continue
				}
				if ds := s.st.plan.info[ctx].DecisionSequence; ds != 0 {
					// The decision is in the same authorization epoch as its execution context.
					if d := st.bySeq[SeqKey{Epoch: key.Epoch, Sequence: ds}]; d != nil && d.Parsed.Kind == report.KindDecision && len(t.reports) < maxTradeReports {
						t.reports = append(t.reports, d.Record)
					}
				}
				if len(t.reports) < maxTradeReports {
					t.reports = append(t.reports, ctx.Record)
				}
			}
		}
		snap.trades = append(snap.trades, t)
	}
	for _, id := range v.grantOrder {
		for _, k := range s.st.grantStreams[grantRef{v.Address, id}] {
			st := s.st.streams[k]
			ss := streamSnap{grantID: id, reports: make([]snapReport, len(st.reports))}
			for i, r := range st.reports {
				ss.reports[i] = snapReport{r: r, info: s.st.plan.info[r]}
			}
			snap.streams = append(snap.streams, ss)
		}
	}
	return snap
}

// revokedBy reports whether g was revoked before block, or by the transaction tx itself.
func revokedBy(g PlanGrant, block uint64, tx common.Hash) bool {
	return g.Revoked && (g.RevokedBlock < block || (g.RevokedTx != nil && *g.RevokedTx == tx))
}

func (snap *activitySnapshot) build() []activityItem {
	plans := groupPlans(&snap.in)
	planOf := map[string]*Plan{}
	for _, p := range plans {
		for _, g := range p.Grants {
			planOf[g.GrantID] = p
		}
	}
	var items []activityItem
	add := func(it activityItem) { items = append(items, it) }

	invalidations := map[common.Hash][]string{}
	for _, g := range snap.in.Grants {
		if g.Invalidated && g.RevokedTx != nil {
			invalidations[*g.RevokedTx] = append(invalidations[*g.RevokedTx], g.GrantID)
		}
	}

	// Chain items, grouped by transaction.
	events := snap.events
	settingsByTx := map[common.Hash]settings.Record{}
	for _, rec := range snap.settings {
		settingsByTx[rec.TxHash] = rec
	}
	for i := 0; i < len(events); {
		j := i
		for j < len(events) && events[j].TxHash == events[i].TxHash && events[j].Block == events[i].Block {
			j++
		}
		tx := events[i:j]
		i = j
		e0 := tx[0]
		txHash := lowerHex(e0.TxHash[:])
		base := struct {
			time  string
			block uint64
		}{u64s(e0.BlockTime), e0.Block}
		var created, revoked []string
		hasAdapterSet := false
		for _, e := range tx {
			switch e.Name {
			case evGrantCreated:
				created = append(created, e.Args["grantId"].(string))
			case evGrantRevoked:
				revoked = append(revoked, e.Args["grantId"].(string))
			case evAdapterSet:
				hasAdapterSet = true
			}
		}
		switch {
		case len(created) > 0:
			p := planOf[created[0]]
			if p == nil {
				break
			}
			h := &ActivityHire{ID: "tx:" + txHash, Kind: "hire", Time: base.time, Block: base.block, TxHash: txHash,
				PlanID: lowerHex(p.PlanID[:]), PlanKind: p.Kind, ReplacedPlanID: hashPtr(p.ReplacedPlanID), Grants: []string{},
				Farmhand: strPtr(p.Farmhand), SettingsStatus: strPtr(p.SettingsStatus), SettingsCode: strPtr(p.SettingsInvalidCode),
				SettingsHash: hashPtr(p.HireSettingsHash), Raw: []ActivityRawEvent{}}
			for _, id := range created {
				if len(h.Grants) < maxItemGrants {
					h.Grants = append(h.Grants, id)
				}
			}
			for _, e := range tx {
				if len(h.Raw) < maxRawEvents {
					h.Raw = append(h.Raw, ActivityRawEvent{Event: e.Name, LogIndex: e.LogIndex, Args: e.Args})
				}
			}
			add(activityItem{time: e0.BlockTime, tx: e0.TxHash, primary: true, item: h, setID: func(id string) { h.ID = id }})
		case len(revoked) > 0:
			// One stop item per plan whose grants the transaction revoked, in plan order.
			for _, p := range plans {
				var ids []string
				var logIndex uint
				for _, e := range tx {
					if e.Name != evGrantRevoked {
						continue
					}
					id := e.Args["grantId"].(string)
					if planOf[id] != p {
						continue
					}
					if len(ids) == 0 {
						logIndex = e.LogIndex
					}
					if len(ids) < maxItemGrants {
						ids = append(ids, id)
					}
				}
				if len(ids) == 0 {
					continue
				}
				// partial: a plan grant is still live after this transaction. Revocations come from the grants'
				// own revocation block and transaction, not the event window, which MaxVaultEvents trims.
				partial := false
				for _, g := range p.Grants {
					if !revokedBy(g, e0.Block, e0.TxHash) && g.Expiry > e0.BlockTime {
						partial = true
					}
				}
				st := &ActivityStop{ID: "tx:" + txHash, Kind: "stop", Time: base.time, Block: base.block, TxHash: txHash,
					PlanID: lowerHex(p.PlanID[:]), Grants: ids, Partial: partial}
				add(activityItem{time: e0.BlockTime, tx: e0.TxHash, primary: true, logIndex: logIndex, item: st,
					setID: func(id string) { st.ID = id }})
			}
		case hasAdapterSet:
			rec, ok := settingsByTx[e0.TxHash]
			if !ok || rec.Status != settings.StatusValid || rec.SettingsHash == nil {
				break
			}
			var p *Plan
			for _, q := range plans {
				if q.HiredBlock <= e0.Block && q.Kind == PlanHosted && q.Farmhand == rec.Farmhand {
					p = q
				}
			}
			if p == nil {
				break
			}
			su := &ActivitySettingsUpdate{ID: "tx:" + txHash, Kind: "settings-update", Time: base.time, Block: base.block,
				TxHash: txHash, PlanID: lowerHex(p.PlanID[:]), SettingsHash: lowerHex(rec.SettingsHash[:])}
			add(activityItem{time: e0.BlockTime, tx: e0.TxHash, primary: true, item: su, setID: func(id string) { su.ID = id }})
		}
		for _, e := range tx {
			if e.Name == evTokenProtectionWeakened && len(invalidations[e.TxHash]) != 0 {
				ids := invalidations[e.TxHash]
				cancel := &ActivityInvalidation{ID: "tx:" + txHash, Kind: "permission-invalidated", Time: base.time,
					Block: base.block, TxHash: txHash, Grants: ids[:min(len(ids), maxItemGrants)], GrantCount: uint64(len(ids))}
				add(activityItem{time: e0.BlockTime, tx: e0.TxHash, logIndex: e.LogIndex, item: cancel, setID: func(id string) { cancel.ID = id }})
				break
			}
		}
		for _, e := range tx {
			if e.Name != evOwnerCallExecuted {
				continue
			}
			oc := &ActivityOwnerCall{ID: "tx:" + txHash, Kind: "owner-call", Time: base.time, Block: base.block, TxHash: txHash,
				Target: e.Args["target"].(string), Selector: e.Args["selector"].(string)}
			add(activityItem{time: e0.BlockTime, tx: e0.TxHash, logIndex: e.LogIndex, item: oc, setID: func(id string) { oc.ID = id }})
		}
	}

	// Trades.
	for _, t := range snap.trades {
		e := t.Execution
		txHash := lowerHex(e.TxHash[:])
		side := RoleBuy
		if p := planOf[e.GrantID]; p != nil {
			for _, g := range p.Grants {
				if g.GrantID == e.GrantID {
					side = g.Role
				}
			}
		}
		tr := &ActivityTrade{ID: "tx:" + txHash, Kind: "trade", Time: u64s(e.BlockTime), Block: e.Block, TxHash: txHash,
			GrantID: e.GrantID, Side: side, TokenIn: lowerAddr(e.TokenIn), TokenOut: lowerAddr(e.TokenOut),
			AmountIn: e.AmountIn, AmountOut: e.AmountOut, MinAmountOut: e.MinAmountOut, Reports: []ReportRecord{}}
		tr.Reports = append(tr.Reports, t.reports...)
		add(activityItem{time: e.BlockTime, tx: e.TxHash, logIndex: e.LogIndex, item: tr, setID: func(id string) { tr.ID = id }})
	}

	// A transaction with several items: the hire, stop, or settings item keeps tx:<hash> and the others take
	// tx:<hash>:<logIndex>. Without such an item, the first keeps tx:<hash>.
	byTx := map[common.Hash][]int{}
	for i, it := range items {
		byTx[it.tx] = append(byTx[it.tx], i)
	}
	for _, idx := range byTx {
		if len(idx) < 2 {
			continue
		}
		keep := idx[0]
		for _, i := range idx {
			if items[i].primary {
				keep = i
				break
			}
		}
		for _, i := range idx {
			if i != keep {
				items[i].setID("tx:" + lowerHex(items[i].tx[:]) + ":" + strconv.FormatUint(uint64(items[i].logIndex), 10))
			}
		}
	}

	// Checks: runs of holds with the same (reasonCode, state) on one grant, broken by any other report on it.
	for _, st := range snap.streams {
		var run []snapReport
		flush := func() {
			if len(run) == 0 {
				return
			}
			items = append(items, checksItem(st.grantID, run))
			run = nil
		}
		for _, r := range st.reports {
			if r.r.Parsed.Kind != report.KindHold || r.info.ReasonCode == "" {
				flush()
				continue
			}
			if len(run) > 0 {
				prev := run[0].info
				if prev.ReasonCode != r.info.ReasonCode || prev.State != r.info.State || prev.SchemaVersion != r.info.SchemaVersion {
					flush()
				}
			}
			run = append(run, r)
		}
		flush()
	}

	for i := range items {
		items[i].key = itemKey(itemID(items[i].item))
	}
	return items
}

func itemID(it any) string {
	switch x := it.(type) {
	case *ActivityChecks:
		return x.ID
	case *ActivityTrade:
		return x.ID
	case *ActivityHire:
		return x.ID
	case *ActivityStop:
		return x.ID
	case *ActivitySettingsUpdate:
		return x.ID
	case *ActivityOwnerCall:
		return x.ID
	}
	return ""
}

// checkTime is a hold's check time: checkedAt for v2, the indexer's receipt time for v1, which has none.
func checkTime(r snapReport) uint64 {
	if r.info.CheckedAt != 0 {
		return r.info.CheckedAt
	}
	return uint64(max(r.r.Record.ReceivedAt, 0))
}

func checksItem(grantID string, run []snapReport) activityItem {
	first, last := run[0], run[len(run)-1]
	c := &ActivityChecks{
		ID:   "checks:" + grantID + ":" + u64s(first.r.Parsed.Sequence) + "-" + u64s(last.r.Parsed.Sequence),
		Kind: "checks", From: u64s(checkTime(first)), To: u64s(checkTime(last)), Count: strconv.Itoa(len(run)),
		GrantID: grantID, ReasonCode: last.info.ReasonCode, Latest: last.r.Record,
	}
	if last.info.SchemaVersion == "2" {
		st := last.info.State
		c.State = &st
	}
	return activityItem{time: checkTime(last), item: c, setID: func(id string) { c.ID = id }}
}
