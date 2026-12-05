package store

// Adapter codehash watch (agent-built adapters, BYO scope 7). The vault's adapter flags come from AdapterSet events.
// When an adapter is enabled, the follower's adapter watcher (follow/adapters.go) reads its runtime code at the
// enabling block and stores the codehash (an adapterCode record, so a restart never moves the baseline). It then
// re-reads the code of every watched adapter every few minutes and reports what it saw (ObserveAdapterCode). The
// latest reads are held in memory only. A read that differs from a baseline latches adapter-changed for that baseline
// in an adapterChange record, so the flag survives a restart and stays set even if the code later changes back. Only
// a new baseline clears it: the owner disables the adapter and enables it again.
//
// A baseline is, in order of preference: the codehash of the adapter.enable proposal the enabling AdapterSet executed
// (what the owner approved, confirmed against the chain at ingest); else keccak256 of the code at the enabling block,
// where no code gives keccak256 of empty code, so code deployed later is a change; else, only when the node cannot
// serve that block at all, the code at the first block it can read (codehashBlock says which).
//
// Watched adapters are the ones a vault has enabled and the ones named by open adapter.enable proposals, whose
// baseline is the codehash the agent signed.

import (
	"errors"
	"strconv"

	"github.com/ethereum/go-ethereum/common"
)

// Adapter watch statuses, as proposals.v1 adapterWatch and adapters.v1 serve them.
const (
	AdapterUnchecked = "unchecked"
	AdapterOK        = "ok"
	AdapterChanged   = "adapter-changed"
)

// AdapterWatch is the codehash watch on one proposed adapter: the codehash a change is measured against, the
// latest read, and the status.
type AdapterWatch struct {
	Adapter          string       `json:"adapter"`
	Codehash         *common.Hash `json:"codehash"`
	ObservedCodehash *common.Hash `json:"observedCodehash"`
	CheckedAt        *string      `json:"checkedAt"`
	Status           string       `json:"status"`
}

// AdapterView is one adapters.v1 item: an adapter the vault has enabled.
type AdapterView struct {
	Adapter          string       `json:"adapter"`
	EnabledBlock     uint64       `json:"enabledBlock"`
	EnabledTx        common.Hash  `json:"enabledTx"`
	EnabledAt        string       `json:"enabledAt"`
	Codehash         *common.Hash `json:"codehash"`
	CodehashBlock    *uint64      `json:"codehashBlock"`
	ObservedCodehash *common.Hash `json:"observedCodehash"`
	CheckedAt        *string      `json:"checkedAt"`
	Status           string       `json:"status"`
}

// MaxAdapterItems bounds an adapters.v1 page, as its schema does.
const MaxAdapterItems = 256

// AdaptersPage is the adapters.v1 body.
type AdaptersPage struct {
	ChainID uint64        `json:"chainId"`
	Vault   string        `json:"vault"`
	Items   []AdapterView `json:"items"`
}

// AdapterCode is a recorded codehash: keccak256 of adapter's runtime code at Block, for the enable at EnabledBlock.
type AdapterCode struct {
	Vault        common.Address `json:"vault"`
	Adapter      common.Address `json:"adapter"`
	EnabledBlock uint64         `json:"enabledBlock"`
	Codehash     common.Hash    `json:"codehash"`
	Block        uint64         `json:"block"`
}

// AdapterCodeBatch is one adapterCode record.
type AdapterCodeBatch struct {
	Items []AdapterCode `json:"items"`
}

// AdapterChange is an adapterChange record: a read of the adapter's code, keccak256 Codehash at unix time At, that
// differed from at least one baseline. Applying it latches every enabled entry and adapter.enable proposal of the
// adapter whose baseline differs from Codehash.
type AdapterChange struct {
	Adapter  common.Address `json:"adapter"`
	Codehash common.Hash    `json:"codehash"`
	At       int64          `json:"at"`
}

// AdapterCodeTask is an enabled adapter whose codehash is not recorded yet.
type AdapterCodeTask struct {
	Vault        common.Address
	Adapter      common.Address
	EnabledBlock uint64
}

