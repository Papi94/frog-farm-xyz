package agent

import (
	"context"
	"math/big"
	"os"
	"path/filepath"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
)

// The fee cap: a legacy price above the cap holds and one at the cap signs unchanged; an EIP-1559 quote is clipped to
// the cap (tip too) and holds only when the base fee itself is above it; the budget bounds gas limit × fee cap.
func TestCapFee(t *testing.T) {
	c := FeeCap{MaxFeePerGasWei: big.NewInt(100), MaxTradeFeeWei: big.NewInt(100 * 1000)}
	head := func(base int64) *types.Header { return &types.Header{BaseFee: big.NewInt(base)} }
	if _, _, code := capFee(c, true, 1000, big.NewInt(101), nil, head(0)); code != HoldGasPriceAboveCap {
		t.Fatalf("legacy above cap: %q", code)
	}
	if p, tip, code := capFee(c, true, 1000, big.NewInt(100), nil, head(0)); code != "" || p.Int64() != 100 || tip != nil {
		t.Fatalf("legacy at cap: %v %v %q", p, tip, code)
	}
	if p, tip, code := capFee(c, false, 1000, big.NewInt(250), big.NewInt(150), head(50)); code != "" || p.Int64() != 100 || tip.Int64() != 100 {
		t.Fatalf("1559 clipped: %v %v %q", p, tip, code)
	}
	if p, tip, code := capFee(c, false, 1000, big.NewInt(70), big.NewInt(10), head(30)); code != "" || p.Int64() != 70 || tip.Int64() != 10 {
		t.Fatalf("1559 below cap: %v %v %q", p, tip, code)
	}
	if _, _, code := capFee(c, false, 1000, big.NewInt(300), big.NewInt(1), head(101)); code != HoldGasPriceAboveCap {
		t.Fatalf("1559 base fee above cap: %q", code)
	}
	if _, _, code := capFee(c, true, 1001, big.NewInt(100), nil, head(0)); code != HoldGasCostAboveBudget {
		t.Fatalf("over budget: %q", code)
	}
	if _, _, code := capFee(FeeCap{}, true, 1, big.NewInt(1), nil, head(0)); code != HoldFeeCapNotPinned {
		t.Fatalf("no cap: %q", code)
	}
}

// Every live pinned chain has a fee cap, its budget covers the pinned gas limit at the cap, and an override can only
// lower it.
func TestPinnedFeeCaps(t *testing.T) {
	for _, ch := range Pinned().Chains {
		if ch.Status == StatusNotDeployed {
			continue
		}
		c, ok := PinnedFeeCap(ch.ChainID)
		if !ok {
			t.Fatalf("chain %d has no pinned fee cap", ch.ChainID)
		}
		if new(big.Int).Mul(c.MaxFeePerGasWei, new(big.Int).SetUint64(ch.ExecuteGasLimit)).Cmp(c.MaxTradeFeeWei) > 0 {
			t.Fatalf("chain %d: budget below gas limit × cap", ch.ChainID)
		}
		if _, err := resolveFeeCap(ch.ChainID, new(big.Int).Add(c.MaxFeePerGasWei, big.NewInt(1)), nil); err == nil {
			t.Fatalf("chain %d: an override above the pinned cap was accepted", ch.ChainID)
		}
		if _, err := resolveFeeCap(ch.ChainID, nil, new(big.Int).Add(c.MaxTradeFeeWei, big.NewInt(1))); err == nil {
			t.Fatalf("chain %d: a budget above the pinned one was accepted", ch.ChainID)
		}
		if _, err := resolveFeeCap(ch.ChainID, big.NewInt(0), nil); err == nil {
			t.Fatalf("chain %d: a zero cap was accepted", ch.ChainID)
		}
		got, err := resolveFeeCap(ch.ChainID, big.NewInt(7), big.NewInt(9))
		if err != nil || got.MaxFeePerGasWei.Int64() != 7 || got.MaxTradeFeeWei.Int64() != 9 {
			t.Fatalf("chain %d: lowered cap %v %v", ch.ChainID, got, err)
		}
	}
	if _, err := resolveFeeCap(8453, big.NewInt(1), nil); err == nil {
		t.Fatal("an override on a chain with no pinned cap was accepted")
	}
}

type headOnly struct {
	ChainClient
	time uint64
}

func (h headOnly) HeaderByNumber(context.Context, *big.Int) (*types.Header, error) {
	return &types.Header{Number: big.NewInt(1), Time: h.time}, nil
}

type silentSender struct {
	TxSender
	sends int
}

func (s *silentSender) SendTransaction(context.Context, *types.Transaction) error {
	s.sends++
	return nil
}
func (s *silentSender) TransactionReceipt(context.Context, common.Hash) (*types.Receipt, error) {
	return nil, ethereum.NotFound
}

// A record with no receipt and no nonce reader latches and is rebroadcast until a block passes its deadline; then the
// vault would revert it, so it resolves as expired and the latch opens.
func TestReconcileExpiresPastDeadline(t *testing.T) {
	key, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	op := crypto.PubkeyToAddress(key.PublicKey)
	dir := t.TempDir()
	s := &silentSender{}
	a := &Agent{o: Options{Chain: Chain{ChainID: 296, FeeMode: FeeModeLegacy}, Vault: common.HexToAddress("0x01"),
		RPC: headOnly{time: 1000}, Actions: ActionOptions{StateDir: dir, Sender: s}}}
	tx, err := types.SignTx(types.NewTx(&types.LegacyTx{Nonce: 3, GasPrice: big.NewInt(1), Gas: 21000, To: &op, Value: new(big.Int)}),
		types.LatestSignerForChainID(big.NewInt(296)), key)
	if err != nil {
		t.Fatal(err)
	}
	if terr := a.recordSent(tx, op, "2", "1000"); terr != nil {
		t.Fatal(terr)
	}
	var tr Trade
	if code, terr := a.reconcileSent(context.Background(), dir, op, &tr); terr != nil || code != HoldPendingTx || s.sends != 1 {
		t.Fatalf("at the deadline: %q %v sends %d", code, terr, s.sends)
	}
	a.o.RPC = headOnly{time: 1001}
	if code, terr := a.reconcileSent(context.Background(), dir, op, &tr); terr != nil || code != "" || s.sends != 1 {
		t.Fatalf("past the deadline: %q %v sends %d", code, terr, s.sends)
	}
	if ents, _ := os.ReadDir(filepath.Join(dir, sentDir)); len(ents) != 0 {
		t.Fatalf("expired record kept: %d", len(ents))
	}
	// A record that does not match its signed bytes fails closed.
	if terr := a.recordSent(tx, op, "2", "5000"); terr != nil {
		t.Fatal(terr)
	}
	path := filepath.Join(dir, sentDir, sentName(296, op, 3, tx.Hash()))
	b, _ := os.ReadFile(path)
	if err := os.WriteFile(path, []byte(string(b[:len(b)-3])+"0}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, terr := a.reconcileSent(context.Background(), dir, op, &tr); terr == nil || terr.Code != CodeStateUnavailable {
		t.Fatalf("corrupt record: %v", terr)
	}
}
