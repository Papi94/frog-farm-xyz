// Package fills reconciles a Farmhand's book of fills with the chain before a sale that depends on its cost basis.
//
// The runner's book entries come from the receipts it already read when it traded: the Executed event in each
// confirmed receipt. Reconciliation costs no chain RPC in the normal case. The Reconciler compares the book's totals
// (fill count, raw sums per grant, and the rolling fingerprint of fill transaction hashes, see costbasis.Fingerprint)
// with the indexer's running totals for the same grants, read once over the loopback read API:
//
//   - match: it records an agreed checkpoint (the indexer's block, the count, the sums, and the fingerprint) in its
//     state file, and the sale may go ahead;
//   - the indexer is behind: the indexer's fills are a prefix of the book and every newer book fill is in a block the
//     indexer has not processed yet. It holds with no RPC and checks again on a later tick;
//   - mismatch: it reads the vault's Executed events for the grants with eth_getLogs, from the block after the last
//     agreed checkpoint (or, before any checkpoint, from the grants' creation block, never from genesis) to the chain
//     head, in chunks of MaxRange blocks. It rebuilds the book's fills from them and holds; the next check must agree
//     with the indexer before a sale goes ahead;
//   - the indexer cannot be read: it holds with no RPC. Buys never wait for it.
//
// Every outcome that is not a match fails closed: the runner holds the sale with basis-unverified.
package fills

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Outcome codes recorded in audit.BasisCheck.Outcome.
const (
	OutcomeMatch         = "match"
	OutcomeIndexerDown   = "indexer-unreachable"
	OutcomeIndexerBad    = "indexer-invalid"
	OutcomeIndexerBehind = "indexer-behind"
	OutcomeRebuilt       = "rebuilt-from-chain"
	OutcomeChainFailed   = "chain-read-failed"
	OutcomeNoStart       = "no-scan-start"
	// OutcomePending: a sent trade\'s outcome is not known yet. No sale goes ahead while one is.
	OutcomePending = "trade-pending"
)

// Ledgers reads the indexer's fills for a grant set on a vault: the totals alone, or with every fill.
type Ledgers interface {
	Ledger(ctx context.Context, v common.Address, grants []*big.Int, withFills bool) (costbasis.Ledger, error)
}

// Receipts reads one transaction's receipt. *ethclient.Client satisfies it.
type Receipts interface {
	TransactionReceipt(ctx context.Context, txHash common.Hash) (*types.Receipt, error)
}

// Nonces reads an account's nonce at a block, nil for the latest. *ethclient.Client satisfies it.
type Nonces interface {
	NonceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (uint64, error)
}

// Logs is the chain surface a rebuild needs. *ethclient.Client satisfies it.
type Logs interface {
	HeaderByNumber(ctx context.Context, number *big.Int) (*types.Header, error)
	FilterLogs(ctx context.Context, q ethereum.FilterQuery) ([]types.Log, error)
}

// Reconciler checks one unit's book: one vault, one asset, its buy and sell grants.
type Reconciler struct {
	Vault common.Address
	// Asset is the book's asset symbol, for rebuilt trades.
	Asset string
	// BuyGrant spends the stable for the asset; SellGrant spends the asset. Either may be nil.
	BuyGrant, SellGrant *big.Int
	Ledgers             Ledgers
	Logs                Logs
	// Receipts settles trades whose receipt the runner did not read in time. Nil leaves them pending, which holds
	// every sale.
	Receipts Receipts
	// Nonces and Operator settle a pending trade that can never land: one with no receipt whose nonce the operator's
	// mined nonce has passed, because another transaction used it (it was dropped and replaced). Nil leaves such a
	// trade pending.
	Nonces   Nonces
	Operator common.Address
	// ReplaceBlocks is how many blocks apart two observations of a replaced trade must be before it is settled; zero
	// means 5. The first observation is never enough on its own, so a lagging replica cannot settle a trade that
	// landed.
	ReplaceBlocks uint64
	// MaxRange is the largest eth_getLogs block range; zero means 2000.
	MaxRange uint64
	// StatePath is the checkpoint file. Empty keeps the checkpoint in memory only.
	StatePath string
	Now       func() time.Time

	cp     *Checkpoint
	loaded bool
	// seen is the head at which each pending trade was first seen replaced, by transaction.
	seen map[string]uint64
}