// adapterEntry is the vault's current flag for one adapter. While enabled, enabledBlock, enabledTx, and enabledAt
// are those of the AdapterSet that enabled it after it was disabled or never set; a repeated enable keeps them.
type adapterEntry struct {
	adapter       common.Address
	enabled       bool
	enabledBlock  uint64
	enabledTx     common.Hash
	enabledAt     uint64
	codehash      *common.Hash
	codehashBlock uint64
	// changed is latched by the first differing read after the baseline; only a new enable clears it.
	changed bool
}

// adapterEvent is one AdapterSet, kept for matching adapter.enable proposals.
type adapterEvent struct {
	adapter common.Address
	enabled bool
	block   uint64
	tx      common.Hash
	at      uint64
}

type vaultAdapters struct {
	entries map[common.Address]*adapterEntry
	order   []common.Address
	events  []adapterEvent
}

// adapterRead is the latest read of an adapter's code, in memory only.
type adapterRead struct {
	codehash common.Hash
	at       int64
}

// onAdapterSet applies an AdapterSet log to the vault's adapter flags. It reports whether the flag changed: an enable
// after a disable or none, or a disable, which starts a new baseline.
func (v *vaultState) onAdapterSet(adapter common.Address, enabled bool, l RawLog) bool {
	a := &v.adapters
	if a.entries == nil {
		a.entries = map[common.Address]*adapterEntry{}
	}
	a.events = append(a.events, adapterEvent{adapter: adapter, enabled: enabled, block: l.Block, tx: l.TxHash, at: l.BlockTime})
	e := a.entries[adapter]
	if e == nil {
		e = &adapterEntry{adapter: adapter}
		a.entries[adapter] = e
		a.order = append(a.order, adapter)
	}
	switch {
	case !enabled:
		changed := e.enabled
		*e = adapterEntry{adapter: adapter}
		return changed
	case !e.enabled:
		*e = adapterEntry{adapter: adapter, enabled: true, enabledBlock: l.Block, enabledTx: l.TxHash, enabledAt: l.BlockTime}
		return true
	}
	return false
}

// AdapterGeneration returns the adapter's baseline generation: it increases whenever any vault enables or disables
// the adapter. A reader takes it before it reads the code and passes it to ObserveAdapterCode, which ignores the read
// when the generation moved meanwhile, so a read started before a disable and re-enable can never latch the new
// baseline.
func (s *Store) AdapterGeneration(adapter common.Address) uint64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.st.adapterGen[adapter]
}

// firstEnable returns the first AdapterSet(adapter, true) after basedOnBlock and no later than expiresAt, or nil.
func (v *vaultState) firstEnable(ps *proposalState) *ProposalExecution {
	want := ps.payload.Adapter
	if want == nil {
		return nil
	}
	for _, ev := range v.adapters.events {
		if ev.adapter == want.Adapter && ev.enabled && ev.block > ps.p.BasedOnBlock && ev.at <= ps.p.ExpiresAt {
			// The owner approved this proposal's code: it is the baseline of the enable it executed, unless one is
			// recorded already.
			if e := v.adapters.entries[want.Adapter]; e != nil && e.enabled && e.enabledBlock == ev.block && e.codehash == nil {
				h := want.Codehash
				e.codehash, e.codehashBlock = &h, ev.block
			}
			return &ProposalExecution{TxHash: ev.tx, Block: ev.block, Time: strconv.FormatUint(ev.at, 10)}
		}
	}
	return nil
}

// applyAdapterCode records the items that still name an enabled adapter's current enable without a codehash, and
// returns them. Items for an enable that was since replaced are skipped, so a replay reproduces the same state.
func (st *state) applyAdapterCode(items []AdapterCode) []AdapterCode {
	var applied []AdapterCode
	for _, it := range items {
		v := st.vaults[it.Vault]
		if v == nil {
			continue
		}
		e := v.adapters.entries[it.Adapter]
		if e == nil || !e.enabled || e.enabledBlock != it.EnabledBlock || e.codehash != nil || it.Block < it.EnabledBlock {
			continue
		}
		h := it.Codehash
		e.codehash, e.codehashBlock = &h, it.Block
		applied = append(applied, it)
	}
	return applied
}

// noteRead keeps the newest read of an adapter's code.
func (st *state) noteRead(adapter common.Address, codehash common.Hash, at int64) {
	if st.adapterReads == nil {
		st.adapterReads = map[common.Address]adapterRead{}
	}
	if prev, ok := st.adapterReads[adapter]; !ok || prev.at <= at {
		st.adapterReads[adapter] = adapterRead{codehash: codehash, at: at}
	}
}

