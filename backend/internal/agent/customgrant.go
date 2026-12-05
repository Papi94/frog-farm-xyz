package agent

import (
	"bytes"
	"context"
	"slices"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// propose_permission codes for a grant through an agent-built adapter.
const (
	// CodePairNotProposed: the grant's tokenIn and tokenOut are not a pair of that request.
	CodePairNotProposed = "pair-not-proposed"
	// CodeRouteNotProposed: the route argument is not one of that request's routeVectors.
	CodeRouteNotProposed = "route-not-proposed"
	// CodeOraclePolicy: a token's price check has no feed, no staleness bound, or a spread above
	// DefaultCustomMaxSpreadBps; the owner's review refuses such a grant (oracle-policy).
	CodeOraclePolicy = "oracle-policy"
)

// DefaultCustomMaxSpreadBps is the widest per-token spread the owner's review accepts for a grant through an
// agent-built adapter (the web's DEFAULT_SPREAD_BPS).
const DefaultCustomMaxSpreadBps = 100

// customProposedGrant builds the grant of a permit.grant, permit.change or pairing that names an agent-built
// adapter the manifest does not pin. It runs only on testnets, and every one of these must hold, read at the
// proposal's block:
//
//   - this agent's own saved adapter.enable request for the vault and adapter exists (propose_adapter with the same
//     state directory) and still verifies;
//   - tokenIn and tokenOut are one of its pairs (the tokens need not be pinned);
//   - the route is one of its routeVectors: the route argument, or else the only vector that fits (for
//     uniswap-v3-path, the vector from tokenIn to tokenOut; for custom, the only vector). It is never derived;
//   - the vault has the adapter enabled, and its code still hashes to the request's codehash;
//   - the vault allows both tokens with the price check on, a feed, a staleness bound, and a spread of at most
//     DefaultCustomMaxSpreadBps.
//
// The route hash is keccak256 of the vector bytes, as the owner's review matches it against the request. There is no
// stable-side rule: a lending adapter trades a stable for its receipt token. It returns the grant and the stateHash
// inputs (both token configs, the adapter flag).
func (a *Agent) customProposedGrant(ctx context.Context, in proposeArgs, at *vault.Client, head *types.Header) (
	*byo.GrantParams, []byo.TokenState, []byo.AdapterState, *ToolError) {
	adapter := common.HexToAddress(in.Adapter)
	saved := a.loadAdapterProposal(adapter)
	if saved == nil {
		// No saved request of this agent (check the state directory): the exception does not apply, so it is simply
		// an unpinned adapter.
		return nil, nil, nil, &ToolError{Code: CodeAdapterNotPinned, Field: "/adapter"}
	}
	tin, tout := common.HexToAddress(in.TokenIn), common.HexToAddress(in.TokenOut)
	if tin == tout {
		return nil, nil, nil, &ToolError{Code: CodeInvalidArguments, Field: "/tokenOut"}
	}
	if !slices.Contains(saved.Pairs, byo.AdapterPair{TokenIn: tin, TokenOut: tout}) {
		return nil, nil, nil, &ToolError{Code: CodePairNotProposed, Field: "/tokenOut"}
	}
	route, terr := proposalRoute(saved, in.Route, tin, tout)
	if terr != nil {
		return nil, nil, nil, terr
	}
	maxPer, terr := amount(in.MaxAmountPerTrade, "/maxAmountPerTrade")
	if terr != nil {
		return nil, nil, nil, terr
	}
	budget, terr := amount(in.TotalBudget, "/totalBudget")
	if terr != nil {
		return nil, nil, nil, terr
	}
	if maxPer.Cmp(budget) > 0 {
		return nil, nil, nil, &ToolError{Code: CodeInvalidArguments, Field: "/maxAmountPerTrade"}
	}

	enabled, err := at.IsAdapterEnabled(ctx, adapter)
	if err != nil {
		return nil, nil, nil, fail(CodeRPCUnavailable)
	}
	if !enabled {
		return nil, nil, nil, &ToolError{Code: BlockAdapterDisabled, Field: "/adapter"}
	}
	cr, ok := a.o.RPC.(codeReader)
	if !ok {
		return nil, nil, nil, fail(CodeRPCUnavailable)
	}
	code, err := cr.CodeAt(ctx, adapter, head.Number)
	if err != nil {
		return nil, nil, nil, fail(CodeRPCUnavailable)
	}
	if crypto.Keccak256Hash(code) != saved.Codehash {
		return nil, nil, nil, &ToolError{Code: BlockAdapterChanged, Field: "/adapter"}
	}
	var tokens []byo.TokenState
	for _, side := range []struct {
		t     common.Address
		field string
	}{{tin, "/tokenIn"}, {tout, "/tokenOut"}} {
		cfg, err := at.GetToken(ctx, side.t)
		if err != nil {
			return nil, nil, nil, fail(CodeRPCUnavailable)
		}
		switch {
		case !cfg.Allowed:
			return nil, nil, nil, &ToolError{Code: BlockTokenNotAllowed, Field: side.field}
		case cfg.OracleCheckDisabled:
			return nil, nil, nil, &ToolError{Code: CodeOracleUnchecked, Field: side.field}
		case cfg.Feed == (common.Address{}) || cfg.MaxStaleness == 0 || cfg.MaxSpreadBps > DefaultCustomMaxSpreadBps:
			return nil, nil, nil, &ToolError{Code: CodeOraclePolicy, Field: side.field}
		}
		tokens = append(tokens, byo.TokenState{Token: side.t, Allowed: cfg.Allowed, OracleCheckDisabled: cfg.OracleCheckDisabled,
			Feed: cfg.Feed, MaxSpreadBps: cfg.MaxSpreadBps, MaxStaleness: cfg.MaxStaleness})
	}
	g := &byo.GrantParams{
		Adapter: adapter, TokenIn: tin, TokenOut: tout, MaxAmountPerTrade: maxPer, TotalBudget: budget,
		Expiry: head.Time + uint64(*in.ExpiryDays)*86400, MaxExecutionsPerWindow: uint32(*in.MaxExecutionsPerWindow),
		WindowSeconds: uint32(*in.WindowSeconds), RouteHashes: []common.Hash{vault.RouteHash(route)},
	}
	return g, tokens, []byo.AdapterState{{Adapter: adapter, Enabled: true}}, nil
}

// proposalRoute picks the grant's route from the agent's own adapter.enable request: the route argument when given,
// which must be one of its routeVectors, or else the only vector that fits the pair.
func proposalRoute(saved *byo.AdapterEnable, arg string, tin, tout common.Address) ([]byte, *ToolError) {
	if arg != "" {
		r, terr := routeArg(arg, "/route")
		if terr != nil {
			return nil, terr
		}
		for _, v := range saved.RouteVectors {
			if bytes.Equal(v, r) {
				// A uniswap-v3-path vector must also run from this grant's tokenIn to its tokenOut.
				if saved.RouteEncoding == byo.RouteEncodingUniswapV3Path && !v3PathFor(v, tin, tout) {
					return nil, &ToolError{Code: CodeRouteNotProposed, Field: "/route"}
				}
				return v, nil
			}
		}
		return nil, &ToolError{Code: CodeRouteNotProposed, Field: "/route"}
	}
	var fits [][]byte
	for _, v := range saved.RouteVectors {
		if saved.RouteEncoding != byo.RouteEncodingUniswapV3Path || v3PathFor(v, tin, tout) {
			fits = append(fits, v)
		}
	}
	if len(fits) != 1 {
		return nil, &ToolError{Code: BlockRouteRequired, Field: "/route"}
	}
	return fits[0], nil
}

// signGrantProposal signs a permit.grant for the agent's own operator and returns its /inbox/ link. It names no
// existing grant, so only the operator key signs it.
func (a *Agent) signGrantProposal(ctx context.Context, in proposeArgs, out ProposalResult, g *byo.GrantParams,
	tokens []byo.TokenState, adapters []byo.AdapterState, head *types.Header) (any, *ToolError) {
	op := a.o.Keys.Operator()
	if op == nil {
		return nil, fail(CodeSignerNotConfigured)
	}
	if a.o.Chain.IsHouseOperator(*op) {
		return nil, fail(CodeHouseOperator)
	}
	payload, err := ProposalPayload(byo.KindPermitGrant, nil, g, in.Reason)
	if err != nil {
		return nil, &ToolError{Code: CodeInvalidArguments, Field: "/reason"}
	}
	now := uint64(a.o.Now().Unix())
	nonce, terr := a.nextNonce(proposalNonceKey(a.o.Chain.ChainID, a.o.Vault, *op), now)
	if terr != nil {
		return nil, terr
	}
	p := byo.Proposal{
		Vault: a.o.Vault, Operator: *op, Proposer: *op, Nonce: nonce, IssuedAt: now,
		ExpiresAt: now + byo.DefaultProposalLifetime, Kind: byo.KindPermitGrant, BasedOnBlock: head.Number.Uint64(),
		StateHash: byo.StateHash(nil, tokens, adapters),
	}
	link, _, err := BuildProposal(a.o.Chain.ChainID, a.o.Chain.AppBaseURL, p, payload, a.o.Keys.OperatorKey(), nil)
	if err != nil {
		return nil, fail(CodeSignerNotConfigured)
	}
	n, b, sh := u64(nonce), u64(p.BasedOnBlock), hexHash(p.StateHash)
	out.Link, out.Operator, out.Proposer = link, hexAddr(*op), hexAddr(*op)
	out.Nonce, out.BasedOnBlock, out.StateHash = &n, &b, &sh
	out.IssuedAt, out.ExpiresAt = u64(p.IssuedAt), u64(p.ExpiresAt)
	out.PayloadHash = hexHash(byo.PayloadHash(payload))
	if rep := a.o.Keys.Reporter(); rep != nil && *rep != *op {
		out.Reporter = hexAddrPtr(rep)
		out.Fingerprint = fingerprintOut(byo.FingerprintOf(a.o.Chain.ChainID, a.o.Vault, *op, *rep))
	}
	return out, nil
}

// v3PathFor reports whether v is a Uniswap v3 path from tin to tout.
func v3PathFor(v []byte, tin, tout common.Address) bool {
	return len(v) >= 43 && (len(v)-20)%23 == 0 && common.BytesToAddress(v[:20]) == tin && common.BytesToAddress(v[len(v)-20:]) == tout
}