// Checkpoint is the last state the book and the indexer agreed on: every fill of Grants through Block.
type Checkpoint struct {
	Grants      []string          `json:"grants"`
	Block       uint64            `json:"block"`
	Count       int               `json:"count"`
	Fingerprint common.Hash       `json:"fingerprint"`
	In          map[string]string `json:"in"`
	Out         map[string]string `json:"out"`
	At          time.Time         `json:"at"`
}

// Result is a reconciliation's answer.
type Result struct {
	OK bool
	// Rebuilt, when non-nil, is the book with its live fills replaced by the chain's; the runner adopts it.
	Rebuilt []sdk.Trade
	Record  audit.BasisCheck
}

func (r *Reconciler) grants() []*big.Int {
	var out []*big.Int
	for _, g := range []*big.Int{r.BuyGrant, r.SellGrant} {
		if g != nil {
			out = append(out, g)
		}
	}
	return out
}

func (r *Reconciler) grantKey() []string {
	var out []string
	for _, g := range r.grants() {
		out = append(out, g.String())
	}
	sort.Strings(out)
	return out
}

func (r *Reconciler) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

// Checkpoint returns the current agreed checkpoint, loading it from StatePath on first use.
func (r *Reconciler) Checkpoint() *Checkpoint {
	r.load()
	if r.cp == nil {
		return nil
	}
	c := *r.cp
	return &c
}

func (r *Reconciler) load() {
	if r.loaded {
		return
	}
	r.loaded = true
	if r.StatePath == "" {
		return
	}
	b, err := os.ReadFile(r.StatePath)
	if err != nil {
		return
	}
	var c Checkpoint
	if json.Unmarshal(b, &c) != nil || strings.Join(c.Grants, ",") != strings.Join(r.grantKey(), ",") {
		return // another grant set's checkpoint does not bound this one's scan
	}
	r.cp = &c
}

func (r *Reconciler) save(t costbasis.Totals, block uint64) error {
	c := &Checkpoint{Grants: r.grantKey(), Block: block, Count: t.Count, Fingerprint: t.Fingerprint, In: strs(t.In), Out: strs(t.Out),
		At: r.now().UTC()}
	r.cp, r.loaded = c, true
	if r.StatePath == "" {
		return nil
	}
	b, err := json.Marshal(c)
	if err != nil {
		return err
	}
	tmp := r.StatePath + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, r.StatePath)
}

func (c *Checkpoint) totals() costbasis.Totals {
	t := costbasis.Totals{Count: c.Count, Fingerprint: c.Fingerprint, LastBlock: c.Block, In: map[string]*big.Int{}, Out: map[string]*big.Int{}}
	for k, v := range c.In {
		t.In[k], _ = new(big.Int).SetString(v, 10)
	}
	for k, v := range c.Out {
		t.Out[k], _ = new(big.Int).SetString(v, 10)
	}
	return t
}

func strs(m map[string]*big.Int) map[string]string {
	out := map[string]string{}
	for k, v := range m {
		out[k] = v.String()
	}
	return out
}

// BookFills returns the book's live, filled trades as grant fills, in book order. A filled trade without a known
// transaction hash, or on a side without a grant, is an error: such a book cannot be reconciled.
func (r *Reconciler) BookFills(book []sdk.Trade) ([]costbasis.GrantFill, error) {
	var out []costbasis.GrantFill
	for _, t := range book {
		if t.DryRun || !t.Filled || t.Asset != r.Asset {
			continue
		}
		g := r.BuyGrant
		if t.Side == sdk.ActionSell {
			g = r.SellGrant
		}
		if g == nil || t.Amount == nil || t.Out == nil || !isHash(t.TxHash) {
			return nil, errors.New("a filled trade has no grant, amounts, or transaction hash")
		}
		out = append(out, costbasis.GrantFill{GrantID: g.String(), AmountIn: t.Amount, AmountOut: t.Out,
			TxHash: common.HexToHash(t.TxHash), Block: t.Block})
	}
	return out, nil
}

var hashPattern = regexp.MustCompile(`^0x[0-9a-fA-F]{64}$`)

func isHash(s string) bool { return hashPattern.MatchString(s) }