// latchAdapter applies an adapterChange: every enabled entry with a baseline, and every adapter.enable proposal, of
// the adapter whose baseline differs from the read is latched. It returns how many it latched that were not already.
// The record's read is kept as a read too, so after a restart a latched watch still serves the read that latched it.
func (st *state) latchAdapter(c AdapterChange) int {
	st.noteRead(c.Adapter, c.Codehash, c.At)
	n := 0
	for _, va := range st.vaultOrder {
		v := st.vaults[va]
		if e := v.adapters.entries[c.Adapter]; e != nil && e.enabled && e.codehash != nil && *e.codehash != c.Codehash && !e.changed {
			e.changed = true
			n++
		}
		for _, ps := range st.proposals.byVault[va] {
			if a := ps.payload.Adapter; a != nil && a.Adapter == c.Adapter && a.Codehash != c.Codehash && !ps.adapterChanged {
				ps.adapterChanged = true
				n++
			}
		}
	}
	return n
}

func (st *state) applyAdapterChangeRecord(c *AdapterChange) error {
	if c == nil || c.Adapter == (common.Address{}) {
		return errors.New("empty adapterChange record")
	}
	st.latchAdapter(*c)
	return nil
}

func (st *state) applyAdapterCodeRecord(b *AdapterCodeBatch) error {
	if b == nil || len(b.Items) == 0 {
		return errors.New("empty adapterCode record")
	}
	st.applyAdapterCode(b.Items)
	return nil
}

// AdapterCodePending returns up to limit enabled adapters without a recorded codehash, in vault and enable order.
func (s *Store) AdapterCodePending(limit int) []AdapterCodeTask {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []AdapterCodeTask
	for _, va := range s.st.vaultOrder {
		v := s.st.vaults[va]
		for _, a := range v.adapters.order {
			if len(out) >= limit {
				return out
			}
			if e := v.adapters.entries[a]; e.enabled && e.codehash == nil {
				out = append(out, AdapterCodeTask{Vault: va, Adapter: a, EnabledBlock: e.enabledBlock})
			}
		}
	}
	return out
}

// CommitAdapterCode durably records the codehashes that still apply (see applyAdapterCode) and returns how many it
// recorded. It writes nothing when none applies.
func (s *Store) CommitAdapterCode(items []AdapterCode) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// Check against a copy of the entries first, so a failed append leaves the state unchanged.
	var fresh []AdapterCode
	seen := map[[2]common.Address]bool{}
	for _, it := range items {
		v := s.st.vaults[it.Vault]
		if v == nil {
			continue
		}
		e := v.adapters.entries[it.Adapter]
		k := [2]common.Address{it.Vault, it.Adapter}
		if e == nil || !e.enabled || e.enabledBlock != it.EnabledBlock || e.codehash != nil || it.Block < it.EnabledBlock || seen[k] {
			continue
		}
		seen[k] = true
		fresh = append(fresh, it)
	}
	if len(fresh) == 0 {
		return 0, nil
	}
	if err := s.appendLocked(record{Type: recAdapterCode, AdapterCode: &AdapterCodeBatch{Items: fresh}}); err != nil {
		return 0, err
	}
	return len(s.st.applyAdapterCode(fresh)), nil
}

// WatchedAdapters returns every adapter whose code the watcher re-reads, once each: the adapters enabled on any
// vault, then those named by adapter.enable proposals open at now.
func (s *Store) WatchedAdapters(now uint64) []common.Address {
	s.mu.RLock()
	defer s.mu.RUnlock()
	seen := map[common.Address]bool{}
	var out []common.Address
	add := func(a common.Address) {
		if !seen[a] {
			seen[a] = true
			out = append(out, a)
		}
	}
	for _, va := range s.st.vaultOrder {
		v := s.st.vaults[va]
		for _, a := range v.adapters.order {
			if v.adapters.entries[a].enabled {
				add(a)
			}
		}
	}
	for _, va := range s.st.vaultOrder {
		for _, ps := range s.st.proposals.byVault[va] {
			if ps.payload.Adapter != nil && ps.open(now) {
				add(ps.payload.Adapter.Adapter)
			}
		}
	}
	return out
}

