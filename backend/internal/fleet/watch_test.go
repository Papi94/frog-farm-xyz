package fleet

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// fakeLogs is a chain head and its GrantCreated logs. Like a careless RPC, it returns every log in the range without
// filtering by topic, so the watcher's own operator check is what keeps other operators out.
type fakeLogs struct {
	mu      sync.Mutex
	head    uint64
	logs    []types.Log
	fail    bool
	queries []ethereum.FilterQuery
}

func (l *fakeLogs) BlockNumber(context.Context) (uint64, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.head, nil
}

func (l *fakeLogs) FilterLogs(_ context.Context, q ethereum.FilterQuery) ([]types.Log, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.queries = append(l.queries, q)
	if l.fail {
		return nil, errors.New("hashio: eth_getLogs without an address is not supported")
	}
	var out []types.Log
	for _, lg := range l.logs {
		if lg.BlockNumber >= q.FromBlock.Uint64() && lg.BlockNumber <= q.ToBlock.Uint64() {
			out = append(out, lg)
		}
	}
	return out, nil
}

// mine adds the GrantCreated logs of hire transaction tx on v at a new head block.
func (l *fakeLogs) mine(v common.Address, tx common.Hash, operator common.Address, ids ...int64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.head++
	for _, id := range ids {
		l.logs = append(l.logs, types.Log{Address: v, BlockNumber: l.head, TxHash: tx, Topics: []common.Hash{
			vault.ABI.Events["GrantCreated"].ID, common.BigToHash(big.NewInt(id)), common.BytesToHash(operator.Bytes()),
			common.BytesToHash(adapter.Bytes())}})
	}
}

// advance mines an empty block.
func (l *fakeLogs) advance() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.head++
}

func (l *fakeLogs) calls() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.queries)
}

// watchIndexer wraps the world's indexer. It can hide a vault's settings, as an indexer that has not reached the hire
// block yet, and it tracks how many fleet reads of a vault's current settings run at once.
type watchIndexer struct {
	Indexer
	mu       sync.Mutex
	hidden   map[common.Address]bool
	reads    map[common.Address]int
	inFlight map[common.Address]int
	maxOver  int
}

func newWatchIndexer(inner Indexer) *watchIndexer {
	return &watchIndexer{Indexer: inner, hidden: map[common.Address]bool{}, reads: map[common.Address]int{}, inFlight: map[common.Address]int{}}
}

func (x *watchIndexer) VaultSettings(ctx context.Context, v common.Address, offset, limit int) (settings.VaultSettings, error) {
	x.mu.Lock()
	x.reads[v]++
	x.inFlight[v]++
	x.maxOver = max(x.maxOver, x.inFlight[v])
	hidden := x.hidden[v]
	x.mu.Unlock()
	defer func() {
		x.mu.Lock()
		x.inFlight[v]--
		x.mu.Unlock()
	}()
	time.Sleep(time.Millisecond)
	vs, err := x.Indexer.VaultSettings(ctx, v, offset, limit)
	if hidden && err == nil {
		vs.Current, vs.History, vs.HistoryTotal, vs.NextOffset = map[string]settings.Record{}, nil, 0, nil
	}
	return vs, err
}

func (x *watchIndexer) hide(v common.Address, on bool) {
	x.mu.Lock()
	defer x.mu.Unlock()
	x.hidden[v] = on
}

func (x *watchIndexer) readsOf(v common.Address) int {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.reads[v]
}

// syncBuffer is a log sink the test can read while the fleet writes.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

type watchRig struct {
	w    *world
	cfg  Config
	idx  *watchIndexer
	logs *fakeLogs
	out  *syncBuffer
	// stops stops each started fleet, in start order.
	stops []func()
}

func newWatchRig(t *testing.T) *watchRig {
	w := newWorld(t)
	w.signals("BTC-USD", btcE8, 6)
	r := &watchRig{w: w, cfg: w.fleetConfig(), idx: newWatchIndexer(w.idx), logs: &fakeLogs{head: 100}, out: &syncBuffer{}}
	r.cfg.Logger = slog.New(slog.NewTextHandler(r.out, nil))
	return r
}

