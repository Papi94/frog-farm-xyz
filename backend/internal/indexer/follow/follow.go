// Package follow is the indexer's chain follower. It is the only source of on-chain facts: it reads VaultCreated from
// the configured factory and the followed events of every vault the factory created, in bounded eth_getLogs ranges,
// only up to the head minus the configured confirmations.
//
// Restart safety comes from the store's cursor. Reorg safety comes from confirmations plus three checks: every log's
// block hash must match the canonical block at its height when the range is processed, the range's last block must
// keep the same hash from before the cursor check until the range is built, and before each range the stored
// cursor's hash must still be canonical. A reorg deeper than the confirmations fails the cursor check, in the same
// step or the next one, and stops the follower with ErrDeepReorg instead of serving facts from an abandoned fork.
// The cursor check also fails when the canonical head is below the cursor block, or when the node reports the cursor
// block as not found; only other RPC errors are treated as transient and retried.
//
// For every transaction in which a followed vault emitted GrantCreated or AdapterSet, the follower also fetches the
// transaction and its receipt and records the calldata after the vault call (the Farmhand settings suffix), with the
// sender, target, and status. The store evaluates the settings when it applies the batch.
//
// With Config.Money set, the follower also reads the ERC-20 Transfer logs of the tracked tokens into and out of every
// vault in the same ranges, backfills the history of tokens tracked later, and reads token metadata (transfers.go).
// RoundWalker caches Chainlink rounds for the priced tokens (rounds.go).
package follow

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"sort"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// Block is the part of a block header the follower uses.
type Block struct {
	Number uint64
	Hash   common.Hash
	Time   uint64
}

// RPC is the chain access the follower needs.
type RPC interface {
	BlockNumber(ctx context.Context) (uint64, error)
	// BlockByNumber returns an error wrapping ethereum.NotFound when the node has no block at that height.
	BlockByNumber(ctx context.Context, n uint64) (Block, error)
	FilterLogs(ctx context.Context, q ethereum.FilterQuery) ([]types.Log, error)
	// Transaction returns a mined transaction with its receipt status.
	Transaction(ctx context.Context, hash common.Hash) (settings.Tx, error)
}

// EthRPC implements RPC over a JSON-RPC client. It reads block hashes as the node reports them instead of
// recomputing them from decoded headers, so chains with non-standard headers work too.
type EthRPC struct {
	C *rpc.Client
}

// BlockNumber returns the latest block number.
func (e EthRPC) BlockNumber(ctx context.Context) (uint64, error) {
	var n hexutil.Uint64
	if err := e.C.CallContext(ctx, &n, "eth_blockNumber"); err != nil {
		return 0, err
	}
	return uint64(n), nil
}

// BlockByNumber returns a block's number, hash, and timestamp. A null result, which is how nodes answer for a
// height they do not have, returns ethereum.NotFound. Other malformed answers are ordinary errors.
func (e EthRPC) BlockByNumber(ctx context.Context, n uint64) (Block, error) {
	var raw *struct {
		Number    hexutil.Uint64 `json:"number"`
		Hash      common.Hash    `json:"hash"`
		Timestamp hexutil.Uint64 `json:"timestamp"`
	}
	if err := e.C.CallContext(ctx, &raw, "eth_getBlockByNumber", hexutil.EncodeUint64(n), false); err != nil {
		return Block{}, err
	}
	if raw == nil {
		return Block{}, fmt.Errorf("block %d: %w", n, ethereum.NotFound)
	}
	if uint64(raw.Number) != n || raw.Hash == (common.Hash{}) {
		return Block{}, fmt.Errorf("block %d: malformed eth_getBlockByNumber result", n)
	}
	return Block{Number: n, Hash: raw.Hash, Time: uint64(raw.Timestamp)}, nil
}

// FilterLogs runs eth_getLogs.
func (e EthRPC) FilterLogs(ctx context.Context, q ethereum.FilterQuery) ([]types.Log, error) {
	arg := map[string]any{
		"fromBlock": hexutil.EncodeBig(q.FromBlock),
		"toBlock":   hexutil.EncodeBig(q.ToBlock),
		"address":   q.Addresses,
		"topics":    q.Topics,
	}
	var logs []types.Log
	if err := e.C.CallContext(ctx, &logs, "eth_getLogs", arg); err != nil {
		return nil, err
	}
	return logs, nil
}

// Transaction reads a transaction and its receipt.
func (e EthRPC) Transaction(ctx context.Context, hash common.Hash) (settings.Tx, error) {
	return settings.EthChain{RPC: e.C}.Transaction(ctx, hash)
}

