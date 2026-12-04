package agent_test

import (
	"context"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/ethclient"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
)

// rebuild replaces the rig's agent with one built from modified options, on the same state directory and RPC.
func (r *actionRig) rebuild(f func(o *agent.Options)) {
	r.t.Helper()
	o := r.opts
	f(&o)
	a, err := agent.New(o)
	if err != nil {
		r.t.Fatal(err)
	}
	r.opts, r.agent = o, a
}

func (r *actionRig) client() *ethclient.Client { return r.opts.RPC.(*ethclient.Client) }

// flakySender wraps the rig's ethclient to model an ambiguous send, a node that has no receipt yet, and a mined nonce.
type flakySender struct {
	*ethclient.Client
	mu sync.Mutex
	// ambiguous forwards the send, then reports an error, as a node that accepted it and timed out does.
	ambiguous bool
	// hideReceipts answers every receipt lookup with not-found.
	hideReceipts bool
	// minedNonce, when set, is the operator's mined nonce.
	minedNonce *uint64
	sends      []common.Hash
	beforeSend func(tx *types.Transaction)
	tip        *big.Int
}

func (s *flakySender) SendTransaction(ctx context.Context, tx *types.Transaction) error {
	s.mu.Lock()
	s.sends = append(s.sends, tx.Hash())
	f, ambiguous := s.beforeSend, s.ambiguous
	s.mu.Unlock()
	if f != nil {
		f(tx)
	}
	if err := s.Client.SendTransaction(ctx, tx); err != nil {
		return err
	}
	if ambiguous {
		return errors.New("i/o timeout")
	}
	return nil
}

func (s *flakySender) TransactionReceipt(ctx context.Context, h common.Hash) (*types.Receipt, error) {
	s.mu.Lock()
	hide := s.hideReceipts
	s.mu.Unlock()
	if hide {
		return nil, ethereum.NotFound
	}
	return s.Client.TransactionReceipt(ctx, h)
}

func (s *flakySender) NonceAt(ctx context.Context, a common.Address, b *big.Int) (uint64, error) {
	s.mu.Lock()
	n := s.minedNonce
	s.mu.Unlock()
	if n != nil {
		return *n, nil
	}
	return s.Client.NonceAt(ctx, a, b)
}

func (s *flakySender) SuggestGasTipCap(ctx context.Context) (*big.Int, error) {
	if s.tip != nil {
		return s.tip, nil
	}
	return s.Client.SuggestGasTipCap(ctx)
}

// PendingNonceAt counts the distinct transactions sent on top of the fake node's fixed nonce, so a new execute gets a
// new nonce.
func (s *flakySender) PendingNonceAt(ctx context.Context, a common.Address) (uint64, error) {
	n, err := s.Client.PendingNonceAt(ctx, a)
	s.mu.Lock()
	defer s.mu.Unlock()
	seen := map[common.Hash]bool{}
	for _, h := range s.sends {
		seen[h] = true
	}
	return n + uint64(len(seen)), err
}

func (s *flakySender) set(f func(s *flakySender)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f(s)
}