// Pending reports whether the book has a live trade on the asset whose outcome is not known: sent, with no receipt
// read yet.
func (r *Reconciler) Pending(book []sdk.Trade) bool {
	for _, t := range book {
		if r.pending(t) {
			return true
		}
	}
	return false
}

func (r *Reconciler) pending(t sdk.Trade) bool {
	return t.Pending && !t.Filled && !t.DryRun && t.Asset == r.Asset
}

// Resolve reads the receipt of every pending trade in the book, one targeted eth_getTransactionReceipt each, and
// settles the ones that have one: a confirmed receipt with an Executed event of the unit's grants becomes a fill with
// the event's exact amounts and block, and a reverted one, or one without such an event, is no longer pending. A
// trade without a receipt stays pending. It returns the book, whether it changed, and the counts.
func (r *Reconciler) Resolve(ctx context.Context, book []sdk.Trade, head uint64) ([]sdk.Trade, audit.PendingCheck) {
	out := append([]sdk.Trade(nil), book...)
	var pc audit.PendingCheck
	for i, t := range out {
		if !r.pending(t) {
			continue
		}
		pc.Checked++
		if r.Receipts == nil || !isHash(t.TxHash) {
			pc.Unknown++
			continue
		}
		rc, err := r.Receipts.TransactionReceipt(ctx, common.HexToHash(t.TxHash))
		if err != nil || rc == nil {
			if r.replaced(ctx, t, head) {
				t.Pending = false
				out[i] = t
				pc.Replaced++
				continue
			}
			pc.Unknown++
			continue
		}
		t.Pending = false
		if rc.BlockNumber != nil {
			t.Block = rc.BlockNumber.Uint64()
		}
		evs, perr := vault.ParseExecuted(r.Vault, rc.Logs)
		if rc.Status == types.ReceiptStatusSuccessful && perr == nil {
			for _, e := range evs {
				if r.mine(e.GrantID) && e.AmountIn != nil && e.AmountOut != nil {
					t.Amount, t.Out, t.Filled = new(big.Int).Set(e.AmountIn), new(big.Int).Set(e.AmountOut), true
					break
				}
			}
		}
		if t.Filled {
			pc.Landed++
		} else {
			pc.Failed++
		}
		out[i] = t
	}
	return out, pc
}

// replaced reports whether a trade without a receipt can never land: the operator's mined nonce is past its nonce,
// so another transaction took that nonce, and the receipt is still not found. One observation is never enough, because
// the nonce and the receipt may come from different, lagging replicas: the same observation must hold again on a
// later call at least ReplaceBlocks blocks of head later. head is the runner's latest block; with head unknown (0) a
// trade is never settled as replaced.
func (r *Reconciler) replaced(ctx context.Context, t sdk.Trade, head uint64) bool {
	if r.Nonces == nil || t.Nonce == nil || r.Operator == (common.Address{}) || head == 0 {
		return false
	}
	mined, err := r.Nonces.NonceAt(ctx, r.Operator, nil)
	if err != nil || mined <= *t.Nonce {
		delete(r.seen, t.TxHash)
		return false
	}
	rc, err := r.Receipts.TransactionReceipt(ctx, common.HexToHash(t.TxHash))
	if !errors.Is(err, ethereum.NotFound) || rc != nil {
		delete(r.seen, t.TxHash)
		return false
	}
	need := r.ReplaceBlocks
	if need == 0 {
		need = 5
	}
	first, ok := r.seen[t.TxHash]
	if !ok {
		if r.seen == nil {
			r.seen = map[string]uint64{}
		}
		r.seen[t.TxHash] = head
		return false
	}
	return head >= first+need
}

