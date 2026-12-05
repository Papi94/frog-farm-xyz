package agent

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"slices"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/oplock"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Trade statuses.
const (
	TradeExecuted   = "executed"
	TradeDryRunOK   = "dry-run-ok"
	TradeHeld       = "held"
	TradeReverted   = "reverted"
	TradePending    = "pending"
	TradeSendFailed = "send-failed"
)

// Hold codes of execute_trade. A hold can also carry a grant_limits blocker code or, when the simulation reverted,
// the vault's custom error name, such as GrantRevokedError or AmountAboveTradeLimit.
const (
	HoldBreakerOpen       = "breaker-open"
	HoldOperatorBusy      = "operator-busy"
	HoldHouseOperator     = "house-operator"
	HoldNotOwnGrant       = "not-own-grant"
	HoldExpiryNear        = "grant-expiry-near"
	HoldSimulationLow     = "simulation-below-min"
	HoldOperatorGasLow    = "operator-gas-low"
	HoldSenderUnavailable = "sender-unavailable"
)

// ExpiryGuardSeconds is the end of a grant in which execute_trade does not trade: a transaction sent then could land
// after expiry and still burn gas.
const ExpiryGuardSeconds = 600

// TradeBreaker is the breaker state in a trade result.
type TradeBreaker struct {
	ConsecutiveReverts uint32 `json:"consecutiveReverts"`
	Latched            bool   `json:"latched"`
}

// Trade is the execute_trade result. Raw amounts are base units and wei as decimal strings.
type Trade struct {
	DryRun    bool   `json:"dryRun"`
	Broadcast bool   `json:"broadcast"`
	Status    string `json:"status"`
	// HoldReason is set exactly when Status is held: a code, never text.
	HoldReason        *string `json:"holdReason"`
	GrantID           string  `json:"grantId"`
	Operator          string  `json:"operator"`
	Block             uint64  `json:"block"`
	RequestedAmountIn string  `json:"requestedAmountIn"`
	EffectiveAmountIn string  `json:"effectiveAmountIn"`
	ClampedBy         *string `json:"clampedBy"`
	// OracleFloorOut is FrogVault.priceFloor for the effective amount, null when the vault's price check is off.
	// EffectiveMinAmountOut is never below it, nor below the venue quote less MaxSlippageBps; MinOutBasis names which
	// of the two, or the caller's minAmountOut, set it.
	OracleFloorOut        *string `json:"oracleFloorOut"`
	EffectiveMinAmountOut *string `json:"effectiveMinAmountOut"`
	MinOutBasis           *string `json:"minOutBasis"`
	MaxSlippageBps        int64   `json:"maxSlippageBps"`
	Route                 *string `json:"route"`
	RouteHash             *string `json:"routeHash"`
	Deadline              *string `json:"deadline"`
	SimulatedAmountOut    *string `json:"simulatedAmountOut"`
	// RevertCode is the simulation's revert: the vault's custom error name, error-string, or unknown-revert.
	RevertCode    *string `json:"revertCode"`
	FeeMode       string  `json:"feeMode"`
	GasLimit      string  `json:"gasLimit"`
	GasPriceWei   *string `json:"gasPriceWei"`
	MaxGasCostWei *string `json:"maxGasCostWei"`
	// L1FeeWei is the L1 data fee estimate on an OP-stack chain such as Base, with its 25% margin: the GasPriceOracle's
	// getL1Fee for the unsigned execute. It is null on a chain with no L1 data fee. The per-trade budget and the
	// operator's gas balance must cover MaxGasCostWei plus it.
	L1FeeWei           *string `json:"l1FeeWei"`
	OperatorBalanceWei *string `json:"operatorBalanceWei"`
	// The *Gwei and *Native fields restate the wei fields exactly: gwei is 10^9 wei, native is 10^18 wei of
	// NativeSymbol.
	GasPriceGwei          *string `json:"gasPriceGwei"`
	MaxGasCostNative      *string `json:"maxGasCostNative"`
	L1FeeNative           *string `json:"l1FeeNative"`
	OperatorBalanceNative *string `json:"operatorBalanceNative"`
	NativeSymbol          string  `json:"nativeSymbol"`
	TxHash                *string `json:"txHash"`
	Nonce                 *string `json:"nonce"`
	BlockNumber           *uint64 `json:"blockNumber"`
	ActualAmountOut       *string `json:"actualAmountOut"`
	GasUsed               *string `json:"gasUsed"`
	FeeWei                *string `json:"feeWei"`
	FeeNative             *string `json:"feeNative"`
	// Blockers are grant_limits' blockers at the block read.
	Blockers   []string     `json:"blockers"`
	Breaker    TradeBreaker `json:"breaker"`
	ReasonCode *string      `json:"reasonCode"`
}