// start builds a fleet with the hire watcher and runs it until the test ends.
func (r *watchRig) start(t *testing.T, interval time.Duration, hw HireWatch) *Fleet {
	t.Helper()
	f, err := New(r.cfg, r.w.c, r.idx, r.w.vchn)
	if err != nil {
		t.Fatal(err)
	}
	hw.Logs = r.logs
	if hw.Interval == 0 {
		hw.Interval = 10 * time.Millisecond
	}
	if err := f.WatchHires(hw); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- f.Run(ctx, interval) }()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			if err := <-done; err != nil {
				t.Error(err)
			}
			f.Close()
		})
	}
	t.Cleanup(stop)
	r.stops = append(r.stops, stop)
	return f
}

// waitFor polls cond for up to 10 seconds.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// journalOf reads v's journal; a missing file or a line still being written reads as nothing yet.
func (r *watchRig) journalOf(v common.Address) []JournalEntry {
	es, err := ReadJournal(r.cfg.StateDir, 296, v)
	if err != nil {
		return nil
	}
	return es
}

func (r *watchRig) hireEntries(v common.Address) []JournalEntry {
	var out []JournalEntry
	for _, e := range r.journalOf(v) {
		if e.Trigger == TriggerHire {
			out = append(out, e)
		}
	}
	return out
}

// polled waits until the watcher has saved a block, so a hire mined afterwards is a new one.
func (r *watchRig) polled(t *testing.T) {
	t.Helper()
	waitFor(t, "the first watcher poll", func() bool {
		_, err := os.Stat(filepath.Join(r.cfg.StateDir, "296", hireWatchFile))
		return err == nil && strings.Contains(r.out.String(), "fleet tick")
	})
}

// A GrantCreated for the operator is served within one poll, between ticks, with trigger hire in the journal, on the
// hire's own verified settings.
func TestHireWatchServesNewHireWithinOnePoll(t *testing.T) {
	r := newWatchRig(t)
	r.start(t, time.Hour, HireWatch{})
	r.polled(t)

	va := vaultAddr(1)
	before := r.logs.calls()
	hireTx := r.w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	r.logs.mine(va, hireTx, r.w.op, 1)
	start := time.Now()
	waitFor(t, "the hire to be served", func() bool { return len(r.hireEntries(va)) > 0 })
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("hire served after %s", took)
	}
	// The head moved once, so exactly one getLogs ran between the hire and its serve.
	if n := r.logs.calls() - before; n != 1 {
		t.Fatalf("%d getLogs calls between the hire and its serve, want 1", n)
	}
	e := r.hireEntries(va)[0]
	if e.SettingsTx != hireTx.Hex() || e.Farmhand != "trench-digger" || e.Asset != lower(tWBTC) {
		t.Fatalf("hire entry %+v, want the hire's own trench-digger settings", e)
	}
	if e.Status != StatusTraded {
		t.Fatalf("hire entry status %q reason %q detail %q, want traded", e.Status, e.Reason, e.Detail)
	}
	q := r.logs.queries[len(r.logs.queries)-1]
	if len(q.Addresses) != 0 || len(q.Topics) != 3 || q.Topics[0][0] != vault.ABI.Events["GrantCreated"].ID || q.Topics[1] != nil ||
		q.Topics[2][0] != common.BytesToHash(r.w.op.Bytes()) {
		t.Fatalf("getLogs query %+v, want GrantCreated with topic2 = the operator and no address", q)
	}
	// The first tick journaled tick; the vault was not hired then, so all of its entries are the hire's.
	for _, e := range r.journalOf(va) {
		if e.Trigger != TriggerHire {
			t.Fatalf("entry %+v, want trigger hire", e)
		}
	}
}

