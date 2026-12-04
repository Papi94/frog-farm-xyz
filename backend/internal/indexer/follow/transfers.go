package follow

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"strings"
	"sync"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// DefaultMaxTrackedTokens bounds the tokens whose transfers the follower reads. Any owner can name a token in a
// TokenSet, so the list cannot grow without limit; the configured tokens always come first.
const DefaultMaxTrackedTokens = 64

// MoneyConfig enables the money facts.
type MoneyConfig struct {
	// Tokens are the configured chain tokens (deploy/chains.json). They are always tracked, before the tokens vaults
	// name in TokenSet or GrantCreated.
	Tokens []common.Address
	// MaxTrackedTokens caps the tracked tokens; 0 means DefaultMaxTrackedTokens.
	MaxTrackedTokens int
	// Calls reads token metadata. Nil leaves metadata unread, so money reads report token-meta-missing.
	Calls Caller
	// MetaPerStep bounds the metadata reads per step; 0 means 8.
	MetaPerStep int
}

// Caller is eth_call. ethclient.Client implements it.
type Caller interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, block *big.Int) ([]byte, error)
}

// trackedTokens are the configured tokens, then the tokens the store knows from TokenSet and grants, then those
// named in this range's logs, capped at MaxTrackedTokens.
func (f *Follower) trackedTokens(rangeLogs []types.Log) []common.Address {
	mc := f.cfg.Money
	var out []common.Address
	seen := map[common.Address]bool{}
	add := func(a common.Address) {
		if !seen[a] && a != (common.Address{}) && len(out) < mc.MaxTrackedTokens {
			seen[a] = true
			out = append(out, a)
		}
	}
	for _, t := range mc.Tokens {
		add(t)
	}
	for _, t := range f.st.TrackedTokens() {
		add(t)
	}
	raw := make([]store.RawLog, 0, len(rangeLogs))
	for _, l := range rangeLogs {
		raw = append(raw, store.RawLog{Address: l.Address, Topics: l.Topics, Data: l.Data})
	}
	for _, t := range store.TokensInLogs(raw) {
		add(t)
	}
	return out
}

func addressTopics(as []common.Address) []common.Hash {
	out := make([]common.Hash, len(as))
	for i, a := range as {
		out[i] = common.BytesToHash(a.Bytes())
	}
	return out
}

// fetchTransfers reads the Transfer logs of tokens into and out of vaults in [from, to]: two eth_getLogs per chunk of
// AddressesPerQuery vaults, one with the vaults as an OR-list in topic 2 (to) and one in topic 1 (from). If the
// provider rejects the OR-list and a single-vault query works, it switches to one pair of queries per vault.
func (f *Follower) fetchTransfers(ctx context.Context, from, to uint64, vaults, tokens []common.Address) ([]types.Log, error) {
	if len(tokens) == 0 || len(vaults) == 0 {
		return nil, nil
	}
	query := func(chunk []common.Address) ([]types.Log, error) {
		vt := addressTopics(chunk)
		var out []types.Log
		for _, topics := range [][][]common.Hash{{{store.TransferTopic}, nil, vt}, {{store.TransferTopic}, vt}} {
			logs, err := f.rpc.FilterLogs(ctx, ethereum.FilterQuery{
				FromBlock: new(big.Int).SetUint64(from), ToBlock: new(big.Int).SetUint64(to),
				Addresses: tokens, Topics: topics,
			})
			if err != nil {
				return nil, err
			}
			out = append(out, logs...)
		}
		return out, nil
	}
	known := map[common.Address]bool{}
	for _, t := range tokens {
		known[t] = true
	}
	var out []types.Log
	keep := func(logs []types.Log) {
		for _, l := range logs {
			if known[l.Address] && len(l.Topics) == 3 && l.Topics[0] == store.TransferTopic {
				out = append(out, l)
			}
		}
	}
	size := f.cfg.AddressesPerQuery
	if f.perVault {
		size = 1
	}
	for i := 0; i < len(vaults); i += size {
		chunk := vaults[i:min(len(vaults), i+size)]
		logs, err := query(chunk)
		if err != nil && len(chunk) > 1 && !f.perVault {
			// Maybe the provider rejects OR-lists in topics. Try one vault; if that works, stay per vault.
			if one, err1 := query(chunk[:1]); err1 == nil {
				f.logger.Warn("the RPC rejected a multi-vault transfer query; querying one vault at a time",
					"error", f.cfg.RedactError(err))
				f.perVault, size = true, 1
				keep(one)
				i = i + 1 - size // continue with the next vault
				continue
			}
		}
		if err != nil {
			return nil, err
		}
		keep(logs)
	}
	return out, nil
}

