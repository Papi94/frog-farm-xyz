package follow

import (
	"context"
	"errors"
	"log/slog"
	"math/big"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// Round walker defaults.
const (
	DefaultRoundMaxCalls   = 5000
	DefaultRoundMaxForward = 1000
	DefaultRoundPoll       = 5 * time.Minute
)

// FeedTokens is a Chainlink USD feed and the tokens it prices.
type FeedTokens struct {
	Feed   common.Address
	Tokens []common.Address
}

// RoundConfig bounds the round walker.
type RoundConfig struct {
	Feeds []FeedTokens
	// MaxCalls bounds the getRoundData calls the walker spends on history (walking back) in the life of the process;
	// 0 means DefaultRoundMaxCalls. When it runs out, older flows stay unpriced (flow-unpriced) and the walker keeps
	// following new rounds.
	MaxCalls int
	// MaxForward bounds the getRoundData calls per feed per sync for new rounds; 0 means DefaultRoundMaxForward.
	MaxForward int
	// Poll is the time between syncs; 0 means DefaultRoundPoll.
	Poll time.Duration
	// ProgressEvery is how many calls pass between progress logs; 0 means 250.
	ProgressEvery int
	// CommitEvery is how many rounds go into one store record; 0 means 100.
	CommitEvery int
	RedactError func(error) string
}

// RoundWalker caches every Chainlink round of each configured feed that a vault's money needs, so that every
// price-at-time lookup is local and deterministic (PLAN 2.6). It walks only feeds whose tokens have a transfer into
// or out of a vault, and only back to the round current at the earliest such transfer. After that it follows new
// rounds every Poll. Round IDs are (phaseId << 64) | aggregatorRoundId and sequential within a phase; the walker
// does not cross into an earlier phase, so flows before the current phase stay unpriced.
type RoundWalker struct {
	calls  Caller
	st     *store.Store
	cfg    RoundConfig
	logger *slog.Logger
	used   int
	total  int
	warned bool
	// ended marks feeds whose history ended (a revert or the phase start) before the need was met, so the walker
	// does not ask again in this process.
	ended map[common.Address]bool
	// pending holds a feed's fetched rounds whose commit failed, to commit before anything else at the next sync.
	pending map[common.Address]*walk
}

// NewRoundWalker returns a walker.
func NewRoundWalker(c Caller, st *store.Store, cfg RoundConfig, logger *slog.Logger) *RoundWalker {
	if cfg.MaxCalls == 0 {
		cfg.MaxCalls = DefaultRoundMaxCalls
	}
	if cfg.MaxForward == 0 {
		cfg.MaxForward = DefaultRoundMaxForward
	}
	if cfg.Poll == 0 {
		cfg.Poll = DefaultRoundPoll
	}
	if cfg.ProgressEvery == 0 {
		cfg.ProgressEvery = 250
	}
	if cfg.CommitEvery == 0 {
		cfg.CommitEvery = 100
	}
	if cfg.RedactError == nil {
		cfg.RedactError = func(error) string { return "rpc error" }
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &RoundWalker{calls: c, st: st, cfg: cfg, logger: logger, ended: map[common.Address]bool{},
		pending: map[common.Address]*walk{}}
}

// Calls returns the history budget used, which counts only getRoundData calls whose rounds were stored, and the
// total number of eth_calls made.
func (w *RoundWalker) Calls() (history, total int) { return w.used, w.total }

// Run syncs every Poll until ctx ends. Errors are logged and retried at the next sync.
func (w *RoundWalker) Run(ctx context.Context) error {
	for {
		if err := w.Sync(ctx); err != nil && ctx.Err() == nil {
			w.logger.Warn("round walk failed; retrying", "error", w.cfg.RedactError(err), "retryIn", w.cfg.Poll.String())
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(w.cfg.Poll):
		}
	}
}

// Sync brings every needed feed up to date: new rounds since the newest cached one, then history back to the
// earliest transfer of the feed's tokens, within the budgets.
func (w *RoundWalker) Sync(ctx context.Context) error {
	var errs []error
	for _, ft := range w.cfg.Feeds {
		if err := w.syncFeed(ctx, ft); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

var aggMask = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 64), big.NewInt(1))

func phaseOf(id *big.Int) *big.Int { return new(big.Int).Rsh(id, 64) }

func aggOf(id *big.Int) *big.Int { return new(big.Int).And(id, aggMask) }

type walk struct {
	w        *RoundWalker
	feed     common.Address
	decimals uint8
	buf      []store.RoundEntry
	// hist counts the history calls whose rounds are in buf. They are charged to the budget once stored.
	hist int
	need uint64
}

// flush commits the buffered rounds. Only a successful commit clears the buffer and charges its history calls to
// the budget; after a failed one the walker keeps the buffer and commits it first at the next sync.
func (k *walk) flush() error {
	if len(k.buf) == 0 {
		return nil
	}
	if _, err := k.w.st.CommitRounds(store.RoundBatch{Feed: k.feed, Decimals: k.decimals, Rounds: k.buf}); err != nil {
		k.w.pending[k.feed] = k
		return err
	}
	delete(k.w.pending, k.feed)
	k.w.used += k.hist
	k.buf, k.hist = nil, 0
	return nil
}

// fetch reads one round. It returns ok false at the end of the data: a revert, or a round never updated. A history
// fetch counts toward the budget once its round is stored.
func (k *walk) fetch(ctx context.Context, id *big.Int, history bool) (store.RoundEntry, bool, error) {
	k.w.total++
	r, err := k.w.roundData(ctx, k.feed, selGetRoundData, id)
	if err != nil {
		if isRevert(err) {
			return store.RoundEntry{}, false, nil
		}
		return store.RoundEntry{}, false, err
	}
	if r.UpdatedAt == 0 {
		return store.RoundEntry{}, false, nil
	}
	k.buf = append(k.buf, r)
	if history {
		k.hist++
	}
	if len(k.buf) >= k.w.cfg.CommitEvery {
		if err := k.flush(); err != nil {
			return r, false, err
		}
	}
	return r, true, nil
}

func (w *RoundWalker) syncFeed(ctx context.Context, ft FeedTokens) error {
	if p := w.pending[ft.Feed]; p != nil {
		if err := p.flush(); err != nil {
			return err
		}
	}
	need, ok := w.st.EarliestTransfer(ft.Tokens)
	if !ok {
		return nil // no vault has moved these tokens: no price is needed yet
	}
	dec, oldest, newest, have := w.st.FeedSpan(ft.Feed)
	if !have {
		w.total++
		out, err := w.calls.CallContract(ctx, ethereum.CallMsg{To: &ft.Feed, Data: selDecimals}, nil)
		if err != nil {
			return err
		}
		if len(out) != 32 || new(big.Int).SetBytes(out).Cmp(big.NewInt(36)) > 0 {
			return errors.New("feed decimals unreadable")
		}
		dec = uint8(new(big.Int).SetBytes(out).Uint64())
	}
	k := &walk{w: w, feed: ft.Feed, decimals: dec, need: need}
	w.total++
	latest, err := w.roundData(ctx, ft.Feed, selLatestRoundData, nil)
	if err != nil {
		return err
	}
	latestID, _ := new(big.Int).SetString(latest.RoundID, 10)
	if !have {
		k.buf = append(k.buf, latest)
		if latest.UpdatedAt > need {
			if err := w.back(ctx, k, new(big.Int).Sub(latestID, big.NewInt(1))); err != nil {
				return err
			}
		}
		return k.flush()
	}
	newestID, _ := new(big.Int).SetString(newest.RoundID, 10)
	if latestID.Cmp(newestID) > 0 {
		if phaseOf(latestID).Cmp(phaseOf(newestID)) == 0 {
			// Walk up from the newest cached round, so the cache never has a gap.
			id := new(big.Int).Add(newestID, big.NewInt(1))
			for n := 0; id.Cmp(latestID) <= 0 && n < w.cfg.MaxForward; n++ {
				if _, ok, err := k.fetch(ctx, id, false); err != nil || !ok {
					if err != nil {
						return errors.Join(err, k.flush())
					}
					break
				}
				id.Add(id, big.NewInt(1))
			}
		} else {
			// A new phase: its rounds start at 1. Take the latest and walk back to the newest cached time.
			w.logger.Warn("Chainlink feed changed phase; rounds at the end of the old phase are not cached",
				"feed", ft.Feed.Hex(), "from", newest.RoundID, "to", latest.RoundID)
			k.buf = append(k.buf, latest)
			k.need = newest.UpdatedAt
			if err := w.back(ctx, k, new(big.Int).Sub(latestID, big.NewInt(1))); err != nil {
				return err
			}
			k.need = need
		}
	}
	if oldest.UpdatedAt > need && !w.ended[ft.Feed] {
		oldestID, _ := new(big.Int).SetString(oldest.RoundID, 10)
		if err := w.back(ctx, k, oldestID.Sub(oldestID, big.NewInt(1))); err != nil {
			return err
		}
	}
	return k.flush()
}

// back walks from id down until a round with updatedAt ≤ k.need, the start of the phase, the end of the data, or
// the history budget.
func (w *RoundWalker) back(ctx context.Context, k *walk, id *big.Int) error {
	start := w.used + k.hist
	defer func() {
		if n := w.used + k.hist - start; n > 0 {
			w.logger.Info("Chainlink round walk", "feed", k.feed.Hex(), "calls", n, "budgetUsed", w.used,
				"budget", w.cfg.MaxCalls, "need", k.need)
		}
	}()
	for {
		if aggOf(id).Sign() == 0 {
			w.ended[k.feed] = true
			break
		}
		if w.used+k.hist >= w.cfg.MaxCalls {
			if !w.warned {
				w.warned = true
				w.logger.Warn("Chainlink round walk budget exhausted; older flows stay unpriced", "feed", k.feed.Hex(),
					"budget", w.cfg.MaxCalls, "need", k.need)
			}
			return k.flush()
		}
		r, ok, err := k.fetch(ctx, id, true)
		if err != nil {
			// Keep what was fetched before the failure; only stored rounds count toward the budget.
			return errors.Join(err, k.flush())
		}
		if !ok {
			w.ended[k.feed] = true
			break
		}
		if (w.used+k.hist)%w.cfg.ProgressEvery == 0 {
			w.logger.Info("walking Chainlink rounds", "feed", k.feed.Hex(), "budgetUsed", w.used, "budget", w.cfg.MaxCalls,
				"round", r.RoundID, "updatedAt", r.UpdatedAt, "need", k.need)
		}
		if r.UpdatedAt <= k.need {
			break
		}
		id = new(big.Int).Sub(id, big.NewInt(1))
	}
	return k.flush()
}

// roundData calls latestRoundData (id nil) or getRoundData(id) and decodes (roundId, answer, startedAt, updatedAt,
// answeredInRound).
func (w *RoundWalker) roundData(ctx context.Context, feed common.Address, sel []byte, id *big.Int) (store.RoundEntry, error) {
	data := append([]byte{}, sel...)
	if id != nil {
		data = append(data, common.LeftPadBytes(id.Bytes(), 32)...)
	}
	out, err := w.calls.CallContract(ctx, ethereum.CallMsg{To: &feed, Data: data}, nil)
	if err != nil {
		return store.RoundEntry{}, err
	}
	if len(out) != 160 {
		return store.RoundEntry{}, errors.New("malformed round data")
	}
	rid := new(big.Int).SetBytes(out[:32])
	ans := new(big.Int).SetBytes(out[32:64])
	if out[32]&0x80 != 0 { // int256 two's complement
		ans.Sub(ans, new(big.Int).Lsh(big.NewInt(1), 256))
	}
	upd := new(big.Int).SetBytes(out[96:128])
	if !upd.IsUint64() {
		return store.RoundEntry{}, errors.New("malformed round time")
	}
	if id != nil && rid.Cmp(id) != 0 {
		return store.RoundEntry{}, errors.New("feed answered another round")
	}
	return store.RoundEntry{RoundID: rid.String(), Answer: ans.String(), UpdatedAt: upd.Uint64()}, nil
}
