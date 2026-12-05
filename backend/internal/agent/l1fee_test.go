package agent_test

import (
	"bytes"
	"context"
	"errors"
	"math/big"
	"sync"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
)

// getL1FeeSelector is keccak256("getL1Fee(bytes)")[:4].
var getL1FeeSelector = []byte{0x49, 0x94, 0x8e, 0x0e}

// l1OracleRPC wraps the rig's client with the OP-stack GasPriceOracle predeploy, and optionally a fixed operator
// balance. Every other call goes to the fake node.
type l1OracleRPC struct {
	agent.ChainClient
	mu      sync.Mutex
	fee     int64
	err     error
	balance *big.Int
	calls   []ethereum.CallMsg
}

func (o *l1OracleRPC) CallContract(ctx context.Context, msg ethereum.CallMsg, block *big.Int) ([]byte, error) {
	if msg.To != nil && *msg.To == agent.OPStackGasPriceOracle {
		o.mu.Lock()
		defer o.mu.Unlock()
		o.calls = append(o.calls, msg)
		if o.err != nil {
			return nil, o.err
		}
		return common.LeftPadBytes(big.NewInt(o.fee).Bytes(), 32), nil
	}
	return o.ChainClient.CallContract(ctx, msg, block)
}

func (o *l1OracleRPC) BalanceAt(ctx context.Context, a common.Address, block *big.Int) (*big.Int, error) {
	if o.balance != nil {
		return o.balance, nil
	}
	return o.ChainClient.BalanceAt(ctx, a, block)
}

func (o *l1OracleRPC) oracleCalls() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.calls)
}

// l1Tip is the node's tip in the Base Sepolia rig; the fixture head has no base fee, so it is also the signed fee cap.
const l1Tip = 100_000_000

// execCost is gas limit × signed fee cap in the Base Sepolia rig.
var execCost = new(big.Int).Mul(big.NewInt(l1Tip), big.NewInt(320_000))

// baseRig rebuilds the rig as an OP-stack chain (Base Sepolia's chain ID and pinned fee cap, EIP-1559) behind the
// GasPriceOracle fake, with the per-trade budget lowered to execCost + budgetL1.
func baseRig(t *testing.T, budgetL1 int64, oracle *l1OracleRPC) (*actionRig, *flakySender) {
	r := newRig(t, rigOptions{live: true})
	oracle.ChainClient = r.client()
	s := &flakySender{Client: r.client(), tip: big.NewInt(l1Tip)}
	s.beforeSend = func(*types.Transaction) {
		if oracle.oracleCalls() == 0 {
			t.Error("sent before the L1 fee was estimated")
		}
	}
	r.rebuild(func(o *agent.Options) {
		o.Chain.ChainID = 84532
		o.Chain.FeeMode = agent.FeeModeEIP1559
		o.RPC = oracle
		o.Actions.Sender = s
		o.Actions.Guards.MaxTradeFeeWei = new(big.Int).Add(execCost, big.NewInt(budgetL1))
	})
	return r, s
}

// An L1 fee within the budget signs: the estimate (800 × 1.25 = 1000) fills the budget exactly, the eth_call went to
// the predeploy with getL1Fee and the unsigned execute, and l1FeeWei reports the estimate.
func TestL1FeeWithinBudgetSigns(t *testing.T) {
	oracle := &l1OracleRPC{fee: 800}
	r, _ := baseRig(t, 1000, oracle)
	tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradeExecuted || len(r.rpc.sent) != 1 || str(tr.L1FeeWei) != "1000" || str(tr.L1FeeNative) != "0.000000000000001" ||
		str(tr.MaxGasCostWei) != execCost.String() {
		t.Fatalf("%+v", tr)
	}
	if len(oracle.calls) != 1 {
		t.Fatalf("oracle calls %d", len(oracle.calls))
	}
	call := oracle.calls[0]
	if *call.To != agent.OPStackGasPriceOracle || !bytes.Equal(call.Data[:4], getL1FeeSelector) {
		t.Fatalf("to %s data %x", call.To, call.Data[:4])
	}
	n := new(big.Int).SetBytes(call.Data[4+32 : 4+64]).Uint64()
	var priced types.Transaction
	if err := priced.UnmarshalBinary(call.Data[4+64 : 4+64+n]); err != nil {
		t.Fatal(err)
	}
	sent := r.rpc.sent[0]
	if priced.Type() != sent.Type() || priced.ChainId().Uint64() != 84532 || !bytes.Equal(priced.Data(), sent.Data()) ||
		priced.Gas() != sent.Gas() || priced.GasFeeCap().Cmp(sent.GasFeeCap()) != 0 || priced.GasTipCap().Cmp(sent.GasTipCap()) != 0 {
		t.Fatalf("priced %+v sent %+v", &priced, sent)
	}
	if raw, _ := sent.MarshalBinary(); uint64(len(raw)) > n+68 {
		t.Fatalf("sent %d bytes, priced %d plus the oracle's 68-byte signature allowance", len(raw), n)
	}
}

