package store

import (
	"math/big"
	"slices"
	"strings"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
)

// Fills returns the ledger of a grant set's fills on one vault: every Executed event of the vault whose grant is in
// grantIDs, in chain order, with per-grant sums of amountIn and amountOut, the count, the newest fill's block, and
// the fingerprint over the fills' transaction hashes (costbasis.Fingerprint). grantIDs are canonical decimal strings
// (no leading zeros); the ledger lists them sorted ascending by value and de-duplicated, and ByGrant has one entry
// for each, in that order, including grants without fills. IndexedBlock is the last fully processed block, and
// FromBlock the lowest creation block among the listed grants the indexer knows, each 0 when unknown.
//
// It reads one consistent snapshot under the read lock, from the Executed events already applied, so it costs no
// chain RPC. found is false for a vault the factory did not create.
func (s *Store) Fills(addr common.Address, grantIDs []string) (l costbasis.Ledger, found bool) {
	ids := append([]string{}, grantIDs...)
	slices.SortFunc(ids, compareDecimal)
	ids = slices.Compact(ids)

	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return costbasis.Ledger{}, false
	}
	l = costbasis.Ledger{
		Vault: addr, Grants: ids, ByGrant: make([]costbasis.GrantTotals, len(ids)), Fills: []costbasis.LedgerFill{},
	}
	if s.st.cursor != nil {
		l.IndexedBlock = s.st.cursor.Block
	}
	type sums struct{ in, out *big.Int }
	pos := make(map[string]int, len(ids))
	acc := make([]sums, len(ids))
	for i, id := range ids {
		pos[id] = i
		acc[i] = sums{new(big.Int), new(big.Int)}
		if g := v.grants[id]; g != nil && (l.FromBlock == 0 || g.CreatedBlock < l.FromBlock) {
			l.FromBlock = g.CreatedBlock
		}
	}
	for _, e := range v.executions {
		i, ok := pos[e.GrantID]
		if !ok {
			continue
		}
		// Execution amounts are big.Int.String() output of a parsed uint256, so they always parse.
		in, _ := new(big.Int).SetString(e.AmountIn, 10)
		out, _ := new(big.Int).SetString(e.AmountOut, 10)
		acc[i].in.Add(acc[i].in, in)
		acc[i].out.Add(acc[i].out, out)
		l.ByGrant[i].Count++
		l.Fills = append(l.Fills, costbasis.LedgerFill{
			GrantID: e.GrantID, TokenIn: e.TokenIn, TokenOut: e.TokenOut, AmountIn: e.AmountIn, AmountOut: e.AmountOut,
			Block: e.Block, BlockTime: e.BlockTime, TxHash: e.TxHash, LogIndex: e.LogIndex,
		})
		l.Fingerprint = costbasis.Extend(l.Fingerprint, e.TxHash)
		l.LastBlock = e.Block
	}
	for i, id := range ids {
		l.ByGrant[i].GrantID = id
		l.ByGrant[i].AmountIn = acc[i].in.String()
		l.ByGrant[i].AmountOut = acc[i].out.String()
	}
	l.Count = len(l.Fills)
	return l, true
}

// compareDecimal orders canonical decimal strings by value.
func compareDecimal(a, b string) int {
	if len(a) != len(b) {
		return len(a) - len(b)
	}
	return strings.Compare(a, b)
}
