package agent

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"math/big"
	"strings"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// propose_permission kinds. pair_and_grant is a pairing link whose embedded initial proposal is a permit.grant.
const (
	ProposePairAndGrant = "pair_and_grant"
	ProposeGrant        = byo.KindPermitGrant
	ProposeChange       = byo.KindPermitChange
	ProposeRevoke       = byo.KindPermitRevoke
)

// Delivery says how a request reaches the owner. Tonight every request is a fragment link (PLAN D10); the indexer
// inbox comes in wave 3.
const DeliveryDeepLinkOnly = "deep-link-only"

// Proposal codes.
const (
	CodeTokenNotPinned   = "token-not-pinned"
	CodeAdapterNotPinned = "adapter-not-pinned"
	CodeRouteNotPinned   = "route-not-pinned"
	CodeNoStableSide     = "no-stable-side"
	CodeOracleUnchecked  = "oracle-unchecked"
	CodeOperatorsDiffer  = "operators-differ"
	CodeAppNotConfigured = "app-not-configured"
)

// FingerprintOut is the 4-word pairing fingerprint. The owner matches it on the pairing page.
type FingerprintOut struct {
	Words          [4]string `json:"words"`
	OperatorSuffix string    `json:"operatorSuffix"`
	Display        string    `json:"display"`
	Hash           string    `json:"hash"`
}

func fingerprintOut(f byo.Fingerprint) *FingerprintOut {
	return &FingerprintOut{Words: f.Words, OperatorSuffix: f.OperatorSuffix, Display: f.String(), Hash: hexHash(f.Hash)}
}

// ProposedGrant echoes the typed grant the link carries, with pinned symbols.
type ProposedGrant struct {
	Adapter                string   `json:"adapter"`
	AdapterName            string   `json:"adapterName"`
	TokenIn                TokenRef `json:"tokenIn"`
	TokenOut               TokenRef `json:"tokenOut"`
	MaxAmountPerTrade      string   `json:"maxAmountPerTrade"`
	TotalBudget            string   `json:"totalBudget"`
	Expiry                 string   `json:"expiry"`
	MaxExecutionsPerWindow uint32   `json:"maxExecutionsPerWindow"`
	WindowSeconds          uint32   `json:"windowSeconds"`
	RouteHashes            []string `json:"routeHashes"`
}

// ProposalResult is the propose_permission result. Link opens in the Frog Farm app, where the owner reviews the
// typed fields and signs one ordinary transaction. The agent never holds or uses the owner's key.
type ProposalResult struct {
	Kind         string `json:"kind"`
	ProposalKind string `json:"proposalKind"`
	Delivery     string `json:"delivery"`
	Link         string `json:"link"`
	// Fingerprint is the pairing fingerprint of (chain, vault, operator, reporter). It is null when the agent has no
	// reporter key.
	Fingerprint  *FingerprintOut `json:"fingerprint"`
	Operator     string          `json:"operator"`
	Reporter     *string         `json:"reporter"`
	Proposer     string          `json:"proposer"`
	Nonce        *string         `json:"nonce"`
	IssuedAt     string          `json:"issuedAt"`
	ExpiresAt    string          `json:"expiresAt"`
	BasedOnBlock *string         `json:"basedOnBlock"`
	StateHash    *string         `json:"stateHash"`
	PayloadHash  string          `json:"payloadHash"`
	GrantIDs     []string        `json:"grantIds"`
	Grant        *ProposedGrant  `json:"grant"`
	ReasonCode   *string         `json:"reasonCode"`
}

type proposeArgs struct {
	Vault                  string          `json:"vault"`
	Kind                   string          `json:"kind"`
	ReplaceGrantIDs        []string        `json:"replaceGrantIds"`
	GrantIDs               []string        `json:"grantIds"`
	TokenIn                string          `json:"tokenIn"`
	TokenOut               string          `json:"tokenOut"`
	Adapter                string          `json:"adapter"`
	MaxAmountPerTrade      string          `json:"maxAmountPerTrade"`
	TotalBudget            string          `json:"totalBudget"`
	ExpiryDays             *int            `json:"expiryDays"`
	MaxExecutionsPerWindow *int            `json:"maxExecutionsPerWindow"`
	WindowSeconds          *int            `json:"windowSeconds"`
	Route                  string          `json:"route"`
	Reason                 json.RawMessage `json:"reason"`
}