// backfill reads one range of money history below the cursor for the keys (tracked tokens, and the Withdrawn events)
// whose coverage lags, and commits it. It reports whether it did any work.
func (f *Follower) backfill(ctx context.Context, cur store.Cursor, hasCursor bool) (bool, error) {
	if !hasCursor {
		return false, nil
	}
	tokens := f.trackedTokens(nil)
	from := cur.Block + 1
	for _, t := range tokens {
		from = min(from, f.st.Coverage(t))
	}
	withdrawnNext := f.st.Coverage(common.Address{})
	from = min(from, withdrawnNext)
	if from > cur.Block {
		return false, nil
	}
	to := min(cur.Block, from+f.rangeSize-1)
	var lagging []common.Address
	for _, t := range tokens {
		if f.st.Coverage(t) <= to {
			lagging = append(lagging, t)
		}
	}
	withdrawn := withdrawnNext <= to
	vaults := f.st.VaultAddresses()
	var logs []types.Log
	if len(vaults) > 0 {
		var err error
		if logs, err = f.fetchTransfers(ctx, from, to, vaults, lagging); err != nil {
			return false, err
		}
		if withdrawn {
			for i := 0; i < len(vaults); i += f.cfg.AddressesPerQuery {
				chunk := vaults[i:min(len(vaults), i+f.cfg.AddressesPerQuery)]
				ws, err := f.rpc.FilterLogs(ctx, ethereum.FilterQuery{
					FromBlock: new(big.Int).SetUint64(from), ToBlock: new(big.Int).SetUint64(to),
					Addresses: chunk, Topics: [][]common.Hash{{store.WithdrawnTopic}},
				})
				if err != nil {
					return false, err
				}
				for _, l := range ws {
					if len(l.Topics) > 0 && l.Topics[0] == store.WithdrawnTopic && slicesContains(chunk, l.Address) {
						logs = append(logs, l)
					}
				}
			}
		}
	}
	raw, err := f.rawLogs(ctx, from, to, logs)
	if err != nil {
		return false, err
	}
	if err := f.st.CommitTransfers(store.TransferBatch{From: from, To: to, Tokens: lagging, Withdrawn: withdrawn,
		Logs: raw}); err != nil {
		return false, err
	}
	f.logger.Info("backfilled money history", "from", from, "to", to, "cursor", cur.Block, "tokens", len(lagging),
		"withdrawn", withdrawn, "logs", len(raw))
	f.rangeSize = min(f.cfg.MaxBlockRange, 2*f.rangeSize)
	return true, nil
}

func slicesContains(as []common.Address, a common.Address) bool {
	for _, x := range as {
		if x == a {
			return true
		}
	}
	return false
}

// rawLogs sorts and deduplicates logs below the cursor and adds their block times, checking each log's block hash
// against the canonical block.
func (f *Follower) rawLogs(ctx context.Context, from, to uint64, logs []types.Log) ([]store.RawLog, error) {
	sort.SliceStable(logs, func(i, j int) bool {
		if logs[i].BlockNumber != logs[j].BlockNumber {
			return logs[i].BlockNumber < logs[j].BlockNumber
		}
		return logs[i].Index < logs[j].Index
	})
	blocks := map[uint64]Block{}
	var out []store.RawLog
	for i, l := range logs {
		if l.Removed || l.BlockNumber < from || l.BlockNumber > to {
			return nil, errInconsistent
		}
		if i > 0 && l.BlockNumber == logs[i-1].BlockNumber && l.Index == logs[i-1].Index {
			if l.TxHash != logs[i-1].TxHash {
				return nil, errInconsistent
			}
			continue
		}
		b, ok := blocks[l.BlockNumber]
		if !ok {
			var err error
			if b, err = f.rpc.BlockByNumber(ctx, l.BlockNumber); err != nil {
				return nil, err
			}
			blocks[l.BlockNumber] = b
		}
		if b.Hash != l.BlockHash {
			return nil, errInconsistent
		}
		out = append(out, store.RawLog{Address: l.Address, Topics: l.Topics, Data: l.Data, Block: l.BlockNumber,
			BlockHash: l.BlockHash, BlockTime: b.Time, TxHash: l.TxHash, TxIndex: l.TxIndex, Index: l.Index})
	}
	return out, nil
}

// Selectors of the ERC-20 and Chainlink reads.
var (
	selDecimals        = []byte{0x31, 0x3c, 0xe5, 0x67}
	selSymbol          = []byte{0x95, 0xd8, 0x9b, 0x41}
	selBalanceOf       = []byte{0x70, 0xa0, 0x82, 0x31}
	selLatestRoundData = []byte{0xfe, 0xaf, 0x96, 0x8c}
	selGetRoundData    = []byte{0x9a, 0x6f, 0xc8, 0xf5}
)

// isRevert reports whether a call error is the contract's answer (a revert) rather than a transport failure.
func isRevert(err error) bool {
	var de rpc.DataError
	if errors.As(err, &de) {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "revert")
}

