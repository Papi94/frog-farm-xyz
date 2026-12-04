package byo

import (
	"math"
	"slices"
)

// Tightens reports whether built is a grant the browser's "Tighten and sign" can build from the proposed grant: the
// same adapter, tokens, and route hashes in the same order, with the owner free to lower the limits. Exactly:
//
//	1 <= built.maxAmountPerTrade <= proposed.maxAmountPerTrade
//	built.maxAmountPerTrade <= built.totalBudget <= proposed.totalBudget
//	built.expiry <= proposed.expiry
//	1 <= built.maxExecutionsPerWindow <= proposed.maxExecutionsPerWindow
//	proposed.windowSeconds <= built.windowSeconds <= 2^32-1
//
// These are the rules of tighten in apps/web/src/lib/byo/proposal.ts. schemas/byo/tighten-vectors.json pins them for
// both implementations. The indexer uses Tightens to decide that an indexed GrantCreated executed a proposal.
//
// The browser also refuses to build a grant whose expiry is not after the latest block's time. That checks the chain
// clock when the owner signs, not the grant's shape, so Tightens leaves it out; the vault refuses such a grant.
func Tightens(proposed, built GrantParams) bool {
	if proposed.MaxAmountPerTrade == nil || proposed.TotalBudget == nil || built.MaxAmountPerTrade == nil ||
		built.TotalBudget == nil {
		return false
	}
	return built.Adapter == proposed.Adapter && built.TokenIn == proposed.TokenIn && built.TokenOut == proposed.TokenOut &&
		slices.Equal(built.RouteHashes, proposed.RouteHashes) &&
		built.MaxAmountPerTrade.Sign() > 0 && built.MaxAmountPerTrade.Cmp(proposed.MaxAmountPerTrade) <= 0 &&
		built.TotalBudget.Cmp(built.MaxAmountPerTrade) >= 0 && built.TotalBudget.Cmp(proposed.TotalBudget) <= 0 &&
		built.Expiry <= proposed.Expiry &&
		built.MaxExecutionsPerWindow >= 1 && built.MaxExecutionsPerWindow <= proposed.MaxExecutionsPerWindow &&
		built.WindowSeconds >= proposed.WindowSeconds && uint64(built.WindowSeconds) <= math.MaxUint32
}
