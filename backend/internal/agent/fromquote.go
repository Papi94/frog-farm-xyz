package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"math/big"
	"regexp"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Codes of the fromQuote and fromExecute fills.
const (
	CodeNoDecisionReport = "no-decision-report"
	CodeTxNotFound       = "tx-not-found"
	CodeTxReverted       = "tx-reverted"
	CodeTxNotExecute     = "tx-not-execute"
)

var txHashRe = regexp.MustCompile(`^0x[0-9a-fA-F]{64}$`)

// mergePayload overlays filled members on the agent's payload object. A filled member the payload already sets is
// refused. schemaVersion defaults to "2" and the other defaults apply only when absent. The result is compact JSON
// with sorted member names.
func mergePayload(raw json.RawMessage, filled map[string]any, defaults map[string]any) ([]byte, *ToolError) {
	members := map[string]json.RawMessage{}
	if len(raw) > 0 {
		dec := json.NewDecoder(bytes.NewReader(raw))
		if err := dec.Decode(&members); err != nil {
			return nil, payloadErr("/payload")
		}
	}
	for k, v := range filled {
		if _, set := members[k]; set {
			return nil, &ToolError{Code: CodeInvalidArguments, Field: "/payload/" + k}
		}
		b, err := json.Marshal(v)
		if err != nil {
			return nil, payloadErr("/payload")
		}
		members[k] = b
	}
	for k, v := range defaults {
		if _, set := members[k]; !set {
			b, _ := json.Marshal(v)
			members[k] = b
		}
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(members); err != nil {
		return nil, payloadErr("/payload")
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// decisionFromQuote fills a decision.v2 payload from a quote_within_grant or execute_trade result. Only grantId and
// effectiveAmountIn are taken from it; every trade field is read again from the chain at the latest block: the
// grant's tokens, the pinned route hash, minAmountOut as execute_trade sets it (minout: the oracle floor raised to the
// venue quote less the slippage limit, or with the price check off that quote bound alone), the adapter quote, and an eth_call
// simulation from the grant's operator. The agent's payload supplies the rest (strategy, provider, state, reasons,
// watch, nextCheckAt).
func (a *Agent) decisionFromQuote(ctx context.Context, id *big.Int, g vault.Grant, rawQuote, rawPayload json.RawMessage) ([]byte, *ToolError) {
	var q struct {
		GrantID           string  `json:"grantId"`
		EffectiveAmountIn string  `json:"effectiveAmountIn"`
		Route             *string `json:"route"`
	}
	if err := json.Unmarshal(rawQuote, &q); err != nil || q.GrantID != id.String() {
		return nil, &ToolError{Code: CodeInvalidArguments, Field: "/fromQuote/grantId"}
	}
	amountIn, terr := amount(q.EffectiveAmountIn, "/fromQuote/effectiveAmountIn")
	if terr != nil {
		return nil, terr
	}
	// The quote's route is used only for an owner-enabled custom adapter, whose route the vault must still allow.
	var ra []byte
	if q.Route != nil {
		if ra, terr = routeArg(*q.Route, "/fromQuote/route"); terr != nil {
			return nil, terr
		}
	}
	st, terr := a.readLimitsRoute(ctx, id, ra)
	if terr != nil {
		return nil, terr
	}
	if st.customBlock != "" {
		return nil, &ToolError{Code: st.customBlock, Field: "/fromQuote"}
	}
	if st.route == nil || st.out.RouteHash == nil {
		return nil, &ToolError{Code: CodeRouteNotPinned, Field: "/fromQuote"}
	}
	if st.out.PriceBound == minout.BoundNone && minout.Mainnet(a.o.Chain.ChainID) {
		return nil, &ToolError{Code: BlockUnboundedPrice, Field: "/fromQuote"}
	}
	_, outPinned := a.o.Chain.Token(g.TokenOut)
	m, terr := a.minOut(ctx, id, g, st.adapter, outPinned, st.route, amountIn)
	if terr != nil {
		return nil, terr
	}
	if m.hold != "" {
		return nil, &ToolError{Code: m.hold, Field: "/fromQuote"}
	}
	minOut := new(big.Int).Set(m.res.MinOut)
	deadline := st.head.Time + DefaultDeadlineSeconds
	// The check names the bound that set the minimum: the vault's oracle floor, or with the price check off the venue
	// quote less the slippage limit.
	check := "oracle-floor"
	if !m.checked {
		check = "min-out"
	}
	filled := map[string]any{
		"assetIn": hexAddr(g.TokenIn), "assetOut": hexAddr(g.TokenOut), "amountIn": amountIn.String(),
		"minAmountOut": minOut.String(), "routeHash": *st.out.RouteHash, "routeSource": "static",
		"deadline": deadline, "expiresAt": deadline,
		"checks": []map[string]any{{"name": check, "ok": true}, {"name": "route-allowed", "ok": st.out.RouteAllowed}},
	}
	if st.custom != nil {
		// The grant names the adapter; these checks say it is an owner-enabled custom adapter whose code matched.
		filled["checks"] = append(filled["checks"].([]map[string]any),
			map[string]any{"name": CheckCustomAdapter, "ok": true}, map[string]any{"name": CheckAdapterCodehash, "ok": true})
	}
	if st.adapter != nil && st.adapter.Quote == QuoteOracleSwap {
		if vals, err := a.call(ctx, oracleSwap, g.Adapter, "quote", g.TokenIn, g.TokenOut, amountIn); err == nil {
			if out := vals[0].(*big.Int); out.Sign() > 0 {
				filled["quotedAmountOut"] = out.String()
			}
		}
	}
	data, err := vault.PackExecute(id, amountIn, minOut, st.route, new(big.Int).SetUint64(deadline))
	if err != nil {
		return nil, fail(CodeInvalidArguments)
	}
	to := a.o.Vault
	sim := map[string]any{"ok": false}
	if out, err := a.o.RPC.CallContract(ctx, ethereum.CallMsg{From: g.Operator, To: &to, Gas: a.o.Chain.ExecuteGasLimit, Data: data}, nil); err == nil {
		if got, err := vault.UnpackExecute(out); err == nil && got.Cmp(minOut) >= 0 {
			sim = map[string]any{"ok": true, "amountOut": got.String()}
		}
	} else if _, isRevert := revertCode(vault.WrapRevert(err)); !isRevert {
		return nil, fail(CodeRPCUnavailable)
	}
	filled["simulation"] = sim
	return mergePayload(rawPayload, filled, map[string]any{
		"schemaVersion": "2", "dryRun": a.o.Practice, "checkedAt": u64(uint64(a.o.Now().Unix())),
	})
}

type receiptReader interface {
	TransactionReceipt(ctx context.Context, txHash common.Hash) (*types.Receipt, error)
}

// contextFromExecute fills an execution-context.v2 payload for an execute the agent's grant made: the receipt must
// be successful and carry the vault's Executed event for this grant and its operator. decisionSequence is the
// sequence of the last decision report this agent signed for the grant.
func (a *Agent) contextFromExecute(ctx context.Context, id *big.Int, g vault.Grant, txHash string, rawPayload json.RawMessage) ([]byte, *ToolError) {
	if !txHashRe.MatchString(txHash) {
		return nil, &ToolError{Code: CodeInvalidArguments, Field: "/fromExecute"}
	}
	seq := a.getCounter(decisionKey(a.o.Chain.ChainID, a.o.Vault, id, g.Operator))
	if seq == 0 {
		return nil, &ToolError{Code: CodeNoDecisionReport, Field: "/fromExecute"}
	}
	rr, ok := a.o.RPC.(receiptReader)
	if !ok {
		return nil, fail(CodeRPCUnavailable)
	}
	h := common.HexToHash(txHash)
	rc, err := rr.TransactionReceipt(ctx, h)
	if err != nil || rc == nil {
		return nil, &ToolError{Code: CodeTxNotFound, Field: "/fromExecute"}
	}
	if rc.Status != types.ReceiptStatusSuccessful {
		return nil, &ToolError{Code: CodeTxReverted, Field: "/fromExecute"}
	}
	ev, err := vault.ParseExecuted(a.o.Vault, rc.Logs)
	found := false
	for _, e := range ev {
		if e.GrantID != nil && e.GrantID.Cmp(id) == 0 && e.Operator == g.Operator {
			found = true
		}
	}
	if err != nil || !found {
		return nil, &ToolError{Code: CodeTxNotExecute, Field: "/fromExecute"}
	}
	return mergePayload(rawPayload, map[string]any{"txHash": hexHash(h), "decisionSequence": u64(seq)},
		map[string]any{"schemaVersion": "2"})
}