// Verify reconciles book with the indexer's totals and, on a mismatch, the chain. trigger names why it ran, such as
// pre-sell or new-fill, and head is the runner's latest block, which caps the checkpoint (0 when unknown). It never
// passes while a trade's outcome is unknown.
func (r *Reconciler) Verify(ctx context.Context, book []sdk.Trade, trigger string, head uint64) Result {
	r.load()
	res := Result{Record: audit.BasisCheck{Trigger: trigger, Grants: r.grantKey()}}
	if cp := r.cp; cp != nil {
		res.Record.CheckpointBlock = cp.Block
	}
	if r.Pending(book) {
		res.Record.Outcome = OutcomePending
		return res
	}
	local, err := r.BookFills(book)
	if err != nil {
		res.Record.Outcome, res.Record.Detail = OutcomeIndexerBad, "book: "+err.Error()
		local = nil
	}
	lt := costbasis.TotalsOf(local)
	res.Record.Book = view(lt)

	// The totals alone: one small read, whatever the history's length.
	ledger, err := r.Ledgers.Ledger(ctx, r.Vault, r.grants(), false)
	if err != nil {
		res.Record.Outcome, res.Record.Detail = OutcomeIndexerDown, "indexer: "+err.Error()
		return res
	}
	it, ok := ledger.Totals()
	if !ok {
		res.Record.Outcome = OutcomeIndexerBad
		return res
	}
	iv := view(it)
	res.Record.Indexer = &iv
	res.Record.IndexedBlock = ledger.IndexedBlock
	if res.Record.Outcome == "" && lt.Equal(it) {
		// The checkpoint is the newest agreed fill's block, never past the runner's own head.
		block := ledger.LastBlock
		if head > 0 && block > head {
			block = head
		}
		if err := r.save(it, block); err != nil {
			res.Record.Detail = "checkpoint not saved: " + err.Error()
		}
		res.OK, res.Record.Outcome, res.Record.CheckpointBlock = true, OutcomeMatch, block
		return res
	}
	if res.Record.Outcome == "" && r.behind(local, it, ledger.IndexedBlock) {
		res.Record.Outcome = OutcomeIndexerBehind
		return res
	}

	// A mismatch: rebuild from the chain, from the last agreed checkpoint. The indexer's list is read only when the
	// book no longer matches the checkpoint's prefix.
	var idx []costbasis.GrantFill
	if cp := r.cp; cp != nil && cp.Block > 0 && !(cp.Count <= len(local) && costbasis.TotalsOf(local[:cp.Count]).Equal(cp.totals())) {
		if full, err := r.Ledgers.Ledger(ctx, r.Vault, r.grants(), true); err == nil {
			idx = ledgerFills(full)
			ledger.Fills = full.Fills
		}
	}
	prefix, from, ok := r.scanStart(local, idx, ledger.FromBlock)
	if !ok {
		res.Record.Outcome = OutcomeNoStart
		return res
	}
	logs, chainHead, err := r.scan(ctx, from)
	res.Record.ScanFrom, res.Record.ScanTo = from, chainHead
	if err != nil {
		res.Record.Outcome, res.Record.Detail = OutcomeChainFailed, "chain: "+err.Error()
		return res
	}
	chain := append(append([]costbasis.GrantFill(nil), prefix...), logs...)
	ct := costbasis.TotalsOf(chain)
	cv := view(ct)
	res.Record.Chain = &cv
	res.Record.Outcome = OutcomeRebuilt
	res.Rebuilt = r.rebuild(ctx, book, chain, ledger)
	if ct.Equal(it) {
		block := ledger.LastBlock
		if head > 0 && block > head {
			block = head
		}
		if err := r.save(it, block); err != nil {
			res.Record.Detail = "checkpoint not saved: " + err.Error()
		}
	}
	return res
}

// behind reports whether the indexer's fills are a prefix of the book and every later book fill is in a block the
// indexer has not processed.
func (r *Reconciler) behind(local []costbasis.GrantFill, it costbasis.Totals, indexed uint64) bool {
	if it.Count >= len(local) || !costbasis.TotalsOf(local[:it.Count]).Equal(it) {
		return false
	}
	for _, f := range local[it.Count:] {
		if f.Block == 0 || f.Block <= indexed {
			return false
		}
	}
	return true
}

// scanStart returns the agreed fills before the scan and the first block to scan: after the checkpoint, whose fills
// come from the book or the indexer's list when either still matches it, else from the grants' creation block with
// no prefix. It never starts at genesis: with neither, it fails.
func (r *Reconciler) scanStart(local, idx []costbasis.GrantFill, fromBlock uint64) ([]costbasis.GrantFill, uint64, bool) {
	if cp := r.cp; cp != nil && cp.Block > 0 {
		want := cp.totals()
		if cp.Count <= len(local) && costbasis.TotalsOf(local[:cp.Count]).Equal(want) {
			return local[:cp.Count], cp.Block + 1, true
		}
		if idx != nil && cp.Count <= len(idx) && costbasis.TotalsOf(idx[:cp.Count]).Equal(want) {
			return idx[:cp.Count], cp.Block + 1, true
		}
	}
	if fromBlock > 0 {
		return nil, fromBlock, true
	}
	return nil, 0, false
}