type tradeArgs struct {
	Vault           string `json:"vault"`
	GrantID         string `json:"grantId"`
	AmountIn        string `json:"amountIn"`
	MinAmountOut    string `json:"minAmountOut"`
	DeadlineSeconds *int   `json:"deadlineSeconds"`
	ReasonCode      string `json:"reasonCode"`
	Route           string `json:"route"`
}

// executeTrade swaps within one of the agent's own live grants. Every check runs in practice mode too; only the
// broadcast is skipped, and in practice there is no sender to broadcast with.
//
// The order: the revert breaker, the operator lock, the house-operator refusal, the grant's on-chain state (own
// grant, pinned adapter, pinned tokens, pinned and allowed route), the last 10 minutes of the grant, the clamp to
// min(requested, per-trade cap, budget left, vault balance), the least minAmountOut from minout (the oracle floor
// raised to the venue quote less the slippage limit, or with the price check off that quote bound alone), the
// eth_call simulation from the operator with the pinned gas limit, the fee cap and per-trade budget (with the L1 data
// fee estimate on an OP-stack chain), the operator's gas balance, and then, live only, sign, send, and wait for the
// receipt. A revoked, expired, or rate-limited grant reaches the simulation and holds
// there with the vault's own revert code.
func (a *Agent) executeTrade(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in tradeArgs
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
	var userMin *big.Int
	if in.MinAmountOut != "" {
		if userMin, terr = amount(in.MinAmountOut, "/minAmountOut"); terr != nil {
			return nil, terr
		}
	}
	deadlineSeconds := DefaultDeadlineSeconds
	if in.DeadlineSeconds != nil {
		deadlineSeconds = *in.DeadlineSeconds
	}
	ra, terr := routeArg(in.Route, "/route")
	if terr != nil {
		return nil, terr
	}
	op := *a.o.Keys.Operator()
	t := Trade{
		DryRun:            a.o.Practice,
		GrantID:           id.String(),
		Operator:          hexAddr(op),
		RequestedAmountIn: requested.String(),
		EffectiveAmountIn: "0",
		FeeMode:           a.o.Chain.FeeMode,
		NativeSymbol:      a.o.Chain.NativeSymbol,
		GasLimit:          u64(a.o.Chain.ExecuteGasLimit),
		Blockers:          []string{},
	}
	if in.ReasonCode != "" {
		rc := in.ReasonCode
		t.ReasonCode = &rc
	}
	hold := func(code string) (any, *ToolError) {
		t.Status, t.HoldReason = TradeHeld, &code
		return t, nil
	}

	dir, terr := a.stateDir()
	if terr != nil {
		return nil, terr
	}
	br, err := ReadBreaker(dir, a.o.Chain.ChainID, op)
	if err != nil {
		br = Breaker{ConsecutiveReverts: BreakerRevertLimit, Latched: true}
	}
	t.Breaker = TradeBreaker{ConsecutiveReverts: br.ConsecutiveReverts, Latched: br.Latched}
	if br.Latched {
		return hold(HoldBreakerOpen)
	}
	locks, terr := a.stateSubdir(locksDir)
	if terr != nil {
		return nil, terr
	}
	lock, err := oplock.Acquire(locks, a.o.Chain.ChainID, op)
	if errors.Is(err, oplock.ErrHeld) {
		return hold(HoldOperatorBusy)
	}
	if err != nil {
		return nil, fail(CodeStateUnavailable)
	}
	defer func() { _ = lock.Release() }()
	if a.o.Chain.IsHouseOperator(op) {
		return hold(HoldHouseOperator)
	}
	// Resolve earlier signed executes first: their outcomes feed the breaker, and an unresolved one blocks a new nonce.
	if code, terr := a.reconcileSent(ctx, dir, op, &t); terr != nil {
		return nil, terr
	} else if code != "" {
		return hold(code)
	}
	if t.Breaker.Latched {
		return hold(HoldBreakerOpen)
	}

	st, terr := a.readLimitsRoute(ctx, id, ra)
	if terr != nil {
		return nil, terr
	}
	g := st.grant
	t.Block, t.Blockers = st.out.Block, append([]string{}, st.out.Blockers...)
	if g.Operator != op {
		return hold(HoldNotOwnGrant)
	}
	if g.Invalidated {
		return hold(vault.CodeGrantInvalidated)
	}
	// readLimits calls no contract the manifest does not pin; route is set only for a pinned adapter and tokens, or
	// for an owner-enabled custom adapter on a testnet that passed every rule (customadapter.go).
	switch {
	case st.customBlock != "":
		return hold(st.customBlock)
	case st.adapter == nil:
		return hold(BlockAdapterNotPinned)
	case st.custom == nil && (st.out.TokenIn.Symbol == nil || st.out.TokenOut.Symbol == nil):
		return hold(BlockTokenNotPinned)
	case st.route == nil:
		return hold(BlockRouteNotPinned)
	}
	route := st.route
	t.Route, t.RouteHash = st.out.Route, st.out.RouteHash
	if !st.out.RouteAllowed {
		return hold(BlockRouteNotAllowed)
	}
	if slices.Contains(st.out.Blockers, vault.CodeOracleCheckRequired) {
		return hold(vault.CodeOracleCheckRequired)
	}
	if slices.Contains(st.out.Blockers, BlockUnboundedPrice) {
		return hold(BlockUnboundedPrice)
	}
	now := st.head.Time
	if !g.Revoked && now < g.Expiry && g.Expiry-now <= ExpiryGuardSeconds {
		return hold(HoldExpiryNear)
	}

	effective := new(big.Int).Set(requested)
	for _, l := range []struct {
		code string
		v    *big.Int
	}{{ClampCap, g.MaxAmountPerTrade}, {ClampBudget, g.Remaining()}, {ClampBalance, st.balance}} {
		if effective.Cmp(l.v) > 0 {
			effective.Set(l.v)
			code := l.code
			t.ClampedBy = &code
		}
	}
	t.EffectiveAmountIn = effective.String()
	if effective.Sign() == 0 {
		if g.Remaining().Sign() == 0 {
			return hold(BlockBudgetUsed)
		}
		return hold(BlockNoVaultBalance)
	}

	// The minimum: the oracle floor raised to the venue quote less the slippage limit, or with the vault's price check
	// off that quote bound alone. With the check off and no quote nothing bounds the swap, so it holds.
	m, terr := a.minOut(ctx, id, g, st.adapter, true, route, effective)
	if terr != nil {
		return nil, terr
	}
	if m.hold != "" {
		return hold(m.hold)
	}
	t.OracleFloorOut, t.MaxSlippageBps = decPtr(m.floor), m.res.SlippageBps
	minOut := new(big.Int).Set(m.res.MinOut)
	basis := m.res.Basis
	if userMin != nil && userMin.Cmp(minOut) > 0 {
		minOut.Set(userMin)
		basis = "caller"
	}
	t.MinOutBasis = &basis
	if minOut.Sign() == 0 {
		minOut.SetInt64(1)
	}
	t.EffectiveMinAmountOut = decPtr(minOut)
	deadline := new(big.Int).SetUint64(now + uint64(deadlineSeconds))
	t.Deadline = decPtr(deadline)
	data, err := vault.PackExecute(id, effective, minOut, route, deadline)
	if err != nil {
		return nil, fail(CodeInvalidArguments)
	}
	to := a.o.Vault
	msg := ethereum.CallMsg{From: op, To: &to, Gas: a.o.Chain.ExecuteGasLimit, Data: data}
	out, err := a.o.RPC.CallContract(ctx, msg, nil)
	if err != nil {
		code, isRevert := revertCode(vault.WrapRevert(err))
		if !isRevert {
			return nil, fail(CodeRPCUnavailable)
		}
		t.RevertCode = &code
		return hold(code)
	}
	got, err := vault.UnpackExecute(out)
	if err != nil {
		code := "unknown-revert"
		t.RevertCode = &code
		return hold(code)
	}
	t.SimulatedAmountOut = decPtr(got)
	if got.Cmp(minOut) < 0 {
		return hold(HoldSimulationLow)
	}

	price, tip, terr := a.feeQuote(ctx, st.head)
	if terr != nil {
		return nil, terr
	}
	fc := a.o.Actions.Guards.feeCap
	price, tip, code := capFee(fc, a.o.Chain.FeeMode == FeeModeLegacy, a.o.Chain.ExecuteGasLimit, price, tip, st.head)
	if code != "" {
		return hold(code)
	}
	maxCost := new(big.Int).Mul(price, new(big.Int).SetUint64(a.o.Chain.ExecuteGasLimit))
	t.GasPriceWei, t.MaxGasCostWei = decPtr(price), decPtr(maxCost)
	t.GasPriceGwei, t.MaxGasCostNative = a.gasUnits(price)
	// On an OP-stack chain the L1 data fee, with its margin, joins the per-trade budget and the gas balance check.
	l1, code := a.l1Fee(ctx, fc, msg, price, tip)
	if code != "" {
		return hold(code)
	}
	need := new(big.Int).Set(maxCost)
	if l1 != nil {
		t.L1FeeWei, t.L1FeeNative = decPtr(l1), decUnits(l1, 18)
		if !withinBudget(fc, a.o.Chain.ExecuteGasLimit, price, l1) {
			return hold(HoldGasCostAboveBudget)
		}
		need.Add(need, l1)
	}
	bal, err := a.o.RPC.BalanceAt(ctx, op, nil)
	if err != nil || bal == nil {
		return nil, fail(CodeRPCUnavailable)
	}
	t.OperatorBalanceWei, t.OperatorBalanceNative = decPtr(bal), decUnits(bal, 18)
	if bal.Cmp(need) < 0 {
		return hold(HoldOperatorGasLow)
	}
	if a.o.Practice {
		t.Status = TradeDryRunOK
		return t, nil
	}
	return a.broadcast(ctx, dir, t, msg, price, tip)
}