// When getLogs fails, each poll diffs the indexer's operator vault list instead.
func TestHireWatchFallsBackToIndexerDiff(t *testing.T) {
	r := newWatchRig(t)
	r.logs.fail = true
	vOld := vaultAddr(1)
	r.w.hire(vOld, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	r.start(t, time.Hour, HireWatch{})
	r.polled(t)
	r.logs.advance()
	waitFor(t, "the fallback", func() bool { return strings.Contains(r.out.String(), "diffing the indexer") })
	waitFor(t, "the old vault's tick", func() bool { return len(r.journalOf(vOld)) > 0 })

	va := vaultAddr(2)
	r.w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	waitFor(t, "the hire to be served from the indexer diff", func() bool { return len(r.hireEntries(va)) > 0 })
	if e := r.hireEntries(va)[0]; e.Farmhand != "trench-digger" || e.SettingsTx == "" {
		t.Fatalf("hire entry %+v", e)
	}
	// The vault the first tick served is not a new hire.
	if got := r.hireEntries(vOld); len(got) != 0 {
		t.Fatalf("old vault served as a hire: %+v", got)
	}
}

// Ticks and hires never serve one vault at the same time.
func TestHireWatchNeverServesAVaultTwiceAtOnce(t *testing.T) {
	r := newWatchRig(t)
	va := vaultAddr(1)
	tx := r.w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	r.start(t, 40*time.Millisecond, HireWatch{Interval: 2 * time.Millisecond})
	r.polled(t)
	// Re-hire until both a hire serve and at least 6 hires have happened; a tick that serves a hire's settings first
	// makes the hire serve unnecessary, so under load it can take a few rounds.
	deadline := time.Now().Add(20 * time.Second)
	for i := 0; i < 6 || len(r.hireEntries(va)) == 0; i++ {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for a hire serve")
		}
		if i > 0 {
			tx = r.w.hire(va, tdDoc(tWBTC, "10"), buyGrant(int64(i+1), tWBTC))
		}
		r.logs.mine(va, tx, r.w.op, int64(i+1))
		time.Sleep(30 * time.Millisecond)
	}
	ticks := 0
	for _, e := range r.journalOf(va) {
		if e.Trigger == TriggerTick {
			ticks++
		}
	}
	if ticks == 0 {
		t.Fatal("no tick served the vault")
	}
	r.idx.mu.Lock()
	defer r.idx.mu.Unlock()
	if r.idx.maxOver != 1 {
		t.Fatalf("%d concurrent settings reads of one vault, want 1", r.idx.maxOver)
	}
}

// A hire whose settings the indexer has not recorded yet is retried on every poll, never served, and served once the
// settings verify.
func TestHireWatchRetriesUnverifiedSettings(t *testing.T) {
	r := newWatchRig(t)
	r.start(t, time.Hour, HireWatch{})
	r.polled(t)

	va := vaultAddr(1)
	r.idx.hide(va, true)
	hireTx := r.w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	r.logs.mine(va, hireTx, r.w.op, 1)
	waitFor(t, "retries", func() bool { return r.idx.readsOf(va) >= 3 })
	if es := r.journalOf(va); len(es) != 0 {
		t.Fatalf("served before the settings verified: %+v", es)
	}
	if !strings.Contains(r.out.String(), "hire-settings-not-indexed") {
		t.Fatal("no retry logged")
	}
	r.idx.hide(va, false)
	waitFor(t, "the hire to be served", func() bool { return len(r.hireEntries(va)) > 0 })
	if e := r.hireEntries(va)[0]; e.SettingsTx != hireTx.Hex() || e.Status != StatusTraded {
		t.Fatalf("hire entry %+v", e)
	}
}

// A hire whose settings never verify is dropped after Wait and left to the regular tick.
func TestHireWatchGivesUpAfterWait(t *testing.T) {
	r := newWatchRig(t)
	var mu sync.Mutex
	clock := now
	r.start(t, time.Hour, HireWatch{Wait: time.Minute, Now: func() time.Time { mu.Lock(); defer mu.Unlock(); return clock }})
	r.polled(t)
	va := vaultAddr(1)
	r.idx.hide(va, true)
	hireTx := r.w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	r.logs.mine(va, hireTx, r.w.op, 1)
	waitFor(t, "a retry", func() bool { return r.idx.readsOf(va) >= 1 })
	mu.Lock()
	clock = clock.Add(2 * time.Minute)
	mu.Unlock()
	waitFor(t, "the hire to be dropped", func() bool { return strings.Contains(r.out.String(), "not verified in time") })
	r.idx.hide(va, false)
	time.Sleep(50 * time.Millisecond)
	if es := r.journalOf(va); len(es) != 0 {
		t.Fatalf("dropped hire served: %+v", es)
	}
}