func ledgerFills(l costbasis.Ledger) []costbasis.GrantFill {
	out := make([]costbasis.GrantFill, 0, len(l.Fills))
	for _, f := range l.Fills {
		in, ok1 := new(big.Int).SetString(f.AmountIn, 10)
		o, ok2 := new(big.Int).SetString(f.AmountOut, 10)
		if !ok1 || !ok2 {
			return nil
		}
		out = append(out, costbasis.GrantFill{GrantID: f.GrantID, AmountIn: in, AmountOut: o, TxHash: f.TxHash, Block: f.Block})
	}
	return out
}

// scan reads the Executed events of the grants on the vault from block from to the head, in MaxRange chunks.
func (r *Reconciler) scan(ctx context.Context, from uint64) ([]costbasis.GrantFill, uint64, error) {
	if r.Logs == nil {
		return nil, 0, errors.New("no chain log reader")
	}
	h, err := r.Logs.HeaderByNumber(ctx, nil)
	if err != nil {
		return nil, 0, err
	}
	head := h.Number.Uint64()
	step := r.MaxRange
	if step == 0 {
		step = 2000
	}
	var ids []common.Hash
	for _, g := range r.grants() {
		ids = append(ids, common.BigToHash(g))
	}
	var out []costbasis.GrantFill
	for lo := from; lo <= head; lo += step {
		hi := min(lo+step-1, head)
		logs, err := r.Logs.FilterLogs(ctx, ethereum.FilterQuery{FromBlock: new(big.Int).SetUint64(lo), ToBlock: new(big.Int).SetUint64(hi),
			Addresses: []common.Address{r.Vault}, Topics: [][]common.Hash{{vault.ABI.Events["Executed"].ID}, ids}})
		if err != nil {
			return nil, head, err
		}
		sort.SliceStable(logs, func(i, j int) bool {
			if logs[i].BlockNumber != logs[j].BlockNumber {
				return logs[i].BlockNumber < logs[j].BlockNumber
			}
			return logs[i].Index < logs[j].Index
		})
		for i := range logs {
			l := logs[i]
			if l.Removed {
				continue
			}
			ev, err := vault.ParseExecuted(r.Vault, []*types.Log{&l})
			if err != nil {
				return nil, head, err
			}
			for _, e := range ev {
				if !r.mine(e.GrantID) {
					continue
				}
				out = append(out, costbasis.GrantFill{GrantID: e.GrantID.String(), AmountIn: e.AmountIn, AmountOut: e.AmountOut,
					TxHash: l.TxHash, Block: l.BlockNumber})
			}
		}
	}
	return out, head, nil
}

func (r *Reconciler) mine(id *big.Int) bool {
	for _, g := range r.grants() {
		if g.Cmp(id) == 0 {
			return true
		}
	}
	return false
}

