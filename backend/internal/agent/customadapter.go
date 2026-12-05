package agent

import (
	"context"
	"fmt"
	"math/big"
	"path/filepath"
	"strings"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Custom adapters (agent-built adapters, BYO scope 7). The binary trades only through pinned adapters, with one
// exception on testnets: an adapter the owner enabled on their own vault after this agent proposed it
// (propose_adapter), named by a grant the owner signed. Every one of these must hold, read at the latest block:
//
//   - the chain is a testnet (a mainnet always refuses an unpinned adapter, as before);
//   - the vault's isAdapterEnabled(adapter) is true;
//   - keccak256 of the adapter's runtime code equals the codehash of this agent's own saved adapter.enable request
//     for the vault, or else the indexer's adapters.v1 watch for the vault reports it ok with that same codehash;
//   - the route bytes are an explicit route argument or one of the saved request's routeVectors, never derived, and
//     the vault's isRouteAllowed(grantId, keccak256(route)) is true;
//   - both tokens are allowed on the vault with the price check on, so the vault's own oracle floor bounds every
//     trade. There is no venue quoter for a custom adapter: the floor is the expected output, and execute_trade never
//     sends without an eth_call simulation of vault.execute that meets it.
const (
	// CustomAdapterName names an owner-enabled custom adapter in tool results.
	CustomAdapterName = "custom-adapter-owner-enabled"
	// BlockAdapterChanged: the adapter's code no longer hashes to the codehash this agent proposed.
	BlockAdapterChanged = "adapter-changed"
	// BlockAdapterUnverified: no saved proposal of this agent and no ok indexer watch vouch for the adapter's code.
	BlockAdapterUnverified = "adapter-codehash-unverified"
	// BlockRouteRequired: neither a route argument nor a saved route vector is allowed on the grant.
	BlockRouteRequired = "route-required"
	// CheckCustomAdapter is the decision report check that names an owner-enabled custom adapter.
	CheckCustomAdapter = "custom-adapter-owner-enabled"
	// CheckAdapterCodehash is the decision report check that the adapter's code matched its codehash.
	CheckAdapterCodehash = "adapter-codehash-match"
)

// routeArg parses an optional route argument: 0x-prefixed hex bytes, or nil when absent.
func routeArg(s, field string) ([]byte, *ToolError) {
	if s == "" {
		return nil, nil
	}
	b, err := hexutil.Decode(strings.ToLower(s))
	if err != nil || len(b) == 0 {
		return nil, &ToolError{Code: CodeInvalidArguments, Field: field}
	}
	return b, nil
}

// adaptersDir holds this agent's signed adapter.enable requests, one per chain, vault and adapter.
const adaptersDir = "adapters"

func adapterRecordName(chainID uint64, v, adapter common.Address) string {
	return fmt.Sprintf("%d-%s-%s.json", chainID, hexAddr(v), hexAddr(adapter))
}

// saveAdapterProposal keeps the signed adapter.enable request, so a later trade can check the adapter's code against
// the codehash this agent proposed and use its route vectors. It is public data.
func (a *Agent) saveAdapterProposal(adapter common.Address, request []byte) *ToolError {
	dir, terr := a.stateSubdir(adaptersDir)
	if terr != nil {
		return terr
	}
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	if err := reporter.WriteFileAtomic(filepath.Join(dir, adapterRecordName(a.o.Chain.ChainID, a.o.Vault, adapter)), request, 0o600); err != nil {
		return fail(CodeStateUnavailable)
	}
	return nil
}

// loadAdapterProposal returns this agent's saved adapter.enable payload for the adapter, or nil. The saved request
// must verify for this chain and vault and be signed by this agent's operator key.
func (a *Agent) loadAdapterProposal(adapter common.Address) *byo.AdapterEnable {
	dir := a.o.Actions.StateDir
	op := a.o.Keys.Operator()
	if dir == "" || op == nil {
		return nil
	}
	a.act.mu.Lock()
	b, err := readLimited(filepath.Join(dir, adaptersDir, adapterRecordName(a.o.Chain.ChainID, a.o.Vault, adapter)))
	a.act.mu.Unlock()
	if err != nil || b == nil {
		return nil
	}
	// The record is evidence only if it is this agent's own signed request: the signature verifies for this chain
	// (the EIP-712 domain binds the chain ID and the vault), it is an adapter.enable signed by this agent's operator
	// key as operator and proposer, and its vault and adapter, in the signed message and the payload, are these. A
	// file planted in the state directory by anyone without the operator key, or copied from another vault, chain or
	// adapter, fails one of these and is ignored.
	v, err := byo.VerifyProposalRequest(b, a.o.Chain.ChainID)
	if err != nil || v.Proposal.Kind != byo.KindAdapterEnable || v.Parsed.Adapter == nil ||
		v.Proposal.Operator != *op || v.Proposal.Proposer != *op || v.Proposal.Vault != a.o.Vault ||
		v.Parsed.Adapter.Vault != a.o.Vault || v.Parsed.Adapter.ChainID != a.o.Chain.ChainID ||
		v.Parsed.Adapter.Adapter != adapter {
		return nil
	}
	return v.Parsed.Adapter
}

// customAdapter is a resolved owner-enabled custom adapter for one grant.
type customAdapter struct {
	codehash common.Hash
	// source is proposal (this agent's saved request) or indexer (the indexer's ok watch).
	source string
}

// resolveCustom applies the custom-adapter rules to a grant whose adapter the manifest does not pin. It returns the
// adapter and route, or a blocker code. routeArg is the caller's explicit route, or nil. enabled is the vault's
// isAdapterEnabled for the grant's adapter.
func (a *Agent) resolveCustom(ctx context.Context, vc *vault.Client, id *big.Int, g vault.Grant, enabled bool,
	routeArg []byte) (*customAdapter, []byte, string, *ToolError) {
	if !a.o.Chain.Testnet {
		return nil, nil, BlockAdapterNotPinned, nil
	}
	if !enabled {
		// Not owner-enabled: the exception does not apply, so it is simply an unpinned adapter.
		return nil, nil, BlockAdapterNotPinned, nil
	}
	cr, ok := a.o.RPC.(codeReader)
	if !ok {
		return nil, nil, "", fail(CodeRPCUnavailable)
	}
	code, err := cr.CodeAt(ctx, g.Adapter, nil)
	if err != nil {
		return nil, nil, "", fail(CodeRPCUnavailable)
	}
	if len(code) == 0 {
		return nil, nil, BlockAdapterChanged, nil
	}
	h := crypto.Keccak256Hash(code)
	ca := &customAdapter{codehash: h}
	saved := a.loadAdapterProposal(g.Adapter)
	switch {
	case saved != nil && saved.Codehash == h:
		ca.source = "proposal"
	case saved != nil:
		return nil, nil, BlockAdapterChanged, nil
	case a.indexerVouches(ctx, g.Adapter, h):
		ca.source = "indexer"
	default:
		return nil, nil, BlockAdapterUnverified, nil
	}
	candidates := [][]byte{}
	if routeArg != nil {
		candidates = append(candidates, routeArg)
	} else if saved != nil {
		candidates = saved.RouteVectors
	}
	for _, r := range candidates {
		allowed, err := vc.IsRouteAllowed(ctx, id, vault.RouteHash(r))
		if err != nil {
			return nil, nil, "", fail(CodeRPCUnavailable)
		}
		if allowed {
			return ca, r, "", nil
		}
	}
	if routeArg != nil {
		return ca, nil, BlockRouteNotAllowed, nil
	}
	return ca, nil, BlockRouteRequired, nil
}

// indexerVouches reports whether the indexer's adapters.v1 watch lists the adapter as enabled on this vault with
// status ok and the given codehash. The indexer is untrusted: it can only confirm what the agent read itself.
func (a *Agent) indexerVouches(ctx context.Context, adapter common.Address, h common.Hash) bool {
	if a.o.Indexer == nil {
		return false
	}
	var page struct {
		ChainID uint64 `json:"chainId"`
		Vault   string `json:"vault"`
		Items   []struct {
			Adapter  string  `json:"adapter"`
			Codehash *string `json:"codehash"`
			Observed *string `json:"observedCodehash"`
			Status   string  `json:"status"`
		} `json:"items"`
	}
	if err := a.o.Indexer.get(ctx, "/v1/vaults/"+hexAddr(a.o.Vault)+"/adapters", &page); err != nil {
		return false
	}
	if page.ChainID != a.o.Chain.ChainID || !strings.EqualFold(page.Vault, a.o.Vault.Hex()) {
		return false
	}
	want := hexHash(h)
	for _, it := range page.Items {
		if strings.EqualFold(it.Adapter, adapter.Hex()) && it.Status == "ok" && it.Codehash != nil && *it.Codehash == want &&
			it.Observed != nil && *it.Observed == want {
			return true
		}
	}
	return false
}