// ObserveAdapterCode records keccak256 of adapter's runtime code read at unix time at. The read itself is held in
// memory, and an older read never replaces a newer one. A read that differs from a baseline not latched yet is also
// written as an adapterChange record and latches it; ObserveAdapterCode then reports true.
//
// gen is AdapterGeneration taken before the read started; a read from an older generation is ignored entirely.
func (s *Store) ObserveAdapterCode(adapter common.Address, codehash common.Hash, at int64, gen uint64) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if gen != s.st.adapterGen[adapter] {
		return false, nil
	}
	s.st.noteRead(adapter, codehash, at)
	if !s.st.wouldLatch(adapter, codehash) {
		return false, nil
	}
	c := AdapterChange{Adapter: adapter, Codehash: codehash, At: at}
	if err := s.appendLocked(record{Type: recAdapterChange, AdapterChange: &c}); err != nil {
		return false, err
	}
	return s.st.latchAdapter(c) > 0, nil
}

// wouldLatch reports whether a read of codehash would latch any baseline of adapter.
func (st *state) wouldLatch(adapter common.Address, codehash common.Hash) bool {
	for _, va := range st.vaultOrder {
		v := st.vaults[va]
		if e := v.adapters.entries[adapter]; e != nil && e.enabled && e.codehash != nil && *e.codehash != codehash && !e.changed {
			return true
		}
		for _, ps := range st.proposals.byVault[va] {
			if a := ps.payload.Adapter; a != nil && a.Adapter == adapter && a.Codehash != codehash && !ps.adapterChanged {
				return true
			}
		}
	}
	return false
}

// watch fills the observed half of a watch on adapter against baseline (nil when not recorded yet). latched is the
// baseline's adapter-changed latch, which wins over the latest read.
func (st *state) watch(adapter common.Address, baseline *common.Hash, latched bool) (observed *common.Hash, checkedAt *string, status string) {
	status = AdapterUnchecked
	r, ok := st.adapterReads[adapter]
	if ok {
		h := r.codehash
		at := strconv.FormatInt(r.at, 10)
		observed, checkedAt = &h, &at
	}
	switch {
	case latched:
		status = AdapterChanged
	case baseline != nil && observed != nil:
		status = AdapterOK
		if *baseline != *observed {
			status = AdapterChanged
		}
	}
	return observed, checkedAt, status
}

// adapterWatch is the proposal's watch, or nil when it is not adapter.enable.
func (st *state) adapterWatch(ps *proposalState) *AdapterWatch {
	a := ps.payload.Adapter
	if a == nil {
		return nil
	}
	h := a.Codehash
	w := &AdapterWatch{Adapter: lowerAddr(a.Adapter), Codehash: &h}
	w.ObservedCodehash, w.CheckedAt, w.Status = st.watch(a.Adapter, &h, ps.adapterChanged)
	return w
}

// Adapters returns the adapters vault has enabled, in the order they were first set, or false for an unknown vault.
func (s *Store) Adapters(vault common.Address) (AdaptersPage, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[vault]
	if v == nil {
		return AdaptersPage{}, false
	}
	page := AdaptersPage{ChainID: s.meta.ChainID, Vault: lowerAddr(vault), Items: []AdapterView{}}
	for _, a := range v.adapters.order {
		e := v.adapters.entries[a]
		if !e.enabled || len(page.Items) == MaxAdapterItems {
			continue
		}
		item := AdapterView{
			Adapter: lowerAddr(a), EnabledBlock: e.enabledBlock, EnabledTx: e.enabledTx,
			EnabledAt: strconv.FormatUint(e.enabledAt, 10),
		}
		if e.codehash != nil {
			h, b := *e.codehash, e.codehashBlock
			item.Codehash, item.CodehashBlock = &h, &b
		}
		item.ObservedCodehash, item.CheckedAt, item.Status = s.st.watch(a, item.Codehash, e.changed)
		page.Items = append(page.Items, item)
	}
	return page, true
}

// IsVaultToken reports whether token has a TokenSet on vault.
func (s *Store) IsVaultToken(vault, token common.Address) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[vault]
	return v != nil && v.tokens[token] != nil
}