// grantJSON and payloadJSON fix the member order of proposal payloads, as schemas/byo/gen writes them.
type grantJSON struct {
	Adapter                string   `json:"adapter"`
	TokenIn                string   `json:"tokenIn"`
	TokenOut               string   `json:"tokenOut"`
	MaxAmountPerTrade      string   `json:"maxAmountPerTrade"`
	TotalBudget            string   `json:"totalBudget"`
	Expiry                 string   `json:"expiry"`
	MaxExecutionsPerWindow uint32   `json:"maxExecutionsPerWindow"`
	WindowSeconds          uint32   `json:"windowSeconds"`
	RouteHashes            []string `json:"routeHashes"`
}

type payloadJSON struct {
	SchemaVersion   string          `json:"schemaVersion"`
	Kind            string          `json:"kind"`
	ReplaceGrantIDs []string        `json:"replaceGrantIds,omitempty"`
	GrantIDs        []string        `json:"grantIds,omitempty"`
	Grant           *grantJSON      `json:"grant,omitempty"`
	Reason          json.RawMessage `json:"reason,omitempty"`
}

// ProposalPayload returns the exact payload bytes of a permit.grant, permit.change, or permit.revoke: compact JSON
// with lowercase addresses and hashes, members in schema order, and the reason as given. grantIDs are the replaced
// grants of a permit.change or the revoked grants of a permit.revoke. The bytes pass byo.ValidatePayload, or it
// returns that error.
func ProposalPayload(kind string, grantIDs []*big.Int, g *byo.GrantParams, reason json.RawMessage) ([]byte, error) {
	p := payloadJSON{SchemaVersion: byo.SchemaVersion, Kind: kind}
	ids := make([]string, 0, len(grantIDs))
	for _, id := range grantIDs {
		ids = append(ids, id.String())
	}
	switch kind {
	case byo.KindPermitChange:
		p.ReplaceGrantIDs = ids
	case byo.KindPermitRevoke:
		p.GrantIDs = ids
	}
	if g != nil {
		gj := grantJSON{
			Adapter: hexAddr(g.Adapter), TokenIn: hexAddr(g.TokenIn), TokenOut: hexAddr(g.TokenOut),
			MaxAmountPerTrade: dec(g.MaxAmountPerTrade), TotalBudget: dec(g.TotalBudget), Expiry: u64(g.Expiry),
			MaxExecutionsPerWindow: g.MaxExecutionsPerWindow, WindowSeconds: g.WindowSeconds, RouteHashes: []string{},
		}
		for _, h := range g.RouteHashes {
			gj.RouteHashes = append(gj.RouteHashes, hexHash(h))
		}
		p.Grant = &gj
	}
	if len(reason) > 0 {
		var buf bytes.Buffer
		if err := json.Compact(&buf, reason); err != nil {
			return nil, err
		}
		p.Reason = buf.Bytes()
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(p); err != nil {
		return nil, err
	}
	b := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if _, err := byo.ValidatePayload(kind, b); err != nil {
		return nil, err
	}
	return b, nil
}

// BuildPairing signs a pairing with both of the agent's keys and returns its /agents/pair/ link and bundle bytes. The
// result verifies with byo.VerifyPairingBundle. A bundle carries typed fields only.
func BuildPairing(chainID uint64, appBaseURL string, p byo.Pairing, operatorKey, reporterKey *ecdsa.PrivateKey,
	initialProposal []byte) (link string, bundle []byte, err error) {
	pb, err := byo.SignPairing(chainID, p, operatorKey, reporterKey, initialProposal)
	if err != nil {
		return "", nil, err
	}
	return byo.PairingLink(appBaseURL, pb)
}

// BuildProposal signs a proposal as its proposer and returns its /inbox/ link and request bytes. A reporter
// proposer passes the operator's authorization. The result verifies with byo.VerifyProposalRequest.
func BuildProposal(chainID uint64, appBaseURL string, p byo.Proposal, payload []byte, key *ecdsa.PrivateKey,
	authorization *report.AuthorizationRequest) (link string, request []byte, err error) {
	req, err := byo.SignProposal(chainID, p, payload, key, authorization)
	if err != nil {
		return "", nil, err
	}
	return byo.InboxLink(appBaseURL, req)
}

// proposePermission builds an owner-reviewed request. It sends nothing: the link's fragment never reaches a server.
//
//   - pair_and_grant: a pairing signed by the operator and reporter keys, embedding a permit.grant for the operator;
//   - permit.change: replace the operator's grants replaceGrantIds with a new grant;
//   - permit.revoke: revoke the operator's grants grantIds.
//
// A proposed grant uses only pinned tokens, one of them the pinned stable, a pinned adapter, and the route hash the
// agent derives from the manifest; the browser checks the same against its own manifest. permit.change and
// permit.revoke commit to the vault state at the latest block through stateHash.
func (a *Agent) proposePermission(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in proposeArgs
	if terr := decodeArgs(args, &in); terr != nil {
		return nil, terr
	}
	if a.o.Keys.Operator() == nil && a.o.Keys.Reporter() == nil {
		return nil, fail(CodeSignerNotConfigured)
	}
	if a.o.Chain.AppBaseURL == "" {
		return nil, fail(CodeAppNotConfigured)
	}
	if len(in.Reason) > 0 {
		var r payloadReason
		if err := json.Unmarshal(in.Reason, &r); err != nil {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: "/reason"}
		}
		spec, err := reportSpecs()
		if err != nil {
			return nil, fail(CodeStateUnavailable)
		}
		if f := spec.catalog.check(r, "reason"); f != "" {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: "/reason" + f}
		}
	}
	needGrant := in.Kind != ProposeRevoke
	present := map[string]bool{
		"/replaceGrantIds": len(in.ReplaceGrantIDs) > 0, "/grantIds": len(in.GrantIDs) > 0,
		"/tokenIn": in.TokenIn != "", "/tokenOut": in.TokenOut != "", "/adapter": in.Adapter != "",
		"/maxAmountPerTrade": in.MaxAmountPerTrade != "", "/totalBudget": in.TotalBudget != "",
		"/expiryDays": in.ExpiryDays != nil, "/maxExecutionsPerWindow": in.MaxExecutionsPerWindow != nil,
		"/windowSeconds": in.WindowSeconds != nil, "/route": in.Route != "",
	}
	grantFields := []string{"/tokenIn", "/tokenOut", "/maxAmountPerTrade", "/totalBudget", "/expiryDays", "/maxExecutionsPerWindow", "/windowSeconds"}
	var required, refused []string
	switch in.Kind {
	case ProposePairAndGrant, ProposeGrant:
		required, refused = grantFields, []string{"/replaceGrantIds", "/grantIds"}
	case ProposeChange:
		required, refused = append([]string{"/replaceGrantIds"}, grantFields...), []string{"/grantIds"}
	case ProposeRevoke:
		required = []string{"/grantIds"}
		refused = append([]string{"/replaceGrantIds", "/adapter", "/route"}, grantFields...)
	default:
		return nil, &ToolError{Code: CodeInvalidArguments, Field: "/kind"}
	}
	for _, f := range required {
		if !present[f] {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: f}
		}
	}
	for _, f := range refused {
		if present[f] {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: f}
		}
	}

	head, terr := a.head(ctx)
	if terr != nil {
		return nil, terr
	}
	// Every vault read below is pinned to this block, the proposal's basedOnBlock.
	at := vault.NewClient(atBlock{a.o.RPC, head.Number}, a.o.Vault)
	var g *byo.GrantParams
	var tokens []byo.TokenState
	var adapters []byo.AdapterState
	var pinnedAdapter Adapter
	custom := false
	if needGrant && in.Adapter != "" && a.o.Chain.Testnet {
		_, pinned := a.o.Chain.Adapter(common.HexToAddress(in.Adapter))
		custom = !pinned
	}
	if custom {
		// An owner-enabled agent-built adapter on a testnet (customgrant.go).
		var terr *ToolError
		if g, tokens, adapters, terr = a.customProposedGrant(ctx, in, at, head); terr != nil {
			return nil, terr
		}
		pinnedAdapter = Adapter{Name: CustomAdapterName, Address: g.Adapter, Tier: 2}
	} else if in.Route != "" {
		// A route is taken only from an agent-built adapter's own proposal; pinned adapters use the manifest route.
		return nil, &ToolError{Code: CodeInvalidArguments, Field: "/route"}
	}
	if needGrant && !custom {
		// A permit.change that names no adapter keeps the adapter of the grants it replaces (defaultAdapter).
		var keep *common.Address
		if in.Kind == ProposeChange && in.Adapter == "" {
			var terr *ToolError
			if keep, terr = replacedAdapter(ctx, at, in.ReplaceGrantIDs); terr != nil {
				return nil, terr
			}
		}
		var terr *ToolError
		g, pinnedAdapter, terr = a.proposedGrant(in, head.Time, keep, func(ad common.Address) (bool, error) {
			return at.IsAdapterEnabled(ctx, ad)
		})
		if terr != nil {
			return nil, terr
		}
		for _, t := range []common.Address{g.TokenIn, g.TokenOut} {
			cfg, err := at.GetToken(ctx, t)
			if err != nil {
				return nil, fail(CodeRPCUnavailable)
			}
			// A token whose price check is off has an on-chain price bound only through a guarded adapter. An agent
			// never proposes a grant without one, on any chain: the owner may still choose it in the app.
			if cfg.Allowed && cfg.OracleCheckDisabled && pinnedAdapter.Guarded {
				// A guarded adapter in its production profile refuses every swap while the check is off.
				venue := &minout.Venue{Caller: atBlock{a.o.RPC, head.Number}}
				if required, _ := venue.OracleRequired(ctx, pinnedAdapter.Address); required {
					return nil, &ToolError{Code: minout.HoldOracleCheckRequired, Field: "/adapter"}
				}
			}
			if cfg.Allowed && cfg.OracleCheckDisabled && !pinnedAdapter.Guarded {
				field := "/tokenIn"
				if t == g.TokenOut {
					field = "/tokenOut"
				}
				return nil, &ToolError{Code: CodeOracleUnchecked, Field: field}
			}
			tokens = append(tokens, byo.TokenState{Token: t, Allowed: cfg.Allowed, OracleCheckDisabled: cfg.OracleCheckDisabled,
				Feed: cfg.Feed, MaxSpreadBps: cfg.MaxSpreadBps, MaxStaleness: cfg.MaxStaleness})
		}
		enabled, err := at.IsAdapterEnabled(ctx, g.Adapter)
		if err != nil {
			return nil, fail(CodeRPCUnavailable)
		}
		adapters = []byo.AdapterState{{Adapter: g.Adapter, Enabled: enabled}}
	}

	out := ProposalResult{
		Kind: in.Kind, ProposalKind: in.Kind, Delivery: DeliveryDeepLinkOnly, GrantIDs: []string{},
	}
	if len(in.Reason) > 0 {
		var r payloadReason
		_ = json.Unmarshal(in.Reason, &r)
		out.ReasonCode = &r.Code
	}
	if g != nil {
		out.Grant = &ProposedGrant{
			Adapter: hexAddr(g.Adapter), AdapterName: pinnedAdapter.Name, TokenIn: a.tokenRef(g.TokenIn), TokenOut: a.tokenRef(g.TokenOut),
			MaxAmountPerTrade: g.MaxAmountPerTrade.String(), TotalBudget: g.TotalBudget.String(), Expiry: u64(g.Expiry),
			MaxExecutionsPerWindow: g.MaxExecutionsPerWindow, WindowSeconds: g.WindowSeconds, RouteHashes: []string{hexHash(g.RouteHashes[0])},
		}
	}
	if in.Kind == ProposeGrant {
		return a.signGrantProposal(ctx, in, out, g, tokens, adapters, head)
	}
	now := uint64(a.o.Now().Unix())

	if in.Kind == ProposePairAndGrant {
		op, rep := a.o.Keys.Operator(), a.o.Keys.Reporter()
		if op == nil || rep == nil {
			return nil, fail(CodeSignerNotConfigured)
		}
		if a.o.Chain.IsHouseOperator(*op) {
			return nil, fail(CodeHouseOperator)
		}
		payload, err := ProposalPayload(byo.KindPermitGrant, nil, g, in.Reason)
		if err != nil {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: "/reason"}
		}
		p := byo.Pairing{Vault: a.o.Vault, Operator: *op, Reporter: *rep, IssuedAt: now, ExpiresAt: now + byo.MaxPairingLifetime}
		link, _, err := BuildPairing(a.o.Chain.ChainID, a.o.Chain.AppBaseURL, p, a.o.Keys.OperatorKey(), a.o.Keys.ReporterKey(), payload)
		if err != nil {
			return nil, fail(CodeSignerNotConfigured)
		}
		out.ProposalKind = byo.KindPermitGrant
		out.Link, out.Operator, out.Reporter, out.Proposer = link, hexAddr(*op), hexAddrPtr(rep), hexAddr(*op)
		out.IssuedAt, out.ExpiresAt = u64(p.IssuedAt), u64(p.ExpiresAt)
		out.PayloadHash = hexHash(byo.PayloadHash(payload))
		out.Fingerprint = fingerprintOut(byo.FingerprintOf(a.o.Chain.ChainID, a.o.Vault, *op, *rep))
		return out, nil
	}

	field := "/replaceGrantIds"
	raw := in.ReplaceGrantIDs
	if in.Kind == ProposeRevoke {
		field, raw = "/grantIds", in.GrantIDs
	}
	var ids []*big.Int
	var grants []byo.GrantState
	var operator common.Address
	for i, s := range raw {
		id, terr := grantID(s)
		if terr != nil {
			terr.Field = field
			return nil, terr
		}
		gs, err := at.GetGrant(ctx, id)
		if err != nil {
			return nil, fail(CodeRPCUnavailable)
		}
		switch {
		case !gs.Exists():
			return nil, &ToolError{Code: CodeUnknownGrant, Field: field}
		case a.o.Chain.IsHouseOperator(gs.Operator):
			return nil, &ToolError{Code: CodeHouseOperator, Field: field}
		case gs.Invalidated:
			return nil, &ToolError{Code: vault.CodeGrantInvalidated, Field: field}
		case gs.Revoked:
			return nil, &ToolError{Code: CodeGrantRevoked, Field: field}
		case i > 0 && gs.Operator != operator:
			return nil, &ToolError{Code: CodeOperatorsDiffer, Field: field}
		}
		operator = gs.Operator
		ids = append(ids, id)
		out.GrantIDs = append(out.GrantIDs, id.String())
		grants = append(grants, byo.GrantState{GrantID: id, Operator: gs.Operator, Adapter: gs.Adapter, TokenIn: gs.TokenIn,
			TokenOut: gs.TokenOut, MaxAmountPerTrade: gs.MaxAmountPerTrade, TotalBudget: gs.TotalBudget, Spent: gs.Spent,
			Expiry: gs.Expiry, Revoked: gs.Revoked, MaxExecutionsPerWindow: gs.MaxExecutionsPerWindow,
			WindowSeconds: gs.WindowSeconds, WindowStart: gs.WindowStart, ExecutionsInWindow: gs.ExecutionsInWindow})
	}

	// The proposer is the operator, or the reporter with the operator's saved authorization for the first grant.
	var key *ecdsa.PrivateKey
	var auth *report.AuthorizationRequest
	switch op := a.o.Keys.Operator(); {
	case op != nil && *op == operator:
		key = a.o.Keys.OperatorKey()
	case op != nil:
		return nil, &ToolError{Code: CodeNotOwnGrant, Field: field}
	case a.o.Keys.Reporter() != nil:
		req, va := a.loadAuthorization(ids[0])
		if va == nil || va.Authorization.Operator != operator || va.Authorization.Reporter != *a.o.Keys.Reporter() ||
			va.ChainID != a.o.Chain.ChainID || va.Authorization.Vault != a.o.Vault || now > va.Authorization.ExpiresAt {
			return nil, fail(CodeSignerNotConfigured)
		}
		key, auth = a.o.Keys.ReporterKey(), req
	default:
		return nil, fail(CodeSignerNotConfigured)
	}
	payload, err := ProposalPayload(in.Kind, ids, g, in.Reason)
	if err != nil {
		return nil, &ToolError{Code: CodeInvalidArguments, Field: "/reason"}
	}
	proposer := addressOf(key)
	nonce, terr := a.nextNonce(proposalNonceKey(a.o.Chain.ChainID, a.o.Vault, operator), now)
	if terr != nil {
		return nil, terr
	}
	p := byo.Proposal{
		Vault: a.o.Vault, Operator: operator, Proposer: proposer, Nonce: nonce, IssuedAt: now,
		ExpiresAt: now + byo.DefaultProposalLifetime, Kind: in.Kind, BasedOnBlock: head.Number.Uint64(),
		StateHash: byo.StateHash(grants, tokens, adapters),
	}
	link, _, err := BuildProposal(a.o.Chain.ChainID, a.o.Chain.AppBaseURL, p, payload, key, auth)
	if err != nil {
		return nil, fail(CodeSignerNotConfigured)
	}
	n, b, sh := u64(nonce), u64(p.BasedOnBlock), hexHash(p.StateHash)
	out.Link, out.Operator, out.Proposer = link, hexAddr(operator), hexAddr(proposer)
	out.Nonce, out.BasedOnBlock, out.StateHash = &n, &b, &sh
	out.IssuedAt, out.ExpiresAt = u64(p.IssuedAt), u64(p.ExpiresAt)
	out.PayloadHash = hexHash(byo.PayloadHash(payload))
	if rep := a.o.Keys.Reporter(); rep != nil && *rep != operator {
		out.Reporter = hexAddrPtr(rep)
		out.Fingerprint = fingerprintOut(byo.FingerprintOf(a.o.Chain.ChainID, a.o.Vault, operator, *rep))
	}
	return out, nil
}