// A restart resumes from the saved block, so a hire mined while the fleet was down is still served at once.
func TestHireWatchResumesFromSavedBlock(t *testing.T) {
	r := newWatchRig(t)
	r.start(t, time.Hour, HireWatch{})
	r.polled(t)
	r.stops[0]()

	path := filepath.Join(r.cfg.StateDir, "296", hireWatchFile)
	var st hireState
	if err := json.Unmarshal([]byte(readFile(t, path)), &st); err != nil || st.Block != 100 {
		t.Fatalf("saved state %+v, %v; want block 100", st, err)
	}

	va := vaultAddr(1)
	hireTx := r.w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	r.logs.mine(va, hireTx, r.w.op, 1) // block 101
	r.logs.mine(vaultAddr(9), common.Hash{9}, stranger, 9)
	r.logs.mine(vaultAddr(9), common.Hash{10}, stranger, 10) // head 103

	// The indexer has not recorded the settings yet, so the restart's first tick holds the vault and only the watcher
	// can serve the hire.
	r.idx.hide(va, true)
	before := r.logs.calls()
	r.out = &syncBuffer{}
	r.cfg.Logger = slog.New(slog.NewTextHandler(r.out, nil))
	r.start(t, time.Hour, HireWatch{})
	waitFor(t, "the resumed getLogs", func() bool { return r.logs.calls() > before })
	waitFor(t, "the restart's first tick", func() bool { return strings.Contains(r.out.String(), "fleet tick") })
	r.logs.mu.Lock()
	q := r.logs.queries[before]
	r.logs.mu.Unlock()
	if q.FromBlock.Uint64() != 101-hireLogOverlap || q.ToBlock.Uint64() != 103 {
		t.Fatalf("resumed getLogs %d..%d, want %d..103", q.FromBlock, q.ToBlock, 101-hireLogOverlap)
	}
	r.idx.hide(va, false)
	waitFor(t, "the hire to be served", func() bool { return len(r.hireEntries(va)) > 0 })
	waitFor(t, "the new block to be saved", func() bool {
		var s hireState
		return json.Unmarshal([]byte(readFile(t, path)), &s) == nil && s.Block == 103
	})
}

// A GrantCreated naming another operator is ignored, even when the node returns it.
func TestHireWatchIgnoresOtherOperators(t *testing.T) {
	r := newWatchRig(t)
	r.start(t, time.Hour, HireWatch{})
	r.polled(t)

	vb := vaultAddr(2)
	g := buyGrant(1, tWBTC)
	g.operator = stranger
	tx := r.w.hire(vb, tdDoc(tWBTC, "10"), g)
	r.logs.mine(vb, tx, stranger, 1)
	// A hire for the operator afterwards is served, so the other log was read and passed over.
	va := vaultAddr(1)
	txA := r.w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	r.logs.mine(va, txA, r.w.op, 1)
	waitFor(t, "the operator's hire", func() bool { return len(r.hireEntries(va)) > 0 })
	if es := r.journalOf(vb); len(es) != 0 {
		t.Fatalf("another operator's vault served: %+v", es)
	}
	if strings.Contains(r.out.String(), vb.Hex()) {
		t.Fatal("another operator's vault queued")
	}
}

