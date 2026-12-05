package agent

import (
	"context"
	"encoding/json"
	"math/big"
	"slices"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Clamp reasons.
const (
	ClampCap     = "per-trade-cap"
	ClampBudget  = "remaining-budget"
	ClampBalance = "vault-balance"
)

// Quote is the quote_within_grant result.
type Quote struct {
	GrantID           string  `json:"grantId"`
	Block             uint64  `json:"block"`
	RequestedAmountIn string  `json:"requestedAmountIn"`
	EffectiveAmountIn string  `json:"effectiveAmountIn"`
	ClampedBy         *string `json:"clampedBy"`
	Route             *string `json:"route"`
	RouteHash         *string `json:"routeHash"`
	RouteAllowed      bool    `json:"routeAllowed"`
	OracleChecked     bool    `json:"oracleChecked"`
	// PriceCheck is "on" when the vault's price check is on for both tokens, else "off".
	PriceCheck string `json:"priceCheck"`
	// OracleFloorOut is FrogVault.priceFloor for the effective amount: the least tokenOut an execute may accept. It is
	// null when the price check is off.
	OracleFloorOut  *string `json:"oracleFloorOut"`
	QuotedAmountOut *string `json:"quotedAmountOut"`
	// MinAmountOut is the minimum output an execute should carry: the larger of the oracle floor and the venue quote
	// less MaxSlippageBps, or with the price check off that quote bound alone. Null when a blocker leaves none.
	MinAmountOut *string `json:"minAmountOut"`
	// MinOutBasis names what set MinAmountOut: oracle-floor, venue-quote, or guard-twap.
	MinOutBasis    *string `json:"minOutBasis"`
	MaxSlippageBps int64   `json:"maxSlippageBps"`
	// AdapterInventoryRaw is the adapter's tokenOut balance, for adapters that pay out of inventory.
	AdapterInventoryRaw *string `json:"adapterInventoryRaw"`
	GasLimit            string  `json:"gasLimit"`
	GasPriceWei         *string `json:"gasPriceWei"`
	// MaxGasCostWei is gasLimit × gasPriceWei, an upper bound for the operator's fee. Hedera bills at least 80% of it.
	MaxGasCostWei *string `json:"maxGasCostWei"`
	// GasPriceGwei and MaxGasCostNative restate the wei values exactly: gwei is 10^9 wei, native is 10^18 wei of
	// NativeSymbol (HBAR on Hedera's JSON-RPC, ETH on Base).
	GasPriceGwei     *string  `json:"gasPriceGwei"`
	MaxGasCostNative *string  `json:"maxGasCostNative"`
	NativeSymbol     string   `json:"nativeSymbol"`
	WouldPass        bool     `json:"wouldPass"`
	Blockers         []string `json:"blockers"`
}

type quoteArgs struct {
	Vault          string `json:"vault"`
	GrantID        string `json:"grantId"`
	AmountIn       string `json:"amountIn"`
	ClampToBalance *bool  `json:"clampToBalance"`
	Route          string `json:"route"`
}

func amount(s, field string) (*big.Int, *ToolError) {
	n := parseUint(s)
	if n == nil || n.Sign() == 0 || n.BitLen() > 256 {
		return nil, &ToolError{Code: CodeInvalidArguments, Field: field}
	}
	return n, nil
}

func (a *Agent) quoteWithinGrant(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in quoteArgs
	if terr := decodeArgs(args, &in); terr != nil {
		return nil, terr
	}
	id, terr := grantID(in.GrantID)
	if terr != nil {
		return nil, terr
	}
	requested, terr := amount(in.AmountIn, "/amountIn")
	if terr != nil {
		return nil, terr
	}
	clamp := in.ClampToBalance == nil || *in.ClampToBalance
	ra, terr := routeArg(in.Route, "/route")
	if terr != nil {
		return nil, terr
	}
	st, terr := a.readLimitsRoute(ctx, id, ra)
	if terr != nil {
		return nil, terr
	}
	g := st.grant
	q := Quote{
		GrantID:           id.String(),
		Block:             st.out.Block,
		RequestedAmountIn: requested.String(),
		OracleChecked:     st.out.OracleChecked,
		PriceCheck:        st.out.PriceCheck,
		MaxSlippageBps:    sdk.DefaultMaxSlippageBps, // replaced by the limit minOut applied, when it ran
		GasLimit:          u64(a.o.Chain.ExecuteGasLimit),
		NativeSymbol:      a.o.Chain.NativeSymbol,
		Blockers:          slices.Clone(st.out.Blockers),
	}
	add := func(code string) {
		if !slices.Contains(q.Blockers, code) {
			q.Blockers = append(q.Blockers, code)
		}
	}
	effective := new(big.Int).Set(requested)
	limits := []struct {
		code, block string
		v           *big.Int
	}{{ClampCap, BlockAboveCap, g.MaxAmountPerTrade}, {ClampBudget, BlockAboveBudget, g.Remaining()}, {ClampBalance, BlockAboveBalance, st.balance}}
	for _, l := range limits {
		if effective.Cmp(l.v) <= 0 {
			continue
		}
		if clamp {
			effective.Set(l.v)
			code := l.code
			q.ClampedBy = &code
		} else {
			add(l.block)
		}
	}
	q.EffectiveAmountIn = effective.String()

	q.Route, q.RouteHash, q.RouteAllowed = st.out.Route, st.out.RouteHash, st.out.RouteAllowed
	_, outPinned := a.o.Chain.Token(g.TokenOut)

	// priceFloor runs the grant's tokens' feeds inside the vault, so it too waits for a pinned route.
	if effective.Sign() > 0 && st.route != nil {
		m, terr := a.minOut(ctx, id, g, st.adapter, outPinned, st.route, effective)
		if terr != nil {
			return nil, terr
		}
		q.OracleFloorOut, q.QuotedAmountOut, q.AdapterInventoryRaw = decPtr(m.floor), decPtr(m.quoted), decPtr(m.inventory)
		for _, b := range m.blockers {
			add(b)
		}
		if m.res.Hold == "" && m.floorRead {
			q.MinAmountOut, q.MaxSlippageBps = decPtr(m.res.MinOut), m.res.SlippageBps
			basis := m.res.Basis
			q.MinOutBasis = &basis
		}
	} else if effective.Sign() == 0 {
		add(BlockNoVaultBalance)
	}
	if price, err := a.o.RPC.SuggestGasPrice(ctx); err == nil && price != nil {
		q.GasPriceWei = decPtr(price)
		q.MaxGasCostWei = decPtr(new(big.Int).Mul(price, new(big.Int).SetUint64(a.o.Chain.ExecuteGasLimit)))
		q.GasPriceGwei, q.MaxGasCostNative = a.gasUnits(price)
	}
	q.WouldPass = len(q.Blockers) == 0
	return q, nil
}

// minOutRead is the minimum output read for one grant and amount.
type minOutRead struct {
	// hold is the blocker that leaves no minimum, or "": price-unavailable, quote-unavailable,
	// oracle-check-required, slippage-unknown, or unbounded-price (on mainnets, the price check off through a plain
	// adapter).
	hold               string
	checked, floorRead bool
	floor, quoted      *big.Int
	inventory          *big.Int
	res                minout.Result
	blockers           []string
}

// ownerSlippageBps is the slippage limit for the agent's minimums when the adapter is not guarded, and false when it
// cannot be established, in which case the agent holds with slippage-unknown rather than risk a looser limit:
//
//   - a vault with no plan, or a BYO plan, has no owner-signed settings (summary.v1), so the limit is the 50 bps
//     default;
//   - a hosted plan with verified settings: 50 bps tightened to the owner's lower maxSlippageBps. The indexer is
//     untrusted, so its value can only tighten the default, never loosen it;
//   - an unreadable summary, or a hosted plan whose settings are missing or invalid, is unknown.
//
// For a guarded adapter the owner's limit is its own on-chain per-vault value, read instead.
func (a *Agent) ownerSlippageBps(ctx context.Context) (int64, bool) {
	bps := int64(sdk.DefaultMaxSlippageBps)
	s, err := a.summary(ctx)
	switch {
	case err != nil:
		return 0, false
	case s.Plan == nil || s.Plan.Kind == "byo":
		return bps, true
	case s.Plan.SettingsStatus == nil || *s.Plan.SettingsStatus != "verified" || s.Plan.Settings == nil:
		return 0, false
	case s.Plan.Settings.MaxSlippageBps != nil:
		return min(bps, *s.Plan.Settings.MaxSlippageBps), true
	}
	return bps, true
}

// minOut reads FrogVault.priceFloor and the pinned adapter's venue quote and applies minout.Compute with the owner's
// slippage limit: a guarded adapter's own per-vault on-chain setting, or else ownerSlippageBps. A non-revert RPC failure
// is a tool error; a revert becomes a blocker. The adapter and tokenOut are called only when the manifest pins them.
func (a *Agent) minOut(ctx context.Context, id *big.Int, g vault.Grant, ad *Adapter, outPinned bool, path []byte, amountIn *big.Int) (minOutRead, *ToolError) {
	var m minOutRead
	checked, f, err := a.vault().PriceFloor(ctx, id, amountIn)
	switch {
	case err != nil:
		if _, isRevert := revertCode(err); !isRevert {
			return m, fail(CodeRPCUnavailable)
		}
		m.blockers = append(m.blockers, BlockPriceUnavailable)
	case checked:
		m.floor, m.checked, m.floorRead = f, true, true
	default:
		m.floorRead = true
	}
	var vq minout.Quote
	qerr := minout.ErrNoQuoter
	if ad != nil && outPinned {
		switch ad.Quote {
		case QuoteOracleSwap:
			vals, err := a.call(ctx, oracleSwap, g.Adapter, "quote", g.TokenIn, g.TokenOut, amountIn)
			if err != nil {
				if _, isRevert := revertCode(err); !isRevert {
					return m, fail(CodeRPCUnavailable)
				}
				m.blockers, qerr = append(m.blockers, BlockQuoteUnavailable), err
			} else {
				m.quoted, qerr = vals[0].(*big.Int), nil
				vq.AmountOut = m.quoted
			}
			inv, err := a.balanceOf(ctx, g.TokenOut, g.Adapter)
			if err != nil {
				return m, fail(CodeRPCUnavailable)
			}
			m.inventory = inv
			if m.quoted != nil && inv.Cmp(m.quoted) < 0 {
				m.blockers = append(m.blockers, BlockInventoryShort)
			}
		case QuoteUniswapV3:
			venue := &minout.Venue{Caller: a.o.RPC, Vault: a.o.Vault, QuoterV2: a.o.Chain.QuoterV2}
			if ad.Guarded {
				venue.Guarded = []common.Address{g.Adapter}
			}
			vq, qerr = venue.Quote(ctx, minout.Request{Adapter: g.Adapter, TokenIn: g.TokenIn, TokenOut: g.TokenOut,
				Encoding: ad.Encoding, Path: path, AmountIn: amountIn})
			if qerr == nil {
				m.quoted = vq.AmountOut
			}
		}
	}
	if m.quoted != nil && m.floor != nil && m.quoted.Cmp(m.floor) < 0 {
		m.blockers = append(m.blockers, BlockBelowFloor)
	}
	if !m.floorRead {
		m.hold = BlockPriceUnavailable
		return m, nil
	}
	if !m.checked && minout.Mainnet(a.o.Chain.ChainID) && minout.PriceBound(false, ad != nil && ad.Guarded) == minout.BoundNone {
		// Nothing on-chain bounds this price: the same block grant_limits reports.
		m.hold, m.res = BlockUnboundedPrice, minout.Result{Hold: BlockUnboundedPrice}
		return m, nil
	}
	slip := int64(sdk.DefaultMaxSlippageBps)
	if vq.GuardSlippageBps == 0 {
		var known bool
		if slip, known = a.ownerSlippageBps(ctx); !known {
			if m.checked {
				// With the check on, the vault's own floor stays the minimum, as before this limit existed; the
				// quote bound is left out rather than computed with a guessed limit.
				vq, qerr, slip = minout.Quote{}, minout.ErrNoQuoter, sdk.DefaultMaxSlippageBps
			} else {
				m.hold, m.res = minout.HoldSlippageUnknown, minout.Result{Hold: minout.HoldSlippageUnknown}
				m.blockers = append(m.blockers, minout.HoldSlippageUnknown)
				return m, nil
			}
		}
	}
	m.res = minout.Compute(minout.Input{OracleChecked: m.checked, Floor: m.floor, Quote: vq, QuoteErr: qerr, SlippageBps: slip})
	// A guarded adapter in its production profile refuses every swap while a token's check is off.
	if ad != nil && ad.Guarded && !m.checked && m.res.Hold == "" {
		venue := &minout.Venue{Caller: a.o.RPC, Vault: a.o.Vault}
		if required, _ := venue.OracleRequired(ctx, g.Adapter); required {
			m.res.Hold, m.res.MinOut, m.res.Detail = minout.HoldOracleCheckRequired, nil, "the guarded adapter requires the price check on"
		}
	}
	switch m.res.Hold {
	case minout.HoldOracleCheckRequired:
		m.hold = minout.HoldOracleCheckRequired
	case minout.HoldQuoteUnavailable:
		m.hold = BlockQuoteUnavailable
	case minout.HoldOracleFloor:
		m.hold = BlockPriceUnavailable
	}
	if m.hold != "" && !slices.Contains(m.blockers, m.hold) {
		m.blockers = append(m.blockers, m.hold)
	}
	return m, nil
}

// Simulation is the simulate_trade result.
type Simulation struct {
	OK                    bool    `json:"ok"`
	GrantID               string  `json:"grantId"`
	Operator              string  `json:"operator"`
	Block                 uint64  `json:"block"`
	AmountIn              string  `json:"amountIn"`
	OracleFloorOut        *string `json:"oracleFloorOut"`
	EffectiveMinAmountOut string  `json:"effectiveMinAmountOut"`
	Route                 string  `json:"route"`
	RouteHash             string  `json:"routeHash"`
	Deadline              string  `json:"deadline"`
	SimulatedAmountOut    *string `json:"simulatedAmountOut"`
	// Blocker is set, and the call not run, when nothing bounds the minimum: price-unavailable when the price check is
	// on and the vault returns no usable floor, quote-unavailable when it is off and there is no venue quote. The agent
	// never simulates or trades blind.
	Blocker *string `json:"blocker"`
	// RevertCode is the vault's custom error name, such as AmountAboveTradeLimit, or error-string or unknown-revert.
	RevertCode       *string `json:"revertCode"`
	GasLimit         string  `json:"gasLimit"`
	GasPriceWei      *string `json:"gasPriceWei"`
	MaxGasCostWei    *string `json:"maxGasCostWei"`
	GasPriceGwei     *string `json:"gasPriceGwei"`
	MaxGasCostNative *string `json:"maxGasCostNative"`
	NativeSymbol     string  `json:"nativeSymbol"`
}

type simulateArgs struct {
	Vault           string `json:"vault"`
	GrantID         string `json:"grantId"`
	AmountIn        string `json:"amountIn"`
	MinAmountOut    string `json:"minAmountOut"`
	DeadlineSeconds *int   `json:"deadlineSeconds"`
	Route           string `json:"route"`
}

// DefaultDeadlineSeconds is the execute deadline after the latest block time.
const DefaultDeadlineSeconds = 180

func (a *Agent) simulateTrade(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in simulateArgs
	if terr := decodeArgs(args, &in); terr != nil {
		return nil, terr
	}
	id, terr := grantID(in.GrantID)
	if terr != nil {
		return nil, terr
	}
	amountIn, terr := amount(in.AmountIn, "/amountIn")
	if terr != nil {
		return nil, terr
	}
	minOut := big.NewInt(1)
	if in.MinAmountOut != "" {
		m, terr := amount(in.MinAmountOut, "/minAmountOut")
		if terr != nil {
			return nil, terr
		}
		minOut = m
	}
	deadlineSeconds := DefaultDeadlineSeconds
	if in.DeadlineSeconds != nil {
		deadlineSeconds = *in.DeadlineSeconds
	}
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
	if g.Invalidated {
		return nil, fail(vault.CodeGrantInvalidated)
	}
	ra, terr := routeArg(in.Route, "/route")
	if terr != nil {
		return nil, terr
	}
	ad, adPinned := a.o.Chain.Adapter(g.Adapter)
	_, inPinned := a.o.Chain.Token(g.TokenIn)
	_, outPinned := a.o.Chain.Token(g.TokenOut)
	var route []byte
	switch {
	case !adPinned && a.o.Chain.Testnet:
		// An owner-enabled custom adapter (customadapter.go): every rule is checked before the call is run.
		st, terr := a.readLimitsRoute(ctx, id, ra)
		if terr != nil {
			return nil, terr
		}
		if st.custom == nil {
			code := st.customBlock
			if code == "" {
				code = BlockAdapterNotPinned
			}
			return nil, fail(code)
		}
		ad, route, outPinned = *st.adapter, st.route, true
	case !adPinned || !inPinned || !outPinned:
		// execute would call the adapter and both tokens; none of them is called unless pinned.
		return nil, fail(CodeNotPinned)
	default:
		var ok bool
		if route, ok = ad.Route(g.TokenIn, g.TokenOut); !ok {
			return nil, fail(CodeRouteUnavailable)
		}
	}
	s := Simulation{
		GrantID:      id.String(),
		Operator:     hexAddr(g.Operator),
		Block:        head.Number.Uint64(),
		AmountIn:     amountIn.String(),
		Route:        hexutil.Encode(route),
		RouteHash:    vault.RouteHash(route).Hex(),
		GasLimit:     u64(a.o.Chain.ExecuteGasLimit),
		NativeSymbol: a.o.Chain.NativeSymbol,
	}
	// The effective minimum is never below the vault's own oracle floor or the venue quote less the slippage limit: a
	// lower minAmountOut cannot weaken it. With the price check off and no quote, nothing bounds it: the call is not run.
	m, terr := a.minOut(ctx, id, g, &ad, outPinned, route, amountIn)
	if terr != nil {
		return nil, terr
	}
	s.OracleFloorOut = decPtr(m.floor)
	// The same holds as quote_within_grant and execute_trade: no usable vault floor with the price check on
	// (price-unavailable), or no venue quote with it off (quote-unavailable). The call is not run.
	if blocker := m.hold; blocker != "" {
		s.Blocker, s.EffectiveMinAmountOut = &blocker, minOut.String()
		s.Deadline = new(big.Int).SetUint64(head.Time + uint64(deadlineSeconds)).String()
		return s, nil
	}
	if m.res.MinOut != nil && m.res.MinOut.Cmp(minOut) > 0 {
		minOut = new(big.Int).Set(m.res.MinOut)
	}
	s.EffectiveMinAmountOut = minOut.String()
	deadline := new(big.Int).SetUint64(head.Time + uint64(deadlineSeconds))
	s.Deadline = deadline.String()
	data, err := vault.PackExecute(id, amountIn, minOut, route, deadline)
	if err != nil {
		return nil, fail(CodeInvalidArguments)
	}
	to := a.o.Vault
	out, err := a.o.RPC.CallContract(ctx, ethereum.CallMsg{From: g.Operator, To: &to, Gas: a.o.Chain.ExecuteGasLimit, Data: data}, nil)
	if err != nil {
		code, isRevert := revertCode(vault.WrapRevert(err))
		if !isRevert {
			return nil, fail(CodeRPCUnavailable)
		}
		s.RevertCode = &code
	} else if got, err := vault.UnpackExecute(out); err == nil {
		s.OK = true
		s.SimulatedAmountOut = decPtr(got)
	} else {
		code := "unknown-revert"
		s.RevertCode = &code
	}
	if price, err := a.o.RPC.SuggestGasPrice(ctx); err == nil && price != nil {
		s.GasPriceWei = decPtr(price)
		s.MaxGasCostWei = decPtr(new(big.Int).Mul(price, new(big.Int).SetUint64(a.o.Chain.ExecuteGasLimit)))
		s.GasPriceGwei, s.MaxGasCostNative = a.gasUnits(price)
	}
	return s, nil
}