// replacedAdapter is the one adapter every grant in ids uses, read at the proposal's block, or nil when they differ or
// one does not exist (the grant checks after the proposed grant report that).
func replacedAdapter(ctx context.Context, at *vault.Client, ids []string) (*common.Address, *ToolError) {
	var adapter *common.Address
	for _, s := range ids {
		id, terr := grantID(s)
		if terr != nil {
			terr.Field = "/replaceGrantIds"
			return nil, terr
		}
		gs, err := at.GetGrant(ctx, id)
		if err != nil {
			return nil, fail(CodeRPCUnavailable)
		}
		if !gs.Exists() || (adapter != nil && *adapter != gs.Adapter) {
			return nil, nil
		}
		adapter = &gs.Adapter
	}
	return adapter, nil
}

// proposedGrant builds the grant of a permit.grant or permit.change from typed arguments and the manifest. keep is the
// adapter of the grants a permit.change replaces, or nil. enabled reads whether the vault has an adapter enabled at
// the proposal's block; both are used only to pick a default adapter.
func (a *Agent) proposedGrant(in proposeArgs, now uint64, keep *common.Address, enabled func(common.Address) (bool, error)) (*byo.GrantParams, Adapter, *ToolError) {
	c := a.o.Chain
	tin, tout := common.HexToAddress(in.TokenIn), common.HexToAddress(in.TokenOut)
	if _, ok := c.Token(tin); !ok {
		return nil, Adapter{}, &ToolError{Code: CodeTokenNotPinned, Field: "/tokenIn"}
	}
	if _, ok := c.Token(tout); !ok {
		return nil, Adapter{}, &ToolError{Code: CodeTokenNotPinned, Field: "/tokenOut"}
	}
	if tin == tout {
		return nil, Adapter{}, &ToolError{Code: CodeInvalidArguments, Field: "/tokenOut"}
	}
	if c.Stable == (common.Address{}) || (tin != c.Stable && tout != c.Stable) {
		return nil, Adapter{}, &ToolError{Code: CodeNoStableSide, Field: "/tokenIn"}
	}
	var ad Adapter
	switch {
	case in.Adapter != "":
		var ok bool
		if ad, ok = c.Adapter(common.HexToAddress(in.Adapter)); !ok || ad.Tier != 0 {
			return nil, Adapter{}, &ToolError{Code: CodeAdapterNotPinned, Field: "/adapter"}
		}
	default:
		var terr *ToolError
		if ad, terr = defaultAdapter(c, tin, tout, keep, enabled); terr != nil {
			return nil, Adapter{}, terr
		}
	}
	route, ok := ad.Route(tin, tout)
	if !ok {
		return nil, Adapter{}, &ToolError{Code: CodeRouteNotPinned, Field: "/tokenOut"}
	}
	maxPer, terr := amount(in.MaxAmountPerTrade, "/maxAmountPerTrade")
	if terr != nil {
		return nil, Adapter{}, terr
	}
	budget, terr := amount(in.TotalBudget, "/totalBudget")
	if terr != nil {
		return nil, Adapter{}, terr
	}
	if maxPer.Cmp(budget) > 0 {
		return nil, Adapter{}, &ToolError{Code: CodeInvalidArguments, Field: "/maxAmountPerTrade"}
	}
	return &byo.GrantParams{
		Adapter: ad.Address, TokenIn: tin, TokenOut: tout, MaxAmountPerTrade: maxPer, TotalBudget: budget,
		Expiry: now + uint64(*in.ExpiryDays)*86400, MaxExecutionsPerWindow: uint32(*in.MaxExecutionsPerWindow),
		WindowSeconds: uint32(*in.WindowSeconds), RouteHashes: []common.Hash{vault.RouteHash(route)},
	}, ad, nil
}