// The L1 fee pushes an execute that fits on execution gas alone over the budget: ceil(801 × 1.25) = 1002 > 1000.
func TestL1FeeOverBudgetHolds(t *testing.T) {
	oracle := &l1OracleRPC{fee: 801}
	r, _ := baseRig(t, 1000, oracle)
	tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradeHeld || str(tr.HoldReason) != agent.HoldGasCostAboveBudget || str(tr.L1FeeWei) != "1002" || tr.TxHash != nil {
		t.Fatalf("%+v", tr)
	}
	if r.rpc.count("eth_sendRawTransaction") != 0 || len(sentFiles(t, r.stateDir)) != 0 {
		t.Fatal("signed over budget")
	}
}

// An oracle that fails holds with l1-fee-unavailable and signs nothing.
func TestL1FeeUnavailableHolds(t *testing.T) {
	oracle := &l1OracleRPC{err: errors.New("execution reverted")}
	r, _ := baseRig(t, 1_000_000, oracle)
	tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradeHeld || str(tr.HoldReason) != agent.HoldL1FeeUnavailable || tr.L1FeeWei != nil || tr.TxHash != nil {
		t.Fatalf("%+v", tr)
	}
	if r.rpc.count("eth_sendRawTransaction") != 0 || len(sentFiles(t, r.stateDir)) != 0 {
		t.Fatal("signed without an L1 fee estimate")
	}
}

// The operator's balance must cover execution gas plus the L1 fee estimate.
func TestL1FeeInOperatorGasCheck(t *testing.T) {
	need := new(big.Int).Add(execCost, big.NewInt(1000))
	oracle := &l1OracleRPC{fee: 800, balance: new(big.Int).Sub(need, big.NewInt(1))}
	r, _ := baseRig(t, 1_000_000, oracle)
	if tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`); tr.Status != agent.TradeHeld || str(tr.HoldReason) != agent.HoldOperatorGasLow {
		t.Fatalf("%+v", tr)
	}
	oracle.balance = need
	if tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`); tr.Status != agent.TradeExecuted {
		t.Fatalf("%+v", tr)
	}
}

// Practice on an OP-stack chain estimates the L1 fee too, and never broadcasts.
func TestL1FeePractice(t *testing.T) {
	oracle := &l1OracleRPC{fee: 4}
	r, _ := baseRig(t, 1_000_000, oracle)
	r.rebuild(func(o *agent.Options) {
		o.Practice = true
		o.Actions.Sender = nil
		o.Actions.Guards.MaxTradeFeeWei = nil // practice prices at the node's gas price, clipped to the 1 gwei cap
	})
	tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradeDryRunOK || str(tr.L1FeeWei) != "5" || oracle.oracleCalls() != 1 || r.rpc.count("eth_sendRawTransaction") != 0 {
		t.Fatalf("%+v", tr)
	}
}

// Hedera has no L1 data fee: the oracle is never called, l1FeeWei is null, and the trade signs as before.
func TestL1FeeHederaUnaffected(t *testing.T) {
	r := newRig(t, rigOptions{live: true})
	oracle := &l1OracleRPC{ChainClient: r.client(), err: errors.New("must not be called")}
	r.rebuild(func(o *agent.Options) { o.RPC = oracle })
	tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradeExecuted || tr.L1FeeWei != nil || tr.L1FeeNative != nil || oracle.oracleCalls() != 0 {
		t.Fatalf("%+v", tr)
	}
}