func sentFiles(t *testing.T, stateDir string) []string {
	t.Helper()
	ents, err := os.ReadDir(filepath.Join(stateDir, "sent"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range ents {
		out = append(out, e.Name())
	}
	return out
}

// --- fee cap ---

// A legacy gas price above the operator's lowered cap holds before anything is signed; New refuses a cap above the
// pinned one.
func TestFeeCapHoldsAboveCap(t *testing.T) {
	r := newRig(t, rigOptions{live: true})
	o := r.opts
	o.Actions.Guards.MaxFeePerGasWei = big.NewInt(4_000_000_000_001)
	if _, err := agent.New(o); err == nil || !strings.Contains(err.Error(), "above the pinned ceiling") {
		t.Fatalf("cap above pinned: %v", err)
	}
	r.rebuild(func(o *agent.Options) { o.Actions.Guards.MaxFeePerGasWei = big.NewInt(agenttest.GasPrice - 1) })
	tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradeHeld || str(tr.HoldReason) != agent.HoldGasPriceAboveCap || tr.TxHash != nil {
		t.Fatalf("%+v", tr)
	}
	if r.rpc.count("eth_sendRawTransaction") != 0 || len(sentFiles(t, r.stateDir)) != 0 {
		t.Fatal("signed above the cap")
	}
}

// A legacy price exactly at the cap signs at that price.
func TestFeeCapSignsAtCap(t *testing.T) {
	r := newRig(t, rigOptions{live: true})
	r.rebuild(func(o *agent.Options) { o.Actions.Guards.MaxFeePerGasWei = big.NewInt(agenttest.GasPrice) })
	tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradeExecuted || len(r.rpc.sent) != 1 || r.rpc.sent[0].GasPrice().Int64() != agenttest.GasPrice {
		t.Fatalf("%+v", tr)
	}
	if len(sentFiles(t, r.stateDir)) != 0 {
		t.Fatal("a mined execute left its pending record")
	}
}

// An EIP-1559 quote above the pinned cap (here a huge tip from the node) is signed with maxFeePerGas and the tip
// clipped to the cap.
func TestFeeCapClipsEIP1559(t *testing.T) {
	r := newRig(t, rigOptions{live: true})
	cap296, _ := agent.PinnedFeeCap(296)
	s := &flakySender{Client: r.client(), tip: new(big.Int).Mul(cap296.MaxFeePerGasWei, big.NewInt(3))}
	r.rebuild(func(o *agent.Options) {
		o.Chain.FeeMode = agent.FeeModeEIP1559
		o.Actions.Sender = s
	})
	tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradeExecuted || len(r.rpc.sent) != 1 || str(tr.GasPriceWei) != cap296.MaxFeePerGasWei.String() {
		t.Fatalf("%+v", tr)
	}
	tx := r.rpc.sent[0]
	if tx.Type() != types.DynamicFeeTxType || tx.GasFeeCap().Cmp(cap296.MaxFeePerGasWei) != 0 || tx.GasTipCap().Cmp(cap296.MaxFeePerGasWei) != 0 {
		t.Fatalf("type %d feeCap %s tip %s", tx.Type(), tx.GasFeeCap(), tx.GasTipCap())
	}
}

// gas limit × fee cap above a lowered per-trade budget holds.
func TestFeeBudgetHolds(t *testing.T) {
	r := newRig(t, rigOptions{live: true})
	r.rebuild(func(o *agent.Options) {
		o.Actions.Guards.MaxTradeFeeWei = new(big.Int).Sub(new(big.Int).Mul(big.NewInt(agenttest.GasPrice), big.NewInt(320_000)), big.NewInt(1))
	})
	if tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`); tr.Status != agent.TradeHeld || str(tr.HoldReason) != agent.HoldGasCostAboveBudget {
		t.Fatalf("%+v", tr)
	}
	if r.rpc.count("eth_sendRawTransaction") != 0 {
		t.Fatal("signed over budget")
	}
}

// --- write throttle ---

// The write tools share a per-minute budget; read tools do not use it; the budget refills after a minute.
func TestWriteRateLimit(t *testing.T) {
	r := newRig(t, rigOptions{})
	clock := agenttest.Now()
	r.rebuild(func(o *agent.Options) { o.Now = func() time.Time { return clock } })
	for i := 0; i < agent.DefaultWriteCallsPerMinute; i++ {
		if tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`); tr.Status != agent.TradeDryRunOK {
			t.Fatalf("call %d: %+v", i, tr)
		}
	}
	for _, tool := range []struct{ name, args string }{
		{agent.ToolExecuteTrade, `{"grantId":"2","amountIn":"5000000"}`},
		{agent.ToolProposePermission, `{"kind":"permit.revoke","grantIds":["2"]}`},
		{agent.ToolAuthorizeReporter, `{"grantId":"2"}`},
	} {
		e, res := r.call(tool.name, tool.args)
		if e.Error == nil || e.Error.Code != agent.CodeWriteRateLimited || !res.IsError {
			t.Fatalf("%s over the limit: %s", tool.name, res.Text)
		}
	}
	if e, res := r.call(agent.ToolGrantLimits, `{"grantId":"2"}`); e.Error != nil {
		t.Fatalf("read tool throttled by writes: %s", res.Text)
	}
	clock = clock.Add(61 * time.Second)
	if tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`); tr.Status != agent.TradeDryRunOK {
		t.Fatalf("after a minute: %+v", tr)
	}
}

// Live, a second execute_trade within the default cooldown of a broadcast is refused with trade-cooldown, before any
// chain access; after the cooldown it trades.
func TestTradeCooldown(t *testing.T) {
	r := newRig(t, rigOptions{live: true})
	clock := agenttest.Now()
	r.rebuild(func(o *agent.Options) {
		o.Now = func() time.Time { return clock }
		o.Actions.Guards.TradeMinInterval = 0
	})
	if tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`); tr.Status != agent.TradeExecuted {
		t.Fatalf("%+v", tr)
	}
	calls := r.rpc.count("eth_call")
	clock = clock.Add(agent.DefaultTradeMinInterval - time.Second)
	e, res := r.call(agent.ToolExecuteTrade, `{"grantId":"2","amountIn":"5000000"}`)
	if e.Error == nil || e.Error.Code != agent.CodeTradeCooldown || !res.IsError || r.rpc.count("eth_call") != calls {
		t.Fatalf("within the cooldown: %s", res.Text)
	}
	clock = clock.Add(2 * time.Second)
	if tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`); tr.Status != agent.TradeExecuted || len(r.rpc.sent) != 2 {
		t.Fatalf("after the cooldown: %+v", tr)
	}
}

// --- durable reconciliation ---

// The pending record is on disk before the send. An ambiguous send (accepted, then an error) keeps it. The next
// execute_trade finds the receipt, records its revert on the breaker, and resolves the record; its own revert then
// latches the breaker.
func TestAmbiguousSendReconcilesMinedReceipt(t *testing.T) {
	r := newRig(t, rigOptions{live: true})
	s := &flakySender{Client: r.client(), ambiguous: true}
	s.beforeSend = func(tx *types.Transaction) {
		files := sentFiles(t, r.stateDir)
		if len(files) != 1 || !strings.Contains(files[0], strings.ToLower(tx.Hash().Hex())) {
			t.Errorf("no pending record for %s before the send: %v", tx.Hash(), files)
		}
		b, err := os.ReadFile(filepath.Join(r.stateDir, "sent", files[0]))
		raw, _ := tx.MarshalBinary()
		if err != nil || !strings.Contains(string(b), common.Bytes2Hex(raw)) || !strings.Contains(string(b), `"grantId":"2"`) {
			t.Errorf("record does not hold the signed bytes and grant: %s", b)
		}
	}
	r.rebuild(func(o *agent.Options) { o.Actions.Sender = s })
	r.rpc.receiptStatus = types.ReceiptStatusFailed
	tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradeSendFailed || tr.TxHash == nil || tr.Breaker.ConsecutiveReverts != 0 {
		t.Fatalf("ambiguous send: %+v", tr)
	}
	if files := sentFiles(t, r.stateDir); len(files) != 1 {
		t.Fatalf("pending record after an ambiguous send: %v", files)
	}
	first := *tr.TxHash

	s.set(func(s *flakySender) { s.ambiguous, s.beforeSend = false, nil })
	tr = r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradeReverted || tr.Breaker.ConsecutiveReverts != 2 || !tr.Breaker.Latched || str(tr.TxHash) == first {
		t.Fatalf("after reconciling a mined revert: %+v", tr)
	}
	if files := sentFiles(t, r.stateDir); len(files) != 0 {
		t.Fatalf("records left: %v", files)
	}
	if tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`); tr.Status != agent.TradeHeld || str(tr.HoldReason) != agent.HoldBreakerOpen {
		t.Fatalf("latched: %+v", tr)
	}
}