// rebuild replaces the book's live filled trades with the chain's fills. A trade keeps its time when its
// transaction is in the book; a fill the book never saw takes its block time from the indexer's list, when read. Live trades
// that are not fills (pending or reverted) stay for pacing unless the chain filled them; dry-run trades stay.
func (r *Reconciler) rebuild(ctx context.Context, book []sdk.Trade, chain []costbasis.GrantFill, l costbasis.Ledger) []sdk.Trade {
	times := map[common.Hash]time.Time{}
	for _, f := range l.Fills {
		if f.BlockTime > 0 {
			times[f.TxHash] = time.Unix(int64(f.BlockTime), 0).UTC()
		}
	}
	filled := map[common.Hash]bool{}
	for _, f := range chain {
		filled[f.TxHash] = true
	}
	var out []sdk.Trade
	for _, t := range book {
		if isHash(t.TxHash) {
			times[common.HexToHash(t.TxHash)] = t.Time
		}
		switch {
		case t.Asset != r.Asset || t.DryRun:
			out = append(out, t)
		case t.Filled:
		case isHash(t.TxHash) && filled[common.HexToHash(t.TxHash)]:
		default:
			out = append(out, t)
		}
	}
	// A fill the book never saw takes its block's time, from the indexer's list or one header read, so a sale is never
	// dated before the settings it was made under. It is never earlier than the fill before it in chain order, so the
	// book keeps chain order and the fingerprint over it matches the chain's.
	for _, f := range chain {
		if _, ok := times[f.TxHash]; ok || r.Logs == nil || f.Block == 0 {
			continue
		}
		if h, err := r.Logs.HeaderByNumber(ctx, new(big.Int).SetUint64(f.Block)); err == nil && h != nil && h.Time > 0 {
			times[f.TxHash] = time.Unix(int64(h.Time), 0).UTC()
		}
	}
	var prev time.Time
	for _, f := range chain {
		side := sdk.ActionBuy
		if r.SellGrant != nil && f.GrantID == r.SellGrant.String() && (r.BuyGrant == nil || f.GrantID != r.BuyGrant.String()) {
			side = sdk.ActionSell
		}
		at, ok := times[f.TxHash]
		switch {
		case ok && !at.Before(prev):
		case !prev.IsZero():
			at = prev
		case !ok:
			at = r.now()
		}
		prev = at
		out = append(out, sdk.Trade{Time: at, Side: side, Asset: r.Asset, Amount: new(big.Int).Set(f.AmountIn),
			Out: new(big.Int).Set(f.AmountOut), Filled: true, TxHash: f.TxHash.Hex(), Block: f.Block})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Time.Before(out[j].Time) })
	return out
}

func view(t costbasis.Totals) audit.BasisTotals {
	return audit.BasisTotals{Count: t.Count, Fingerprint: t.Fingerprint.Hex(), In: strs(t.In), Out: strs(t.Out)}
}

// IndexerClient reads GET /v1/vaults/{vault}/fills from the indexer read API.
type IndexerClient struct {
	// BaseURL is the read API origin, such as http://127.0.0.1:8545, without a trailing path.
	BaseURL string
	HTTP    *http.Client
}

// Ledger implements Ledgers. Without fills it asks for the totals alone (fills=none); with fills it reads every
// page of the list.
func (c IndexerClient) Ledger(ctx context.Context, v common.Address, grants []*big.Int, withFills bool) (costbasis.Ledger, error) {
	ids := make([]string, len(grants))
	for i, g := range grants {
		ids[i] = g.String()
	}
	q := url.Values{"grants": {strings.Join(ids, ",")}}
	if !withFills {
		q.Set("fills", "none")
		return c.page(ctx, v, q)
	}
	var all []costbasis.LedgerFill
	q.Set("limit", "200")
	for offset := 0; ; {
		q.Set("offset", strconv.Itoa(offset))
		l, err := c.page(ctx, v, q)
		if err != nil {
			return costbasis.Ledger{}, err
		}
		all = append(all, l.Fills...)
		if l.NextOffset == nil || *l.NextOffset <= offset || len(all) > l.Count {
			l.Fills, l.NextOffset = all, nil
			if len(all) != l.Count {
				return costbasis.Ledger{}, errors.New("indexer fill pages do not add up")
			}
			return l, nil
		}
		offset = *l.NextOffset
	}
}

func (c IndexerClient) page(ctx context.Context, v common.Address, q url.Values) (costbasis.Ledger, error) {
	hc := c.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	u, err := url.JoinPath(strings.TrimRight(c.BaseURL, "/"), "v1", "vaults", strings.ToLower(v.Hex()), "fills")
	if err != nil {
		return costbasis.Ledger{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u+"?"+q.Encode(), nil)
	if err != nil {
		return costbasis.Ledger{}, err
	}
	resp, err := hc.Do(req)
	if err != nil {
		return costbasis.Ledger{}, errors.New("indexer unreachable")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return costbasis.Ledger{}, fmt.Errorf("indexer answered %d", resp.StatusCode)
	}
	var l costbasis.Ledger
	dec := json.NewDecoder(http.MaxBytesReader(nil, resp.Body, 1<<20))
	if err := dec.Decode(&l); err != nil {
		return costbasis.Ledger{}, errors.New("indexer answer does not decode")
	}
	if l.Vault != v {
		return costbasis.Ledger{}, errors.New("indexer answered for another vault")
	}
	return l, nil
}