// feeQuote prices the execute: the legacy gas price on a legacy-gasprice chain such as Hedera, else an EIP-1559 fee
// cap of twice the base fee plus the tip. Practice mode on an EIP-1559 chain, which has no sender to ask for a tip,
// prices with the node's suggested gas price.
func (a *Agent) feeQuote(ctx context.Context, head *types.Header) (price, tip *big.Int, terr *ToolError) {
	s := a.o.Actions.Sender
	if a.o.Chain.FeeMode == FeeModeLegacy || s == nil {
		p, err := a.o.RPC.SuggestGasPrice(ctx)
		if err != nil || p == nil || p.Sign() <= 0 {
			return nil, nil, fail(CodeRPCUnavailable)
		}
		return p, nil, nil
	}
	tip, err := s.SuggestGasTipCap(ctx)
	if err != nil || tip == nil || tip.Sign() < 0 {
		return nil, nil, fail(CodeRPCUnavailable)
	}
	base := head.BaseFee
	if base == nil {
		base = new(big.Int)
	}
	return new(big.Int).Add(new(big.Int).Mul(base, big.NewInt(2)), tip), tip, nil
}

// broadcast signs the simulated execute with the local operator key, sends it, and waits for the receipt. Only live
// mode reaches it.
func (a *Agent) broadcast(ctx context.Context, dir string, t Trade, msg ethereum.CallMsg, price, tip *big.Int) (any, *ToolError) {
	s := a.o.Actions.Sender
	if s == nil {
		code := HoldSenderUnavailable
		t.Status, t.HoldReason = TradeHeld, &code
		return t, nil
	}
	op := msg.From
	nonce, err := s.PendingNonceAt(ctx, op)
	if err != nil {
		return nil, fail(CodeRPCUnavailable)
	}
	chainID := new(big.Int).SetUint64(a.o.Chain.ChainID)
	tx := a.unsignedExecuteTx(nonce, msg, price, tip)
	signed, err := types.SignTx(tx, types.LatestSignerForChainID(chainID), a.o.Keys.OperatorKey())
	if err != nil {
		return nil, fail(CodeSignerNotConfigured)
	}
	h, n := signed.Hash().Hex(), u64(nonce)
	t.TxHash, t.Nonce = &h, &n
	// The pending record is synced before the send; a send error or a missing receipt leaves it for reconcileSent.
	deadline := ""
	if t.Deadline != nil {
		deadline = *t.Deadline
	}
	if terr := a.recordSent(signed, op, t.GrantID, deadline); terr != nil {
		return nil, terr
	}
	a.noteBroadcast()
	if err := s.SendTransaction(ctx, signed); err != nil {
		t.Status = TradeSendFailed
		return t, nil
	}
	t.Broadcast = true
	t.Status = TradePending
	rc := a.waitReceipt(ctx, s, signed.Hash())
	if rc == nil {
		return t, nil
	}
	if rc.BlockNumber != nil && rc.BlockNumber.IsUint64() {
		bn := rc.BlockNumber.Uint64()
		t.BlockNumber = &bn
	}
	t.GasUsed = decPtr(new(big.Int).SetUint64(rc.GasUsed))
	paid := rc.EffectiveGasPrice
	if paid == nil || paid.Sign() == 0 {
		paid = price
	}
	fee := new(big.Int).Mul(paid, new(big.Int).SetUint64(rc.GasUsed))
	t.FeeWei, t.FeeNative = decPtr(fee), decUnits(fee, 18)
	reverted := rc.Status != types.ReceiptStatusSuccessful
	if reverted {
		t.Status = TradeReverted
	} else {
		t.Status = TradeExecuted
		if ev, err := vault.ParseExecuted(a.o.Vault, rc.Logs); err == nil {
			for _, e := range ev {
				if e.GrantID != nil && e.GrantID.String() == t.GrantID {
					t.ActualAmountOut = decPtr(e.AmountOut)
				}
			}
		}
	}
	br, err := a.recordOutcome(dir, op, reverted)
	if err != nil {
		return nil, fail(CodeStateUnavailable)
	}
	t.Breaker = TradeBreaker{ConsecutiveReverts: br.ConsecutiveReverts, Latched: br.Latched}
	// The outcome is on the breaker; a failed removal only makes the next call reconcile this receipt again.
	_ = a.resolveSent(op, nonce, signed.Hash())
	return t, nil
}