// A receipt timeout keeps the record. While the transaction has no receipt and the mined nonce has not passed it,
// every execute_trade holds with pending-tx-unresolved and sends the same signed bytes again, never a new
// transaction. Once the mined nonce passes it with no receipt (replaced or dropped), the next trade proceeds.
func TestUnresolvedPendingLatches(t *testing.T) {
	r := newRig(t, rigOptions{live: true})
	s := &flakySender{Client: r.client(), hideReceipts: true}
	r.rebuild(func(o *agent.Options) {
		o.Actions.Sender = s
		o.Actions.ReceiptTimeout = 20 * time.Millisecond
	})
	tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
	if tr.Status != agent.TradePending || !tr.Broadcast || tr.TxHash == nil {
		t.Fatalf("receipt timeout: %+v", tr)
	}
	first := common.HexToHash(*tr.TxHash)
	for i := 0; i < 2; i++ {
		tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`)
		if tr.Status != agent.TradeHeld || str(tr.HoldReason) != agent.HoldPendingTx || tr.TxHash != nil {
			t.Fatalf("unresolved %d: %+v", i, tr)
		}
	}
	if len(s.sends) != 3 || s.sends[1] != first || s.sends[2] != first || len(r.rpc.sent) != 3 {
		t.Fatalf("sends %v", s.sends)
	}
	if files := sentFiles(t, r.stateDir); len(files) != 1 {
		t.Fatalf("records: %v", files)
	}

	eight := uint64(8)
	s.set(func(s *flakySender) { s.minedNonce, s.hideReceipts = &eight, false })
	r.rpc.mu.Lock()
	delete(r.rpc.receipts, first)
	r.rpc.mu.Unlock()
	if tr := r.trade(`{"grantId":"2","amountIn":"5000000"}`); tr.Status != agent.TradeExecuted || tr.Breaker.ConsecutiveReverts != 0 {
		t.Fatalf("after the nonce passed: %+v", tr)
	}
	if files := sentFiles(t, r.stateDir); len(files) != 0 {
		t.Fatalf("records left: %v", files)
	}
}
