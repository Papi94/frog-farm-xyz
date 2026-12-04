package fleet

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// The hire watcher serves a newly hired vault within seconds of the hire instead of at the next tick.
//
// Every Interval it runs one eth_getLogs for GrantCreated with topic2 = the operator and no address filter, from the
// last block it saw to the chain head, bounded by MaxRange blocks. Each vault seen becomes a pending hire. When
// getLogs fails, that poll diffs the indexer's operator vault list against the last one instead, and getLogs is tried
// again every logsRetryPolls polls.
//
// Pending hires are served on Fleet.Run's goroutine, between ticks and under the fleet lock, with the existing
// serveVault and Trigger "hire" in every journal entry. So a vault is never served by two calls at once, the one
// nonce manager and the operator lock stay the only signers, and each batch of hires is bounded by the tick window as
// a tick is.
//
// A log proves nothing by itself: anyone can emit a GrantCreated naming the operator. A hire is served only when the
// indexer's current settings record for the vault is the hire transaction (or, from the indexer diff, any current
// record) and settings.Verify reaches a verdict on it: the full re-verification against the chain that serveVault
// runs again. The indexer may not have the settings transaction yet at the chain head; Verify needs its record (it
// checks the chain against the record, the history after it, and the indexer's grant IDs), so the hire stays pending
// and is retried on every poll for up to Wait, after which the regular tick serves the vault. A transient Verify
// failure also retries. Unverified settings never trade: serveVault serves the whole vault, and it runs
// settings.Verify again for every Farmhand with current settings, the hired one and any other, holding each one that
// does not verify.
//
// The state file keeps the last block read and the pending hires, so a hire seen before a restart is still served on
// the fast path after it, within the same Wait.

// Journal triggers.
const (
	TriggerTick = "tick"
	TriggerHire = "hire"
)

// Hire watcher defaults.
const (
	DefaultHireWatchInterval = 5 * time.Second
	// DefaultHireLogRange is Hashio's eth_getLogs block range limit.
	DefaultHireLogRange = 1000
	// DefaultHireWait is how long a hire waits for verifiable settings before the regular tick takes over.
	DefaultHireWait = 2 * time.Minute
	// maxPendingHires bounds the hires waiting for settings; logs beyond it are left to the regular tick.
	maxPendingHires = 64
	// logsRetryPolls: after a getLogs failure, getLogs is tried again every this many polls.
	logsRetryPolls = 12
	// hireLogOverlap re-reads this many blocks below the last seen one, for RPC nodes that lag the head they report.
	hireLogOverlap = 3
	hireWatchFile  = "hire-watch.json"
)

// LogSource is the chain access the hire watcher needs. *ethclient.Client satisfies it.
type LogSource interface {
	BlockNumber(ctx context.Context) (uint64, error)
	FilterLogs(ctx context.Context, q ethereum.FilterQuery) ([]types.Log, error)
}

// HireWatch configures the hire watcher.
type HireWatch struct {
	Logs LogSource
	// Interval is the poll interval; zero means DefaultHireWatchInterval.
	Interval time.Duration
	// MaxRange is the most blocks one getLogs covers; zero means DefaultHireLogRange. When the watcher is further
	// behind, it skips to the last MaxRange blocks; the regular tick serves older hires.
	MaxRange uint64
	// Wait bounds how long a hire is retried until its settings verify; zero means DefaultHireWait.
	Wait time.Duration
	// Now is the watcher's clock for Wait; nil means time.Now.
	Now func() time.Time
}

// WatchHires turns on the hire watcher for Run. Call it before Run.
func (f *Fleet) WatchHires(hw HireWatch) error {
	if hw.Logs == nil {
		return errors.New("hire watcher needs a log source")
	}
	if hw.Interval <= 0 {
		hw.Interval = DefaultHireWatchInterval
	}
	if hw.MaxRange == 0 {
		hw.MaxRange = DefaultHireLogRange
	}
	if hw.Wait <= 0 {
		hw.Wait = DefaultHireWait
	}
	if hw.Now == nil {
		hw.Now = time.Now
	}
	w := &hireWatcher{f: f, cfg: hw, path: filepath.Join(f.cfg.StateDir, fmt.Sprint(f.cfg.Chain.ChainID), hireWatchFile),
		pending: map[common.Address]*pendingHire{}, seen: map[hireKey]uint64{}, wake: make(chan struct{}, 1)}
	if err := w.load(); err != nil {
		return err
	}
	f.mu.Lock()
	f.hires = w
	f.mu.Unlock()
	return nil
}

