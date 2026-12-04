package agent

import (
	"context"
	"encoding/json"
	"math/big"
	"slices"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common/hexutil"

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
	// OracleFloorOut is FrogVault.priceFloor for the effective amount: the least tokenOut an execute may accept.
	OracleFloorOut  *string `json:"oracleFloorOut"`
	QuotedAmountOut *string `json:"quotedAmountOut"`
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
	st, terr := a.readLimits(ctx, id)
	if terr != nil {
		return nil, terr
	}
	g := st.grant
	q := Quote{
		GrantID:           id.String(),
		Block:             st.out.Block,
		RequestedAmountIn: requested.String(),
		OracleChecked:     st.out.OracleChecked,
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

	var floor, quoted *big.Int
	// priceFloor runs the grant's tokens' feeds inside the vault, so it too waits for a pinned route.
	if effective.Sign() > 0 && st.route != nil {
		checked, f, err := a.vault().PriceFloor(ctx, id, effective)
		switch {
		case err != nil:
			if _, isRevert := revertCode(err); !isRevert {
				return nil, fail(CodeRPCUnavailable)
			}
			add(BlockPriceUnavailable)
		case !checked:
			add(BlockOracleUnchecked)
		default:
			floor = f
			q.OracleFloorOut = decPtr(f)
		}
		// The adapter and tokenOut are called only when the manifest pins them.
		if st.adapter != nil && st.adapter.Quote == QuoteOracleSwap && outPinned && st.route != nil {
			vals, err := a.call(ctx, oracleSwap, g.Adapter, "quote", g.TokenIn, g.TokenOut, effective)
			if err != nil {
				if _, isRevert := revertCode(err); !isRevert {
					return nil, fail(CodeRPCUnavailable)
				}
				add(BlockQuoteUnavailable)
			} else {
				quoted = vals[0].(*big.Int)
				q.QuotedAmountOut = decPtr(quoted)
			}
			inv, err := a.balanceOf(ctx, g.TokenOut, g.Adapter)
			if err != nil {
				return nil, fail(CodeRPCUnavailable)
			}
			q.AdapterInventoryRaw = decPtr(inv)
			if quoted != nil && inv.Cmp(quoted) < 0 {
				add(BlockInventoryShort)
			}
		}
		if quoted != nil && floor != nil && quoted.Cmp(floor) < 0 {
			add(BlockBelowFloor)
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
	ad, adPinned := a.o.Chain.Adapter(g.Adapter)
	_, inPinned := a.o.Chain.Token(g.TokenIn)
	_, outPinned := a.o.Chain.Token(g.TokenOut)
	if !adPinned || !inPinned || !outPinned {
		// execute would call the adapter and both tokens; none of them is called unless pinned.
		return nil, fail(CodeNotPinned)
	}
	route, ok := ad.Route(g.TokenIn, g.TokenOut)
	if !ok {
		return nil, fail(CodeRouteUnavailable)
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
	// The effective minimum is never below the vault's own oracle floor: a lower minAmountOut cannot weaken it.
	if checked, f, err := vc.PriceFloor(ctx, id, amountIn); err == nil && checked {
		s.OracleFloorOut = decPtr(f)
		if f.Cmp(minOut) > 0 {
			minOut = new(big.Int).Set(f)
		}
	} else if err != nil {
		if _, isRevert := revertCode(err); !isRevert {
			return nil, fail(CodeRPCUnavailable)
		}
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