// Config bounds the follower.
type Config struct {
	Factory       common.Address
	StartBlock    uint64
	Confirmations uint64
	// MaxBlockRange is the largest eth_getLogs range. The follower halves it after a failed query and grows it back.
	MaxBlockRange uint64
	// AddressesPerQuery bounds the vault addresses in one eth_getLogs filter.
	AddressesPerQuery int
	PollInterval      time.Duration
	// PersistEvery is how often a range without logs is written to the store. Ranges with logs are always written.
	PersistEvery time.Duration
	// RedactError renders an RPC error for the log without credentials from the RPC URL.
	RedactError func(error) string
	// Accounts resolves Hedera long-zero senders of settings transactions through the mirror node. Used only when
	// the store's chain is Hedera; there it is required.
	Accounts settings.AccountResolver
	// Money enables the money facts: transfer logs, their backfill, and token metadata. Nil leaves them out.
	Money *MoneyConfig
}

// ErrDeepReorg means a block the follower already processed is no longer canonical: a reorg went deeper than the
// configured confirmations. The stored facts may be wrong, so the follower stops.
var ErrDeepReorg = errors.New("follow: a processed block is no longer canonical; the reorg is deeper than the configured confirmations")

var errInconsistent = errors.New("follow: logs and block hashes disagree; retrying the range")

// Follower follows one factory into one store.
type Follower struct {
	rpc         RPC
	st          *store.Store
	cfg         Config
	logger      *slog.Logger
	rangeSize   uint64
	lastPersist time.Time
	now         func() time.Time
	// perVault is set once an OR-list of vault topics was rejected and a single-vault transfer query worked.
	perVault bool
	// metaLast is the token whose metadata read was tried last.
	metaLast common.Address
}