type hireWatcher struct {
	f    *Fleet
	cfg  HireWatch
	path string
	wake chan struct{}

	// saveMu orders state writes, so an older snapshot never replaces a newer one.
	saveMu   sync.Mutex
	mu       sync.Mutex
	last     uint64
	haveLast bool
	pending  map[common.Address]*pendingHire
	// seen keeps the (vault, tx) pairs already queued, by block, for the overlap re-reads.
	seen map[hireKey]uint64
	// known is the operator's vault list from the last tick or indexer poll; nil until one succeeded.
	known    map[common.Address]bool
	fallback bool
	polls    int
}

type hireKey struct {
	vault common.Address
	tx    common.Hash
}

// pendingHire is a vault waiting to be served out of cycle. txs are the hire transactions from GrantCreated logs; a
// hire from the indexer diff has none.
type pendingHire struct {
	vault common.Address
	txs   map[common.Hash]bool
	first time.Time
}

// hireState is the watcher's state file: the last block read and the hires still waiting for verifiable settings,
// so a restart neither re-reads old blocks nor loses a hire it saw but could not serve yet.
type hireState struct {
	ChainID  uint64      `json:"chainId"`
	Operator string      `json:"operator"`
	Block    uint64      `json:"block"`
	Pending  []savedHire `json:"pending,omitempty"`
}

type savedHire struct {
	Vault common.Address `json:"vault"`
	Txs   []common.Hash  `json:"txs,omitempty"`
	First time.Time      `json:"first"`
}

func (w *hireWatcher) load() error {
	b, err := os.ReadFile(w.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("hire watch state: %w", err)
	}
	var s hireState
	if err := json.Unmarshal(b, &s); err != nil {
		return fmt.Errorf("hire watch state %s: %w", w.path, err)
	}
	if s.ChainID != w.f.cfg.Chain.ChainID || !strings.EqualFold(s.Operator, w.f.cfg.Operator.Hex()) {
		return nil
	}
	w.last, w.haveLast = s.Block, true
	for _, h := range s.Pending {
		if len(w.pending) >= maxPendingHires || h.Vault == (common.Address{}) || w.pending[h.Vault] != nil {
			continue
		}
		p := &pendingHire{vault: h.Vault, txs: map[common.Hash]bool{}, first: h.First}
		for _, tx := range h.Txs {
			p.txs[tx] = true
		}
		w.pending[h.Vault] = p
	}
	return nil
}

// persist writes the last seen block and the pending hires atomically. A failure is logged; the watcher keeps its
// state in memory. The caller must not hold w.mu.
func (w *hireWatcher) persist() {
	w.saveMu.Lock()
	defer w.saveMu.Unlock()
	w.mu.Lock()
	st := hireState{ChainID: w.f.cfg.Chain.ChainID, Operator: strings.ToLower(w.f.cfg.Operator.Hex()), Block: w.last}
	for _, p := range w.pending {
		h := savedHire{Vault: p.vault, First: p.first.UTC()}
		for tx := range p.txs {
			h.Txs = append(h.Txs, tx)
		}
		sort.Slice(h.Txs, func(i, j int) bool { return bytes.Compare(h.Txs[i][:], h.Txs[j][:]) < 0 })
		st.Pending = append(st.Pending, h)
	}
	w.mu.Unlock()
	sort.Slice(st.Pending, func(i, j int) bool { return bytes.Compare(st.Pending[i].Vault[:], st.Pending[j].Vault[:]) < 0 })
	b, _ := json.Marshal(st)
	err := os.MkdirAll(filepath.Dir(w.path), 0o700)
	if err == nil {
		tmp := w.path + ".tmp"
		if err = os.WriteFile(tmp, b, 0o600); err == nil {
			err = os.Rename(tmp, w.path)
		}
	}
	if err != nil {
		w.f.cfg.Logger.Error("hire watch: state write failed", "err", w.f.cfg.Redactor.Error(err))
	}
}