// defaultAdapter is the pinned adapter a proposed grant uses when the request names none. A chain with one pinned
// adapter uses it. Otherwise, only Tier 0 adapters with a pinned route for tokenIn to tokenOut count, in this order:
//
//   - keep, the adapter of the grants a permit.change replaces, while it is pinned and the vault still has it enabled,
//     so a change never moves a grant between the plain and the guarded adapter by itself;
//   - the first guarded adapter the vault has enabled;
//   - the first unguarded adapter, whether or not the vault has it enabled. If it is off, the owner's review of the
//     request enables it as part of the setup they sign, as with any pinned adapter.
//
// On Base Sepolia a new grant so uses GuardedUniswapV3Adapter once the owner turned it on, and UniswapV3Adapter
// otherwise. Both trade the same pool on the same route; the guarded one adds its on-chain TWAP checks. A failed
// enabled read refuses the proposal with rpc-unavailable rather than guess. An agent can still name either adapter.
func defaultAdapter(c Chain, tin, tout common.Address, keep *common.Address, enabled func(common.Address) (bool, error)) (Adapter, *ToolError) {
	if len(c.Adapters) == 1 {
		return c.Adapters[0], nil
	}
	usable := func(ad Adapter) bool {
		_, ok := ad.Route(tin, tout)
		return ok && ad.Tier == 0
	}
	isOn := func(ad Adapter) (bool, *ToolError) {
		on, err := enabled(ad.Address)
		if err != nil {
			return false, fail(CodeRPCUnavailable)
		}
		return on, nil
	}
	if keep != nil {
		if ad, ok := c.Adapter(*keep); ok && usable(ad) {
			on, terr := isOn(ad)
			if terr != nil {
				return Adapter{}, terr
			}
			if on {
				return ad, nil
			}
		}
	}
	plain := -1
	for i, ad := range c.Adapters {
		if !usable(ad) {
			continue
		}
		if !ad.Guarded {
			if plain < 0 {
				plain = i
			}
			continue
		}
		on, terr := isOn(ad)
		if terr != nil {
			return Adapter{}, terr
		}
		if on {
			return ad, nil
		}
	}
	if plain < 0 {
		return Adapter{}, &ToolError{Code: CodeRouteNotPinned, Field: "/tokenOut"}
	}
	return c.Adapters[plain], nil
}

// atBlock pins every view call to one block, so stateHash commits to the state at basedOnBlock.
type atBlock struct {
	c ChainClient
	n *big.Int
}

func (b atBlock) CallContract(ctx context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	return b.c.CallContract(ctx, msg, b.n)
}

func addressOf(k *ecdsa.PrivateKey) common.Address {
	if a := address(k); a != nil {
		return *a
	}
	return common.Address{}
}

func hexHash(h common.Hash) string { return strings.ToLower(h.Hex()) }