// waitReceipt polls for the receipt until ReceiptTimeout. It returns nil when none arrived: the trade is pending.
func (a *Agent) waitReceipt(ctx context.Context, s TxSender, h common.Hash) *types.Receipt {
	ctx, cancel := context.WithTimeout(ctx, a.o.Actions.ReceiptTimeout)
	defer cancel()
	tick := time.NewTicker(a.o.Actions.PollInterval)
	defer tick.Stop()
	for {
		if rc, err := s.TransactionReceipt(ctx, h); err == nil && rc != nil {
			return rc
		}
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
	}
}

// gasUnits returns the gas price in gwei and the most an execute can cost in native units, exactly.
func (a *Agent) gasUnits(price *big.Int) (gwei, maxCostNative *string) {
	return decUnits(price, 9), decUnits(new(big.Int).Mul(price, new(big.Int).SetUint64(a.o.Chain.ExecuteGasLimit)), 18)
}

// decUnits renders x / 10^decimals as an exact decimal string without trailing zeros: 1880000000000 wei is "1880"
// gwei, and 601600000000000000 wei is "0.6016" native.
func decUnits(x *big.Int, decimals int) *string {
	if x == nil {
		return nil
	}
	neg := x.Sign() < 0
	digits := new(big.Int).Abs(x).String()
	if len(digits) <= decimals {
		digits = strings.Repeat("0", decimals-len(digits)+1) + digits
	}
	whole, frac := digits[:len(digits)-decimals], strings.TrimRight(digits[len(digits)-decimals:], "0")
	s := whole
	if frac != "" {
		s += "." + frac
	}
	if neg {
		s = "-" + s
	}
	return &s
}
