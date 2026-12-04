package costbasis

import (
	"math/big"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// Fingerprint is the rolling keccak chain over fill transaction hashes in chain order:
//
//	fp0 = 32 zero bytes
//	fpN = keccak256(fp(N-1) ‖ txHashN)
//
// The runner and the indexer each compute it over the same grants' fills; equal fingerprints and equal sums mean
// the two saw the same fills in the same order.
func Fingerprint(txHashes []common.Hash) common.Hash {
	var fp common.Hash
	for _, h := range txHashes {
		fp = Extend(fp, h)
	}
	return fp
}

// Extend adds one fill's transaction hash to a fingerprint.
func Extend(fp, txHash common.Hash) common.Hash {
	return crypto.Keccak256Hash(fp[:], txHash[:])
}

// GrantTotals are the running sums of one grant's fills: their count and the raw amountIn and amountOut.
type GrantTotals struct {
	GrantID   string `json:"grantId"`
	Count     int    `json:"count"`
	AmountIn  string `json:"amountIn"`
	AmountOut string `json:"amountOut"`
}

// LedgerFill is one Executed event as the fills endpoint serves it.
type LedgerFill struct {
	GrantID   string         `json:"grantId"`
	TokenIn   common.Address `json:"tokenIn"`
	TokenOut  common.Address `json:"tokenOut"`
	AmountIn  string         `json:"amountIn"`
	AmountOut string         `json:"amountOut"`
	Block     uint64         `json:"block"`
	BlockTime uint64         `json:"blockTime"`
	TxHash    common.Hash    `json:"txHash"`
	LogIndex  uint           `json:"logIndex"`
}

// Ledger is the indexer's view of a grant set's fills on one vault: GET /v1/vaults/{vault}/fills?grants=1,2, with
// fills=none for the totals alone or offset and limit for a page of the list. Fills are in chain order (block, then
// log index), and Fingerprint covers all of them.
type Ledger struct {
	Vault  common.Address `json:"vault"`
	Grants []string       `json:"grants"`
	// IndexedBlock is the last block the indexer has fully processed.
	IndexedBlock uint64 `json:"indexedBlock"`
	// FromBlock is the lowest creation block among the listed grants the indexer knows, or 0 when it knows none. No
	// fill of these grants can be older, so a chain rescan never needs to start before it.
	FromBlock   uint64        `json:"fromBlock"`
	Count       int           `json:"count"`
	LastBlock   uint64        `json:"lastBlock"`
	Fingerprint common.Hash   `json:"fingerprint"`
	ByGrant     []GrantTotals `json:"byGrant"`
	// Fills is one page of the fills (offset and limit, at most 200), or empty with fills=none. Count and the totals
	// always cover all of them. NextOffset is the next page's offset, or null on the last page.
	Fills      []LedgerFill `json:"fills"`
	NextOffset *int         `json:"nextOffset"`
}

// Totals are one side of a reconciliation: the fill count, the raw sums per grant, the fingerprint, and the newest
// fill's block.
type Totals struct {
	Count       int
	Fingerprint common.Hash
	LastBlock   uint64
	// In and Out are keyed by decimal grant ID.
	In, Out map[string]*big.Int
}

// Equal reports whether two totals agree exactly: count, fingerprint, and every grant's raw sums. LastBlock is not
// compared, because the runner's book may not know the block of a fill whose receipt it never read.
func (t Totals) Equal(o Totals) bool {
	if t.Count != o.Count || t.Fingerprint != o.Fingerprint {
		return false
	}
	return sumsEqual(t.In, o.In) && sumsEqual(t.Out, o.Out)
}

func sumsEqual(a, b map[string]*big.Int) bool {
	keys := map[string]bool{}
	for k := range a {
		keys[k] = true
	}
	for k := range b {
		keys[k] = true
	}
	for k := range keys {
		x, y := a[k], b[k]
		if x == nil {
			x = new(big.Int)
		}
		if y == nil {
			y = new(big.Int)
		}
		if x.Cmp(y) != 0 {
			return false
		}
	}
	return true
}

// GrantFill is a fill with its grant, as reconciliation counts it.
type GrantFill struct {
	GrantID   string
	AmountIn  *big.Int
	AmountOut *big.Int
	TxHash    common.Hash
	Block     uint64
}

// TotalsOf sums fills, in chain order.
func TotalsOf(fills []GrantFill) Totals {
	t := Totals{In: map[string]*big.Int{}, Out: map[string]*big.Int{}}
	for _, f := range fills {
		t.Count++
		t.Fingerprint = Extend(t.Fingerprint, f.TxHash)
		t.LastBlock = max(t.LastBlock, f.Block)
		add(t.In, f.GrantID, f.AmountIn)
		add(t.Out, f.GrantID, f.AmountOut)
	}
	return t
}

// Totals returns the ledger's totals, or false when a sum is not a decimal integer.
func (l Ledger) Totals() (Totals, bool) {
	t := Totals{Count: l.Count, Fingerprint: l.Fingerprint, LastBlock: l.LastBlock, In: map[string]*big.Int{}, Out: map[string]*big.Int{}}
	for _, g := range l.ByGrant {
		in, ok1 := new(big.Int).SetString(g.AmountIn, 10)
		out, ok2 := new(big.Int).SetString(g.AmountOut, 10)
		if !ok1 || !ok2 {
			return Totals{}, false
		}
		add(t.In, g.GrantID, in)
		add(t.Out, g.GrantID, out)
	}
	return t, true
}

func add(m map[string]*big.Int, k string, v *big.Int) {
	if v == nil {
		return
	}
	if m[k] == nil {
		m[k] = new(big.Int)
	}
	m[k].Add(m[k], v)
}