// A hire serves the whole vault, and serveVault verifies every Farmhand on it: the hired Farmhand trades, while another
// Farmhand whose owner sent a newer invalid settings transaction holds settings-unverified and never trades.
func TestHireWatchHoldsOtherUnverifiedFarmhand(t *testing.T) {
	r := newWatchRig(t)
	r.start(t, time.Hour, HireWatch{})
	r.polled(t)

	va := vaultAddr(1)
	r.w.hire(va, wvDoc(tWETH, "off"), buyGrant(2, tWETH), sellGrant(3, tWETH))
	// A later Weathervane update the indexer records as invalid: the owner meant to change the routine.
	r.w.hire(va, strings.Replace(wvDoc(tWETH, "off"), `"maDays":50`, `"maDays":-1`, 1))
	vs, err := r.w.idx.VaultSettings(context.Background(), va, 0, 50)
	if err != nil {
		t.Fatal(err)
	}
	if last := vs.History[len(vs.History)-1]; last.Status != settings.StatusInvalid || last.Farmhand != "weathervane" {
		t.Fatalf("newest record %+v, want an invalid weathervane update", last)
	}
	hireTx := r.w.hire(va, tdDoc(tWBTC, "10"), buyGrant(4, tWBTC))
	r.logs.mine(va, hireTx, r.w.op, 4)

	waitFor(t, "both Farmhands to be served", func() bool {
		got := map[string]bool{}
		for _, e := range r.hireEntries(va) {
			got[e.Farmhand] = true
		}
		return got["trench-digger"] && got["weathervane"]
	})
	for _, e := range r.hireEntries(va) {
		switch e.Farmhand {
		case "trench-digger":
			if e.Status != StatusTraded || e.SettingsTx != hireTx.Hex() {
				t.Fatalf("hired Farmhand %+v, want traded on the hire's settings", e)
			}
		case "weathervane":
			if e.Status != StatusHeld || e.Reason != settings.HoldCode+":"+settings.ReasonNewerInvalid || e.TxHash != "" {
				t.Fatalf("other Farmhand %+v, want held %s:%s", e, settings.HoldCode, settings.ReasonNewerInvalid)
			}
		default:
			t.Fatalf("unexpected entry %+v", e)
		}
	}
}

// A watcher further behind than MaxRange reads only the last MaxRange blocks.
func TestHireWatchClampsToMaxRange(t *testing.T) {
	r := newWatchRig(t)
	path := filepath.Join(r.cfg.StateDir, "296", hireWatchFile)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(hireState{ChainID: 296, Operator: lower(r.w.op), Block: 100})
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	r.logs.head = 2000
	r.start(t, time.Hour, HireWatch{MaxRange: 50})
	waitFor(t, "the first getLogs", func() bool { return r.logs.calls() > 0 })
	r.logs.mu.Lock()
	q := r.logs.queries[0]
	r.logs.mu.Unlock()
	from, to := q.FromBlock.Uint64(), q.ToBlock.Uint64()
	if from != 2000-50+1 || to != 2000 || to-from+1 > 50 {
		t.Fatalf("getLogs %d..%d, want 1951..2000 (at most 50 blocks)", from, to)
	}
	waitFor(t, "the skip warning", func() bool { return strings.Contains(r.out.String(), "behind the head by more than the log range") })
}

// A hire seen but not yet verifiable before a restart is kept in the state file and served on the fast path after it.
func TestHireWatchKeepsPendingHiresAcrossRestart(t *testing.T) {
	r := newWatchRig(t)
	r.start(t, time.Hour, HireWatch{})
	r.polled(t)
	va := vaultAddr(1)
	r.idx.hide(va, true)
	hireTx := r.w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	r.logs.mine(va, hireTx, r.w.op, 1)
	waitFor(t, "a retry", func() bool { return r.idx.readsOf(va) >= 1 })
	r.stops[0]()

	path := filepath.Join(r.cfg.StateDir, "296", hireWatchFile)
	var st hireState
	if err := json.Unmarshal([]byte(readFile(t, path)), &st); err != nil {
		t.Fatal(err)
	}
	if st.Block != 101 || len(st.Pending) != 1 || st.Pending[0].Vault != va || len(st.Pending[0].Txs) != 1 || st.Pending[0].Txs[0] != hireTx {
		t.Fatalf("saved state %+v, want block 101 and the pending hire", st)
	}

	// The head has not moved, so only the saved pending hire can bring the vault back on the fast path. The settings
	// stay hidden through the restart's first tick, which holds the vault.
	r.out = &syncBuffer{}
	r.cfg.Logger = slog.New(slog.NewTextHandler(r.out, nil))
	r.start(t, time.Hour, HireWatch{})
	waitFor(t, "the restart's first tick", func() bool { return strings.Contains(r.out.String(), "fleet tick") })
	r.idx.hide(va, false)
	waitFor(t, "the saved hire to be served", func() bool { return len(r.hireEntries(va)) > 0 })
	if e := r.hireEntries(va)[0]; e.SettingsTx != hireTx.Hex() || e.Status != StatusTraded {
		t.Fatalf("hire entry %+v", e)
	}
	waitFor(t, "the served hire to leave the state file", func() bool {
		var s hireState
		return json.Unmarshal([]byte(readFile(t, path)), &s) == nil && len(s.Pending) == 0
	})
}