// startHireWatch starts the poller when the hire watcher is on. It returns the channel Run serves hires on (nil when
// off) and a stop function that waits for the poller to exit.
func (f *Fleet) startHireWatch(ctx context.Context) (<-chan struct{}, func()) {
	f.mu.Lock()
	w := f.hires
	f.mu.Unlock()
	if w == nil {
		return nil, func() {}
	}
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(w.cfg.Interval)
		defer t.Stop()
		for {
			w.poll(ctx)
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
	f.cfg.Logger.Info("hire watcher on", "operator", f.cfg.Operator.Hex(), "interval", w.cfg.Interval, "maxRange", w.cfg.MaxRange,
		"wait", w.cfg.Wait)
	return w.wake, func() { cancel(); <-done }
}

// poll finds new hires once and wakes Run when any hire is pending, so unverified ones are retried every poll.
func (w *hireWatcher) poll(ctx context.Context) {
	w.mu.Lock()
	w.polls++
	tryLogs := !w.fallback || w.polls%logsRetryPolls == 0
	w.mu.Unlock()
	if ctx.Err() != nil {
		return
	}
	viaLogs := false
	if tryLogs {
		pctx, cancel := context.WithTimeout(ctx, w.f.cfg.DiscoveryTimeout)
		err := w.pollLogs(pctx)
		cancel()
		w.mu.Lock()
		switch {
		case err == nil && w.fallback:
			w.fallback = false
			w.f.cfg.Logger.Info("hire watch: getLogs works again; indexer diff off")
		case err != nil && !w.fallback && ctx.Err() == nil:
			w.fallback = true
			w.f.cfg.Logger.Warn("hire watch: getLogs failed; diffing the indexer's vault list instead",
				"err", w.f.cfg.Redactor.Error(err))
		}
		viaLogs = err == nil
		w.mu.Unlock()
	}
	if !viaLogs && ctx.Err() == nil {
		pctx, cancel := context.WithTimeout(ctx, w.f.cfg.DiscoveryTimeout)
		w.pollIndexer(pctx)
		cancel()
	}
	w.mu.Lock()
	n := len(w.pending)
	w.mu.Unlock()
	if n > 0 {
		select {
		case w.wake <- struct{}{}:
		default:
		}
	}
}

// pollLogs runs one GrantCreated getLogs for the operator from the last seen block to the head.
func (w *hireWatcher) pollLogs(ctx context.Context) error {
	head, err := w.cfg.Logs.BlockNumber(ctx)
	if err != nil {
		return fmt.Errorf("block number: %w", err)
	}
	w.mu.Lock()
	last, have := w.last, w.haveLast
	w.mu.Unlock()
	if !have {
		// First start: hires before now are the first tick's.
		w.advance(head)
		return nil
	}
	if head <= last {
		return nil
	}
	from := last + 1
	if from > hireLogOverlap {
		from -= hireLogOverlap
	}
	if head-from+1 > w.cfg.MaxRange {
		from = head - w.cfg.MaxRange + 1
		w.f.cfg.Logger.Warn("hire watch: behind the head by more than the log range; older hires wait for the tick",
			"last", last, "head", head, "from", from)
	}
	ev := vault.ABI.Events["GrantCreated"].ID
	op := common.BytesToHash(w.f.cfg.Operator.Bytes())
	logs, err := w.cfg.Logs.FilterLogs(ctx, ethereum.FilterQuery{
		FromBlock: new(big.Int).SetUint64(from), ToBlock: new(big.Int).SetUint64(head),
		Topics: [][]common.Hash{{ev}, nil, {op}},
	})
	if err != nil {
		return fmt.Errorf("getLogs: %w", err)
	}
	now := w.cfg.Now()
	w.mu.Lock()
	for _, l := range logs {
		// The node filtered by topic; check again, so a wrong answer cannot queue another operator's vault.
		if l.Removed || len(l.Topics) < 3 || l.Topics[0] != ev || l.Topics[2] != op || l.Address == (common.Address{}) {
			continue
		}
		k := hireKey{vault: l.Address, tx: l.TxHash}
		if _, dup := w.seen[k]; dup {
			continue
		}
		w.seen[k] = l.BlockNumber
		w.addLocked(l.Address, l.TxHash, now)
	}
	for k, b := range w.seen {
		if b < from {
			delete(w.seen, k)
		}
	}
	w.mu.Unlock()
	w.advance(head)
	return nil
}

func (w *hireWatcher) advance(head uint64) {
	w.mu.Lock()
	changed := !w.haveLast || head > w.last
	if changed {
		w.last, w.haveLast = head, true
	}
	w.mu.Unlock()
	if changed {
		w.persist()
	}
}

// pollIndexer queues the vaults the indexer lists for the operator that the previous list or tick did not have.
func (w *hireWatcher) pollIndexer(ctx context.Context) {
	list, err := w.f.indexer.OperatorVaults(ctx, w.f.cfg.Operator)
	if err != nil {
		w.f.cfg.Logger.Warn("hire watch: indexer vault list unreadable", "err", w.f.cfg.Redactor.Error(err))
		return
	}
	now := w.cfg.Now()
	w.mu.Lock()
	added := false
	if w.known != nil {
		for _, v := range list {
			if !w.known[v] {
				added = w.addLocked(v, common.Hash{}, now) || added
			}
		}
	}
	w.known = map[common.Address]bool{}
	for _, v := range list {
		w.known[v] = true
	}
	w.mu.Unlock()
	if added {
		w.persist()
	}
}

// addLocked queues a hire of v by tx (zero for one from the indexer diff) and reports whether it was queued. w.mu is
// held.
func (w *hireWatcher) addLocked(v common.Address, tx common.Hash, now time.Time) bool {
	p := w.pending[v]
	if p == nil {
		if len(w.pending) >= maxPendingHires {
			w.f.cfg.Logger.Warn("hire watch: too many pending hires; this one waits for the tick", "vault", v.Hex())
			return false
		}
		p = &pendingHire{vault: v, txs: map[common.Hash]bool{}, first: now}
		w.pending[v] = p
		w.f.cfg.Logger.Info("hire watch: hire seen", "vault", v.Hex(), "tx", tx.Hex())
	}
	if tx != (common.Hash{}) {
		p.txs[tx] = true
	}
	return true
}

// ticked takes a tick's report: the vault list seeds the indexer diff, and hires the tick already served on their
// hire's settings are done.
func (f *Fleet) ticked(rep TickReport) {
	f.mu.Lock()
	w := f.hires
	f.mu.Unlock()
	if w == nil || rep.Err != nil {
		return
	}
	w.mu.Lock()
	n := len(w.pending)
	w.known = map[common.Address]bool{}
	for _, v := range rep.Vaults {
		w.known[v.Vault] = true
	}
	for v := range rep.Skipped {
		w.known[v] = true
	}
	for _, vr := range rep.Vaults {
		p := w.pending[vr.Vault]
		if p == nil {
			continue
		}
		for _, u := range vr.Units {
			if u.SettingsTx != "" && u.Status != StatusSkipped && (len(p.txs) == 0 || p.txs[common.HexToHash(u.SettingsTx)]) {
				delete(w.pending, vr.Vault)
				break
			}
		}
	}
	changed := len(w.pending) != n
	w.mu.Unlock()
	if changed {
		w.persist()
	}
}

// serveHires serves every pending hire whose settings are ready, one vault at a time under the fleet lock and within
// one tick window. Hires that are not ready stay pending for the next poll, until Wait has passed.
func (f *Fleet) serveHires(ctx context.Context) []VaultReport {
	f.mu.Lock()
	defer f.mu.Unlock()
	w := f.hires
	if w == nil {
		return nil
	}
	// Copies: the poller keeps adding transactions to the pending hires while these are checked and served.
	w.mu.Lock()
	var hires []pendingHire
	for _, p := range w.pending {
		c := pendingHire{vault: p.vault, first: p.first, txs: make(map[common.Hash]bool, len(p.txs))}
		for tx := range p.txs {
			c.txs[tx] = true
		}
		hires = append(hires, c)
	}
	w.mu.Unlock()
	if len(hires) == 0 {
		return nil
	}
	start := f.cfg.Now()
	deadline := start.Add(f.cfg.Window)
	ctx, cancel := context.WithTimeout(ctx, f.cfg.Window)
	defer cancel()
	f.trigger = TriggerHire
	defer func() { f.trigger = "" }()

	var out []VaultReport
	gasChecked := false
	for _, p := range hires {
		if ctx.Err() != nil || f.cfg.Now().Add(f.cfg.VaultReserve).After(deadline) {
			break
		}
		if w.cfg.Now().Sub(p.first) > w.cfg.Wait {
			w.drop(p.vault)
			f.cfg.Logger.Info("hire watch: settings not verified in time; the regular tick serves the vault", "vault", p.vault.Hex(),
				"wait", w.cfg.Wait)
			continue
		}
		cctx, ccancel := context.WithTimeout(ctx, f.cfg.DiscoveryTimeout)
		ready, why := f.hireReady(cctx, &p)
		ccancel()
		if !ready {
			f.cfg.Logger.Info("hire watch: settings not verifiable yet; retrying", "vault", p.vault.Hex(), "why", f.cfg.Redactor.String(why))
			continue
		}
		if !gasChecked {
			// The gas guard of the last tick may be minutes old.
			gasChecked = true
			gctx, gcancel := context.WithTimeout(ctx, f.cfg.GasTimeout)
			f.gasHold = f.gasGuard(gctx)
			gcancel()
			if f.gasHold != nil {
				f.journalFleet(JournalEntry{Status: StatusHeld, Reason: "buys:" + f.gasHold.Name, Detail: f.gasHold.Detail})
			}
		}
		w.served(p)
		vctx, vcancel := context.WithTimeout(ctx, deadline.Sub(f.cfg.Now()))
		out = append(out, f.serveVault(vctx, p.vault, deadline))
		vcancel()
	}
	return out
}

// served removes the hire transactions p covered. A transaction the poller added since stays pending, so a newer hire
// of the same vault is checked on its own.
func (w *hireWatcher) served(p pendingHire) {
	w.mu.Lock()
	cur, had := w.pending[p.vault]
	if had {
		for tx := range p.txs {
			delete(cur.txs, tx)
		}
		if len(cur.txs) == 0 {
			delete(w.pending, p.vault)
		}
	}
	w.mu.Unlock()
	if had {
		w.persist()
	}
}

func (w *hireWatcher) drop(v common.Address) {
	w.mu.Lock()
	_, had := w.pending[v]
	delete(w.pending, v)
	w.mu.Unlock()
	if had {
		w.persist()
	}
}

// hireReady reports whether p's settings reached a verdict: the indexer's current record for some Farmhand is the
// hire transaction (any current record for a hire from the indexer diff), and settings.Verify on it did not fail
// transiently. A permanent failure is ready too: serveVault journals the typed hold.
func (f *Fleet) hireReady(ctx context.Context, p *pendingHire) (bool, string) {
	vs, err := f.indexer.VaultSettings(ctx, p.vault, 0, 1)
	if err != nil {
		return false, settings.ReasonIndexerUnreachable
	}
	var names []string
	for name, rec := range vs.Current {
		if len(p.txs) == 0 || p.txs[rec.TxHash] {
			names = append(names, name)
		}
	}
	if len(names) == 0 {
		return false, "hire-settings-not-indexed"
	}
	for _, name := range names {
		_, err := settings.Verify(ctx, f.verifier, f.indexer, p.vault, name)
		var ue *settings.UnverifiedError
		if errors.As(err, &ue) && ue.Transient {
			return false, unverifiedReason(err)
		}
	}
	return true, ""
}

// journalTrigger is the trigger journal entries carry: hire while serveHires runs, tick otherwise.
func (f *Fleet) journalTrigger() string {
	if f.trigger != "" {
		return f.trigger
	}
	return TriggerTick
}
