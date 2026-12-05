package agent

import (
	"context"
	"encoding/json"
	"math/big"
	"slices"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Blocker codes, in the order they are listed.
const (
	BlockGrantRevoked     = "grant-revoked"
	BlockGrantExpired     = "grant-expired"
	BlockAdapterDisabled  = "adapter-disabled"
	BlockAdapterNotPinned = "adapter-not-pinned"
	BlockTokenNotPinned   = "token-not-pinned"
	BlockTokenNotAllowed  = "token-not-allowed"
	// BlockUnboundedPrice: on a mainnet, a token's price check is off and the adapter is not a guarded adapter, so
	// nothing on-chain bounds the price (minout.PriceBound). On a testnet priceBound says so without blocking.
	BlockUnboundedPrice = minout.UnboundedPrice
	// BlockOracleUnchecked is no longer listed: a token whose vault price check is off trades with its minimum output
	// bounded by a fresh venue quote less the slippage limit (quote_within_grant), and quote-unavailable blocks when
	// there is no quote. The code stays reserved so older clients still parse.
	BlockOracleUnchecked  = "oracle-unchecked"
	BlockBudgetUsed       = "budget-used"
	BlockWindowFull       = "window-full"
	BlockNoVaultBalance   = "no-vault-balance"
	BlockAboveCap         = "amount-above-cap"
	BlockAboveBudget      = "amount-above-budget"
	BlockAboveBalance     = "amount-above-balance"
	BlockRouteNotPinned   = "route-not-pinned"
	BlockRouteNotAllowed  = "route-not-allowed"
	BlockPriceUnavailable = "price-unavailable"
	BlockQuoteUnavailable = "quote-unavailable"
	BlockBelowFloor       = "quote-below-floor"
	BlockInventoryShort   = "adapter-inventory-short"
)

// Operator kinds.
const (
	OperatorSelf  = "self"
	OperatorHouse = "house"
	OperatorOther = "other"
)

// TokenRef names a token by its pinned symbol. Symbol and Decimals are null for a token the manifest does not pin.
type TokenRef struct {
	Token    string  `json:"token"`
	Symbol   *string `json:"symbol"`
	Decimals *uint8  `json:"decimals"`
}

// GrantLimits is the grant_limits result. Raw amounts are tokenIn base units as decimal strings; times are unix
// seconds as decimal strings.
type GrantLimits struct {
	Invalidated    bool     `json:"invalidated,omitempty"`
	GrantID        string   `json:"grantId"`
	Block          uint64   `json:"block"`
	BlockTime      string   `json:"blockTime"`
	Operator       string   `json:"operator"`
	OperatorKind   string   `json:"operatorKind"`
	Adapter        string   `json:"adapter"`
	AdapterEnabled bool     `json:"adapterEnabled"`
	AdapterPinned  bool     `json:"adapterPinned"`
	AdapterTier    *int     `json:"adapterTier"`
	TokenIn        TokenRef `json:"tokenIn"`
	TokenOut       TokenRef `json:"tokenOut"`
	// OracleChecked is true when the vault's price check is on for both tokens, so FrogVault.priceFloor gives a floor.
	OracleChecked bool `json:"oracleChecked"`
	// PriceCheck is "on" when OracleChecked, else "off": the minimum output then comes from a fresh venue quote less
	// the slippage limit, and the vault only requires it to be non-zero.
	PriceCheck string `json:"priceCheck"`
	// PriceBound is what bounds the price on-chain: vault-floor (check on), guard-twap (check off through a guarded
	// adapter), or unbounded (check off through a plain adapter, where only the agent's own quote limit applies).
	PriceBound             string `json:"priceBound"`
	MaxAmountPerTradeRaw   string `json:"maxAmountPerTradeRaw"`
	TotalBudgetRaw         string `json:"totalBudgetRaw"`
	SpentRaw               string `json:"spentRaw"`
	RemainingBudgetRaw     string `json:"remainingBudgetRaw"`
	VaultTokenInBalanceRaw string `json:"vaultTokenInBalanceRaw"`
	MaxExecutableNowRaw    string `json:"maxExecutableNowRaw"`
	Expiry                 string `json:"expiry"`
	SecondsUntilExpiry     string `json:"secondsUntilExpiry"`
	Revoked                bool   `json:"revoked"`
	Expired                bool   `json:"expired"`
	MaxExecutionsPerWindow uint32 `json:"maxExecutionsPerWindow"`
	WindowSeconds          uint32 `json:"windowSeconds"`
	ExecutionsRemaining    string `json:"executionsRemaining"`
	WindowResetsAt         string `json:"windowResetsAt"`
	// Route is the pinned route the agent would use, null when the adapter or a token is not pinned. RouteAllowed is
	// FrogVault.isRouteAllowed for its hash.
	Route        *string `json:"route"`
	RouteHash    *string `json:"routeHash"`
	RouteAllowed bool    `json:"routeAllowed"`
	// RouteHashes come from the indexer (the vault has no getter for them); null when the indexer cannot be read.
	RouteHashes []string `json:"routeHashes"`
	Live        bool     `json:"live"`
	Blockers    []string `json:"blockers"`
	// AdapterKind is custom-adapter-owner-enabled for an unpinned adapter on a testnet that passed the custom-adapter
	// rules (customadapter.go), with AdapterCodehash the keccak256 of its code; both are absent otherwise.
	AdapterKind     string  `json:"adapterKind,omitempty"`
	AdapterCodehash *string `json:"adapterCodehash,omitempty"`
}

// limitsState is grant_limits plus the values quote and simulate reuse.
type limitsState struct {
	out     GrantLimits
	id      *big.Int
	grant   vault.Grant
	head    *types.Header
	balance *big.Int
	adapter *Adapter
	// route is set only when the adapter and both tokens are pinned, or for an owner-enabled custom adapter.
	route []byte
	// custom is set for an owner-enabled custom adapter that passed every rule; customBlock is the rule it failed.
	custom      *customAdapter
	customBlock string
}

type grantArgs struct {
	Vault   string `json:"vault"`
	GrantID string `json:"grantId"`
}

func (a *Agent) grantLimits(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in grantArgs
	if terr := decodeArgs(args, &in); terr != nil {
		return nil, terr
	}
	id, terr := grantID(in.GrantID)
	if terr != nil {
		return nil, terr
	}
	st, terr := a.readLimits(ctx, id)
	if terr != nil {
		return nil, terr
	}
	return st.out, nil
}

func grantID(s string) (*big.Int, *ToolError) {
	n := parseUint(s)
	if n == nil || n.Sign() == 0 || n.BitLen() > 256 {
		return nil, &ToolError{Code: CodeInvalidArguments, Field: "/grantId"}
	}
	return n, nil
}

func (a *Agent) operatorKind(op common.Address) string {
	switch {
	case a.o.Keys.Operator() != nil && *a.o.Keys.Operator() == op:
		return OperatorSelf
	case a.o.Chain.IsHouseOperator(op):
		return OperatorHouse
	}
	return OperatorOther
}

func (a *Agent) tokenRef(addr common.Address) TokenRef {
	r := TokenRef{Token: hexAddr(addr)}
	if t, ok := a.o.Chain.Token(addr); ok {
		sym, d := t.Symbol, t.Decimals
		r.Symbol, r.Decimals = &sym, &d
	}
	return r
}

func (a *Agent) readLimits(ctx context.Context, id *big.Int) (*limitsState, *ToolError) {
	return a.readLimitsRoute(ctx, id, nil)
}

// readLimitsRoute is readLimits with the caller's explicit route, used only for a custom adapter.
func (a *Agent) readLimitsRoute(ctx context.Context, id *big.Int, routeArg []byte) (*limitsState, *ToolError) {
	head, terr := a.head(ctx)
	if terr != nil {
		return nil, terr
	}
	vc := a.vault()
	g, err := vc.GetGrant(ctx, id)
	if err != nil {
		return nil, fail(CodeRPCUnavailable)
	}
	if !g.Exists() {
		return nil, &ToolError{Code: CodeUnknownGrant, Field: "/grantId"}
	}
	requireOracle, err := vc.RequireOracle(ctx)
	if err != nil {
		return nil, fail(CodeRPCUnavailable)
	}
	rl, err := vc.ExecutionsRemaining(ctx, id)
	if err != nil {
		return nil, fail(CodeRPCUnavailable)
	}
	enabled, err := vc.IsAdapterEnabled(ctx, g.Adapter)
	if err != nil {
		return nil, fail(CodeRPCUnavailable)
	}
	// Contracts the manifest does not pin are never called: an unpinned token reads as a zero balance.
	_, inPinned := a.o.Chain.Token(g.TokenIn)
	_, outPinned := a.o.Chain.Token(g.TokenOut)
	ad, adPinned := a.o.Chain.Adapter(g.Adapter)
	balance := new(big.Int)
	if inPinned {
		if balance, err = a.balanceOf(ctx, g.TokenIn, a.o.Vault); err != nil {
			return nil, fail(CodeRPCUnavailable)
		}
	}
	oracleChecked, allowed, checkOff := true, true, false
	tokenInAllowed := false
	for _, t := range []common.Address{g.TokenIn, g.TokenOut} {
		cfg, err := vc.GetToken(ctx, t)
		if err != nil {
			return nil, fail(CodeRPCUnavailable)
		}
		if !cfg.Allowed {
			allowed = false
		}
		if t == g.TokenIn && cfg.Allowed {
			tokenInAllowed = true
		}
		if !cfg.Allowed || cfg.OracleCheckDisabled {
			oracleChecked = false
		}
		if cfg.Allowed && cfg.OracleCheckDisabled {
			checkOff = true
		}
	}
	priceCheck := "on"
	if !oracleChecked {
		priceCheck = "off"
	}
	now := head.Time
	st := &limitsState{id: id, grant: g, head: head, balance: balance}
	o := GrantLimits{
		GrantID:                id.String(),
		Block:                  head.Number.Uint64(),
		BlockTime:              u64(now),
		Operator:               hexAddr(g.Operator),
		OperatorKind:           a.operatorKind(g.Operator),
		Adapter:                hexAddr(g.Adapter),
		AdapterEnabled:         enabled,
		TokenIn:                a.tokenRef(g.TokenIn),
		TokenOut:               a.tokenRef(g.TokenOut),
		OracleChecked:          oracleChecked,
		PriceCheck:             priceCheck,
		PriceBound:             minout.PriceBound(!checkOff, adPinned && ad.Guarded),
		MaxAmountPerTradeRaw:   dec(g.MaxAmountPerTrade),
		TotalBudgetRaw:         dec(g.TotalBudget),
		SpentRaw:               dec(g.Spent),
		RemainingBudgetRaw:     dec(g.Remaining()),
		VaultTokenInBalanceRaw: dec(balance),
		Expiry:                 u64(g.Expiry),
		SecondsUntilExpiry:     "0",
		Revoked:                g.Revoked || g.Invalidated,
		Invalidated:            g.Invalidated,
		Expired:                now > g.Expiry,
		MaxExecutionsPerWindow: g.MaxExecutionsPerWindow,
		WindowSeconds:          g.WindowSeconds,
		ExecutionsRemaining:    u64(rl.Remaining),
		WindowResetsAt:         big.NewInt(rl.WindowResetsAt).String(),
		Blockers:               []string{},
	}
	if g.Expiry > now {
		o.SecondsUntilExpiry = u64(g.Expiry - now)
	}
	if adPinned {
		tier := ad.Tier
		o.AdapterPinned, o.AdapterTier, st.adapter = true, &tier, &ad
		if inPinned && outPinned {
			if p, ok := ad.Route(g.TokenIn, g.TokenOut); ok {
				h := vault.RouteHash(p)
				allowed, err := vc.IsRouteAllowed(ctx, id, h)
				if err != nil {
					return nil, fail(CodeRPCUnavailable)
				}
				r, hs := hexutil.Encode(p), h.Hex()
				o.Route, o.RouteHash, o.RouteAllowed, st.route = &r, &hs, allowed, p
			}
		}
	}
	custom := !adPinned && a.o.Chain.Testnet
	if custom {
		ca, route, block, terr := a.resolveCustom(ctx, vc, id, g, enabled, routeArg)
		if terr != nil {
			return nil, terr
		}
		if ca != nil {
			h := hexHash(ca.codehash)
			o.AdapterKind, o.AdapterCodehash = CustomAdapterName, &h
		}
		switch {
		case block != "":
			st.customBlock = block
		case !oracleChecked && allowed:
			// No quoter serves a custom adapter: only the vault's own oracle floor bounds its price.
			st.customBlock = BlockUnboundedPrice
		default:
			st.custom, st.route = ca, route
			st.adapter = &Adapter{Name: CustomAdapterName, Address: g.Adapter, Tier: 2}
			rh := vault.RouteHash(route)
			r, hs := hexutil.Encode(route), rh.Hex()
			o.Route, o.RouteHash, o.RouteAllowed = &r, &hs, true
			// The vault allows tokenIn, so the owner chose it: its balance is read although the manifest does not pin it.
			if !inPinned && tokenInAllowed {
				if balance, err = a.balanceOf(ctx, g.TokenIn, a.o.Vault); err != nil {
					return nil, fail(CodeRPCUnavailable)
				}
				st.balance, o.VaultTokenInBalanceRaw = balance, dec(balance)
			}
		}
	}
	var view struct {
		RouteHashes []Hash `json:"routeHashes"`
	}
	if err := a.o.Indexer.get(ctx, "/v1/vaults/"+hexAddr(a.o.Vault)+"/grants/"+id.String(), &view); err == nil &&
		view.RouteHashes != nil && len(view.RouteHashes) <= maxRouteHashes {
		o.RouteHashes = []string{}
		for _, h := range view.RouteHashes {
			o.RouteHashes = append(o.RouteHashes, string(h))
		}
	}
	add := func(cond bool, code string) {
		if cond && !slices.Contains(o.Blockers, code) {
			o.Blockers = append(o.Blockers, code)
		}
	}
	add(g.Revoked, BlockGrantRevoked)
	add(g.Invalidated, vault.CodeGrantInvalidated)
	add(o.Expired, BlockGrantExpired)
	add(!enabled, BlockAdapterDisabled)
	if custom {
		add(st.customBlock != "", st.customBlock)
	} else {
		add(!o.AdapterPinned, BlockAdapterNotPinned)
		add(!inPinned || !outPinned, BlockTokenNotPinned)
		add(o.Route == nil, BlockRouteNotPinned)
	}
	add(o.Route != nil && !o.RouteAllowed, BlockRouteNotAllowed)
	add(!allowed, BlockTokenNotAllowed)
	add(requireOracle && checkOff, vault.CodeOracleCheckRequired)
	add(o.PriceBound == minout.BoundNone && minout.Mainnet(a.o.Chain.ChainID), BlockUnboundedPrice)
	add(g.Remaining().Sign() == 0, BlockBudgetUsed)
	add(rl.Remaining == 0, BlockWindowFull)
	add(balance.Sign() == 0, BlockNoVaultBalance)
	o.Live = !g.Revoked && !g.Invalidated && !o.Expired && enabled
	o.MaxExecutableNowRaw = "0"
	if len(o.Blockers) == 0 {
		o.MaxExecutableNowRaw = minBig(g.MaxAmountPerTrade, g.Remaining(), balance).String()
	}
	st.out = o
	return st, nil
}
