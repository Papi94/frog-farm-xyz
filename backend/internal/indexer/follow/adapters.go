package follow

import (
	"context"
	"log/slog"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// Adapter watcher defaults. A sync costs one eth_getCode per watched adapter (every adapter a vault has enabled and
// every adapter an open adapter.enable proposal names, each once however many vaults use it), plus one per newly
// enabled adapter for its baseline.
const (
	DefaultAdapterPoll       = 5 * time.Minute
	DefaultAdapterMaxPerSync = 100
)

// AdapterConfig configures the adapter watcher.
type AdapterConfig struct {
	// Poll is the time between syncs. MaxPerSync bounds the baselines and the reads of one sync each; the reads go
	// round-robin, so every adapter is read within ceil(watched / MaxPerSync) syncs.
	Poll        time.Duration
	MaxPerSync  int
	RedactError func(error) string
	Now         func() time.Time
}

// AdapterWatcher keeps the store's adapter codehash watch (store/adapters.go). For each newly enabled adapter it
// records keccak256 of the runtime code at the enabling block, or at the latest block when the node has no state for
// that block or returns no code there. Then it re-reads the code of every watched adapter each sync and reports the
// hash; a difference from the recorded one is adapter-changed. It never writes to the chain.
type AdapterWatcher struct {
	rpc    RawCaller
	st     *store.Store
	cfg    AdapterConfig
	logger *slog.Logger
	next   int
	// changed remembers which adapters were last seen changed, so a change is logged once.
	changed map[common.Address]common.Hash
}

// NewAdapterWatcher returns a watcher.
func NewAdapterWatcher(c RawCaller, st *store.Store, cfg AdapterConfig, logger *slog.Logger) *AdapterWatcher {
	if cfg.Poll == 0 {
		cfg.Poll = DefaultAdapterPoll
	}
	if cfg.MaxPerSync == 0 {
		cfg.MaxPerSync = DefaultAdapterMaxPerSync
	}
	if cfg.RedactError == nil {
		cfg.RedactError = func(error) string { return "rpc error" }
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &AdapterWatcher{rpc: c, st: st, cfg: cfg, logger: logger, changed: map[common.Address]common.Hash{}}
}

// Run syncs every Poll until ctx ends.
func (w *AdapterWatcher) Run(ctx context.Context) error {
	for {
		if err := w.Sync(ctx); err != nil && ctx.Err() == nil {
			w.logger.Warn("adapter watch failed; retrying", "error", w.cfg.RedactError(err), "retryIn", w.cfg.Poll.String())
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(w.cfg.Poll):
		}
	}
}

// Sync records missing baselines, then reads up to MaxPerSync watched adapters. A failed read is skipped and read
// again next sync; the first error is returned after the rest of the sync ran.
func (w *AdapterWatcher) Sync(ctx context.Context) error {
	var firstErr error
	note := func(err error) {
		if firstErr == nil {
			firstErr = err
		}
	}
	var latest *uint64
	latestBlock := func() (uint64, error) {
		if latest == nil {
			var n hexutil.Uint64
			if err := w.rpc.CallContext(ctx, &n, "eth_blockNumber"); err != nil {
				return 0, err
			}
			v := uint64(n)
			latest = &v
		}
		return *latest, nil
	}
	var batch []store.AdapterCode
	for _, t := range w.st.AdapterCodePending(w.cfg.MaxPerSync) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		code, err := w.code(ctx, t.Adapter, hexutil.EncodeUint64(t.EnabledBlock))
		block := t.EnabledBlock
		if err != nil || len(code) == 0 {
			// No historical state, or no code at the enabling block: measure from the first block we can read.
			if block, err = latestBlock(); err != nil {
				note(err)
				continue
			}
			if code, err = w.code(ctx, t.Adapter, hexutil.EncodeUint64(block)); err != nil {
				note(err)
				continue
			}
		}
		batch = append(batch, store.AdapterCode{
			Vault: t.Vault, Adapter: t.Adapter, EnabledBlock: t.EnabledBlock, Codehash: crypto.Keccak256Hash(code),
			Block: max(block, t.EnabledBlock),
		})
	}
	if len(batch) > 0 {
		if _, err := w.st.CommitAdapterCode(batch); err != nil {
			note(err)
		}
	}
	watched := w.st.WatchedAdapters(uint64(max(w.cfg.Now().Unix(), 0)))
	n := min(len(watched), w.cfg.MaxPerSync)
	if w.next >= len(watched) {
		w.next = 0
	}
	for i := 0; i < n; i++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		a := watched[(w.next+i)%len(watched)]
		code, err := w.code(ctx, a, "latest")
		if err != nil {
			note(err)
			continue
		}
		h := crypto.Keccak256Hash(code)
		w.st.ObserveAdapterCode(a, h, w.cfg.Now().Unix())
		w.logChange(a, h)
	}
	if len(watched) > 0 {
		w.next = (w.next + n) % len(watched)
	}
	return firstErr
}

func (w *AdapterWatcher) code(ctx context.Context, a common.Address, block string) ([]byte, error) {
	var code hexutil.Bytes
	if err := w.rpc.CallContext(ctx, &code, "eth_getCode", a, block); err != nil {
		return nil, err
	}
	return code, nil
}

// logChange warns once each time an adapter's code moves to a hash the store reports as changed.
func (w *AdapterWatcher) logChange(a common.Address, h common.Hash) {
	if !w.st.AdapterChanged(a, uint64(max(w.cfg.Now().Unix(), 0))) {
		delete(w.changed, a)
		return
	}
	if prev, ok := w.changed[a]; ok && prev == h {
		return
	}
	w.changed[a] = h
	w.logger.Warn("adapter code changed since it was enabled or proposed", "adapter", a.Hex(), "codehash", h.Hex())
}