// New returns a follower. The store's meta must match cfg.Factory and cfg.StartBlock.
func New(r RPC, st *store.Store, cfg Config, logger *slog.Logger) (*Follower, error) {
	m := st.Meta()
	if m.Factory != cfg.Factory || m.StartBlock != cfg.StartBlock {
		return nil, errors.New("follow: store was opened for another factory or start block")
	}
	if cfg.MaxBlockRange == 0 || cfg.AddressesPerQuery <= 0 || cfg.PollInterval <= 0 {
		return nil, errors.New("follow: maxBlockRange, addressesPerQuery, and pollInterval must be positive")
	}
	if settings.IsHedera(m.ChainID) && cfg.Accounts == nil {
		return nil, errors.New("follow: a Hedera chain needs a mirror node account resolver")
	}
	if cfg.RedactError == nil {
		cfg.RedactError = func(error) string { return "rpc error" }
	}
	if cfg.Money != nil {
		mc := *cfg.Money
		if mc.MaxTrackedTokens == 0 {
			mc.MaxTrackedTokens = DefaultMaxTrackedTokens
		}
		if mc.MetaPerStep == 0 {
			mc.MetaPerStep = 8
		}
		if mc.MaxTrackedTokens < len(mc.Tokens) || mc.MetaPerStep < 0 {
			return nil, errors.New("follow: money maxTrackedTokens is below the configured tokens")
		}
		cfg.Money = &mc
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &Follower{rpc: r, st: st, cfg: cfg, logger: logger, rangeSize: cfg.MaxBlockRange, now: time.Now}, nil
}

// Run follows the chain until ctx ends or a deep reorg is detected. Transient RPC errors are logged and retried
// with backoff.
func (f *Follower) Run(ctx context.Context) error {
	backoff := f.cfg.PollInterval
	for {
		more, err := f.Step(ctx)
		if errors.Is(err, ErrDeepReorg) {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		wait := f.cfg.PollInterval
		if err != nil {
			f.logger.Warn("chain follower step failed", "error", f.cfg.RedactError(err), "retryIn", backoff.String())
			wait = backoff
			backoff = min(2*backoff, 5*time.Minute)
		} else {
			backoff = f.cfg.PollInterval
			if more {
				continue
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
	}
}

// Step processes at most one block range at the head and, with money, at most one backfill range below the cursor.
// It reports whether more confirmed blocks or backfill ranges are waiting.
func (f *Follower) Step(ctx context.Context) (bool, error) {
	head, err := f.rpc.BlockNumber(ctx)
	if err != nil {
		return false, err
	}
	cur, hasCursor := f.st.Cursor()
	// A canonical chain shorter than the processed one means the processed blocks were abandoned. Check it before
	// the confirmations, so a head that also falls below them is not mistaken for a young chain.
	if hasCursor && head < cur.Block {
		return false, ErrDeepReorg
	}
	backfilled := false
	if f.cfg.Money != nil {
		f.readTokenMeta(ctx)
		// Backfill one range of money history below the cursor, then follow the head in the same step, so a long
		// backfill (a token tracked late) does not hold the cursor back. The backfill only reads below the cursor
		// it was given, which the head range below can only raise.
		did, err := f.backfill(ctx, cur, hasCursor)
		if err != nil {
			f.rangeSize = max(1, f.rangeSize/2)
			return false, err
		}
		backfilled = did
	}
	if head < f.cfg.Confirmations {
		return backfilled, f.checkCursor(ctx, cur, hasCursor)
	}
	safe := head - f.cfg.Confirmations
	next := f.cfg.StartBlock
	if hasCursor {
		next = cur.Block + 1
	}
	if next > safe {
		return backfilled, f.checkCursor(ctx, cur, hasCursor)
	}
	to := min(safe, next+f.rangeSize-1)
	// Read the range's last block before the cursor check and the log queries, and require the same hash after them.
	// Any reorg at or below `to` changes that hash, so one that lands while the range is read, even one that only
	// replaces blocks without followed logs, cannot be committed. The next step then finds it in the cursor check.
	anchor, err := f.rpc.BlockByNumber(ctx, to)
	if err != nil {
		return false, err
	}
	if err := f.checkCursor(ctx, cur, hasCursor); err != nil {
		return false, err
	}
	logs, tokens, err := f.fetch(ctx, next, to)
	if err != nil {
		// Providers cap ranges and response sizes; retry with a smaller range.
		f.rangeSize = max(1, f.rangeSize/2)
		return false, err
	}
	batch, err := f.batch(ctx, next, to, logs)
	if err != nil {
		return false, err
	}
	if f.cfg.Money != nil {
		batch.CoversTokens, batch.CoversWithdrawn = tokens, true
	}
	if batch.ToHash != anchor.Hash {
		return false, errInconsistent
	}
	now := f.now()
	persist := len(batch.Logs) > 0 || now.Sub(f.lastPersist) >= f.cfg.PersistEvery
	if err := f.st.CommitChain(batch, persist); err != nil {
		return false, err
	}
	if persist {
		f.lastPersist = now
	}
	if len(batch.Logs) > 0 {
		f.logger.Info("indexed blocks", "from", next, "to", to, "logs", len(batch.Logs))
	}
	f.rangeSize = min(f.cfg.MaxBlockRange, 2*f.rangeSize)
	return to < safe || backfilled, nil
}

// checkCursor returns ErrDeepReorg when the stored cursor block is no longer canonical: its hash changed or the node
// reports it as not found. Callers have already checked that the head is not below it. Other errors are transient.
func (f *Follower) checkCursor(ctx context.Context, cur store.Cursor, hasCursor bool) error {
	if !hasCursor {
		return nil
	}
	b, err := f.rpc.BlockByNumber(ctx, cur.Block)
	if errors.Is(err, ethereum.NotFound) {
		return ErrDeepReorg
	}
	if err != nil {
		return err
	}
	if b.Hash != cur.Hash {
		return ErrDeepReorg
	}
	return nil
}

func (f *Follower) fetch(ctx context.Context, from, to uint64) ([]types.Log, []common.Address, error) {
	q := ethereum.FilterQuery{
		FromBlock: new(big.Int).SetUint64(from),
		ToBlock:   new(big.Int).SetUint64(to),
		Addresses: []common.Address{f.cfg.Factory},
		Topics:    [][]common.Hash{{store.VaultCreatedTopic}},
	}
	created, err := f.rpc.FilterLogs(ctx, q)
	if err != nil {
		return nil, nil, err
	}
	known := map[common.Address]bool{}
	vaults := f.st.VaultAddresses()
	for _, v := range vaults {
		known[v] = true
	}
	var out []types.Log
	for _, l := range created {
		if l.Address != f.cfg.Factory || len(l.Topics) != 3 || l.Topics[0] != store.VaultCreatedTopic {
			continue
		}
		out = append(out, l)
		v := common.BytesToAddress(l.Topics[2][12:])
		if !known[v] {
			known[v] = true
			vaults = append(vaults, v)
		}
	}
	topics := [][]common.Hash{store.VaultEventTopics()}
	for i := 0; i < len(vaults); i += f.cfg.AddressesPerQuery {
		chunk := vaults[i:min(len(vaults), i+f.cfg.AddressesPerQuery)]
		q := ethereum.FilterQuery{
			FromBlock: new(big.Int).SetUint64(from),
			ToBlock:   new(big.Int).SetUint64(to),
			Addresses: chunk,
			Topics:    topics,
		}
		logs, err := f.rpc.FilterLogs(ctx, q)
		if err != nil {
			return nil, nil, err
		}
		for _, l := range logs {
			if known[l.Address] {
				out = append(out, l)
			}
		}
	}
	if f.cfg.Money == nil {
		return out, nil, nil
	}
	// With no vaults yet, no transfer involves one, so the range is covered without a query.
	tokens := f.trackedTokens(out)
	if len(vaults) == 0 {
		return out, tokens, nil
	}
	transfers, err := f.fetchTransfers(ctx, from, to, vaults, tokens)
	if err != nil {
		return nil, nil, err
	}
	return append(out, transfers...), tokens, nil
}

func (f *Follower) batch(ctx context.Context, from, to uint64, logs []types.Log) (store.ChainBatch, error) {
	blocks := map[uint64]Block{}
	get := func(n uint64) (Block, error) {
		if b, ok := blocks[n]; ok {
			return b, nil
		}
		b, err := f.rpc.BlockByNumber(ctx, n)
		if err != nil {
			return Block{}, err
		}
		blocks[n] = b
		return b, nil
	}
	sort.SliceStable(logs, func(i, j int) bool {
		if logs[i].BlockNumber != logs[j].BlockNumber {
			return logs[i].BlockNumber < logs[j].BlockNumber
		}
		return logs[i].Index < logs[j].Index
	})
	b := store.ChainBatch{From: from, To: to}
	for i, l := range logs {
		if l.Removed || l.BlockNumber < from || l.BlockNumber > to {
			return store.ChainBatch{}, errInconsistent
		}
		if i > 0 && l.BlockNumber == logs[i-1].BlockNumber && l.Index == logs[i-1].Index {
			if l.BlockHash != logs[i-1].BlockHash || l.TxHash != logs[i-1].TxHash {
				return store.ChainBatch{}, errInconsistent
			}
			continue
		}
		blk, err := get(l.BlockNumber)
		if err != nil {
			return store.ChainBatch{}, err
		}
		if blk.Hash != l.BlockHash {
			return store.ChainBatch{}, errInconsistent
		}
		b.Logs = append(b.Logs, store.RawLog{
			Address: l.Address, Topics: l.Topics, Data: l.Data,
			Block: l.BlockNumber, BlockHash: l.BlockHash, BlockTime: blk.Time,
			TxHash: l.TxHash, TxIndex: l.TxIndex, Index: l.Index,
		})
	}
	last, err := get(to)
	if err != nil {
		return store.ChainBatch{}, err
	}
	b.ToHash = last.Hash
	if b.Txs, err = f.settingsTxs(ctx, b.Logs); err != nil {
		return store.ChainBatch{}, err
	}
	return b, nil
}

// settingsTxs fetches every transaction in which a vault emitted GrantCreated or AdapterSet and keeps those whose
// calldata carries a settings suffix, or the suffix magic in calldata that does not split cleanly.
func (f *Follower) settingsTxs(ctx context.Context, logs []store.RawLog) ([]store.TxFact, error) {
	var out []store.TxFact
	seen := map[common.Hash]bool{}
	for _, l := range logs {
		if l.Address == f.cfg.Factory || seen[l.TxHash] ||
			!settings.IsOwnerEvent(&types.Log{Address: l.Address, Topics: l.Topics}, l.Address) {
			continue
		}
		seen[l.TxHash] = true
		tx, err := f.rpc.Transaction(ctx, l.TxHash)
		if err != nil {
			return nil, err
		}
		if tx.Block != l.Block || tx.BlockHash != l.BlockHash {
			return nil, errInconsistent
		}
		// A Hedera sender may be reported as its long-zero address. Resolve it before storing the fact, so a replay
		// never needs the mirror node. An unreachable mirror node fails the range, which is retried with backoff,
		// rather than recording a permanent not-owner.
		if err := settings.ResolveSender(ctx, f.st.Meta().ChainID, &tx, common.Address{}, f.cfg.Accounts); err != nil {
			return nil, fmt.Errorf("resolve settings sender: %w", err)
		}
		fact := store.TxFact{Vault: l.Address, Hash: l.TxHash, Block: l.Block, TxIndex: l.TxIndex, From: tx.From, To: tx.To,
			Status: tx.Status, FromEVM: tx.FromEVM}
		_, suffix, err := settings.SplitCalldata(tx.Input)
		switch {
		case err != nil && settings.HasMagic(tx.Input):
			fact.SplitError = settings.CodeOf(err)
		case err != nil || len(suffix) == 0:
			continue
		default:
			// Anything beyond one byte past the largest valid suffix decodes the same way (trailing-bytes or
			// too-large), so a huge tail is never stored or replayed.
			fact.Suffix = suffix[:min(len(suffix), settings.HeaderLen+settings.MaxSettingsBytes+1)]
		}
		out = append(out, fact)
	}
	return out, nil
}