// readTokenMeta reads symbol and decimals of up to MetaPerStep tracked tokens without stored metadata. A revert or
// an unusable answer is stored as unreadable; a transport error is retried on a later step. Each step starts after
// the last token the previous step tried, so tokens whose reads keep failing cannot starve the others.
func (f *Follower) readTokenMeta(ctx context.Context) {
	mc := f.cfg.Money
	if mc.Calls == nil {
		return
	}
	all := f.trackedTokens(nil)
	start := 0
	for i, t := range all {
		if t == f.metaLast {
			start = i + 1
			break
		}
	}
	tried := 0
	for n := 0; n < len(all) && tried < mc.MetaPerStep; n++ {
		t := all[(start+n)%len(all)]
		if _, ok := f.st.TokenMeta(t); ok {
			continue
		}
		tried++
		f.metaLast = t
		m, err := ReadTokenMeta(ctx, mc.Calls, t)
		if err != nil {
			f.logger.Warn("token metadata read failed; retrying later", "token", t.Hex(), "error", f.cfg.RedactError(err))
			continue
		}
		if err := f.st.CommitTokenMeta(m); err != nil {
			f.logger.Warn("storing token metadata failed", "token", t.Hex(), "error", err.Error())
		}
	}
}

var stringType, _ = abi.NewType("string", "", nil)

// ReadTokenMeta reads a token's decimals and symbol at the latest block. It returns an error only for a transport
// failure; a revert, an empty answer, or decimals above 36 give status unreadable.
func ReadTokenMeta(ctx context.Context, c Caller, token common.Address) (store.TokenMeta, error) {
	m := store.TokenMeta{Token: token, Symbol: "TOKEN", Status: store.MetaUnreadable}
	out, err := c.CallContract(ctx, ethereum.CallMsg{To: &token, Data: selDecimals}, nil)
	if err != nil && !isRevert(err) {
		return m, err
	}
	if err != nil || len(out) != 32 {
		return m, nil
	}
	d := new(big.Int).SetBytes(out)
	if d.Cmp(big.NewInt(36)) > 0 {
		return m, nil
	}
	m.Decimals, m.Status = uint8(d.Uint64()), store.MetaOK
	out, err = c.CallContract(ctx, ethereum.CallMsg{To: &token, Data: selSymbol}, nil)
	if err != nil && !isRevert(err) {
		return m, err
	}
	if err == nil {
		m.Symbol = store.SanitizeSymbol(decodeSymbol(out))
	}
	return m, nil
}

// decodeSymbol reads an ABI string, or a bytes32 padded with zeros as some older tokens return.
func decodeSymbol(b []byte) string {
	if vals, err := (abi.Arguments{{Type: stringType}}).Unpack(b); err == nil && len(vals) == 1 {
		if s, ok := vals[0].(string); ok {
			return s
		}
	}
	if len(b) == 32 {
		return strings.TrimRight(string(b), "\x00")
	}
	return ""
}

// Balances reads balanceOf for a vault's tokens at a block and caches the answers for the newest block asked.
type Balances struct {
	calls Caller
	mu    sync.Mutex
	block uint64
	cache map[[2]common.Address]*big.Int
}

// NewBalances returns a balance reader.
func NewBalances(c Caller) *Balances {
	return &Balances{calls: c, cache: map[[2]common.Address]*big.Int{}}
}

// Read returns balanceOf(vault) of each token at block. Answers for one block are cached; asking for a newer block
// drops the cache.
func (b *Balances) Read(ctx context.Context, vault common.Address, tokens []common.Address, block uint64) (map[common.Address]*big.Int, error) {
	out := map[common.Address]*big.Int{}
	for _, t := range tokens {
		b.mu.Lock()
		if block > b.block {
			b.block, b.cache = block, map[[2]common.Address]*big.Int{}
		}
		v, ok := b.cache[[2]common.Address{vault, t}]
		current := block == b.block
		b.mu.Unlock()
		if !ok {
			tok := t
			data := append(append([]byte{}, selBalanceOf...), common.LeftPadBytes(vault.Bytes(), 32)...)
			res, err := b.calls.CallContract(ctx, ethereum.CallMsg{To: &tok, Data: data}, new(big.Int).SetUint64(block))
			if err != nil {
				return nil, fmt.Errorf("balanceOf %s: %w", t.Hex(), err)
			}
			if len(res) != 32 {
				return nil, fmt.Errorf("balanceOf %s: answer of %d bytes", t.Hex(), len(res))
			}
			v = new(big.Int).SetBytes(res)
			if current {
				b.mu.Lock()
				if block == b.block {
					b.cache[[2]common.Address{vault, t}] = v
				}
				b.mu.Unlock()
			}
		}
		out[t] = new(big.Int).Set(v)
	}
	return out, nil
}
