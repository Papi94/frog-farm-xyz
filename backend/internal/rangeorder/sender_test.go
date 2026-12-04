package rangeorder

import (
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/testutil"
)

type keySigner struct {
	k *ecdsa.PrivateKey
	s types.Signer
}

func (k keySigner) Address() common.Address { return crypto.PubkeyToAddress(k.k.PublicKey) }
func (k keySigner) SignTx(tx *types.Transaction) (*types.Transaction, error) {
	return types.SignTx(tx, k.s, k.k)
}

type rawReceipt struct{ l1Fee string }

func (r rawReceipt) CallContext(_ context.Context, result any, method string, _ ...any) error {
	if method != "eth_getTransactionReceipt" {
		return errors.New("unexpected method")
	}
	*(result.(*json.RawMessage)) = json.RawMessage(`{"l1Fee":"` + r.l1Fee + `"}`)
	return nil
}

func TestEthSender(t *testing.T) {
	chain := testutil.New(1_800_000_000)
	chain.Tip = big.NewInt(1_000_000)
	chain.ReceiptFor = func(tx *types.Transaction) *types.Receipt {
		return &types.Receipt{Status: types.ReceiptStatusSuccessful, GasUsed: 200_000, EffectiveGasPrice: big.NewInt(2_000_000),
			BlockNumber: big.NewInt(101), TxHash: tx.Hash()}
	}
	key := operatorKey(t)
	s := &EthSender{Chain: nonceChain{chain, 7}, Raw: rawReceipt{l1Fee: "0x3b9aca00"}, Signer: keySigner{key, types.LatestSignerForChainID(big.NewInt(8453))},
		ChainID: big.NewInt(8453), MaxGas: 1_000_000, PollInterval: time.Millisecond, ReceiptTimeout: time.Second,
		Allowed: KeeperSelectors()}
	ctx := context.Background()
	data, _ := VaultABI.Pack("closeCrossed", big.NewInt(1))

	if _, err := s.Send(ctx, common.Address{1}, data, 0); err == nil {
		t.Fatal("signed without a fee ceiling")
	}
	s.MaxFeePerGas = big.NewInt(1_500_000)
	r, err := s.Send(ctx, common.Address{1}, data, 0)
	if err != nil || !r.Success || r.Block != 101 {
		t.Fatalf("%+v %v", r, err)
	}
	// Cost = gasUsed × effective price + the L1 fee from the raw receipt (1 gwei).
	if want := big.NewInt(200_000*2_000_000 + 1_000_000_000); r.CostWei.Cmp(want) != 0 {
		t.Fatalf("cost %s want %s", r.CostWei, want)
	}
	tx := chain.Sent[0]
	if tx.GasFeeCap().Cmp(s.MaxFeePerGas) > 0 || tx.Gas() != 360_000 || tx.Type() != types.DynamicFeeTxType {
		t.Fatalf("tx fee cap %s gas %d type %d", tx.GasFeeCap(), tx.Gas(), tx.Type())
	}
	// Retries raise the priority fee, never above the ceiling.
	if _, err := s.Send(ctx, common.Address{1}, data, 2); err != nil {
		t.Fatal(err)
	}
	if tip := chain.Sent[1].GasTipCap(); tip.Cmp(big.NewInt(1_500_000)) != 0 {
		t.Fatalf("bumped tip %s", tip)
	}
	// The allowlist covers simulation and sending.
	open, _ := VaultABI.Pack("closePosition", big.NewInt(1), big.NewInt(1))
	if _, err := s.Send(ctx, common.Address{1}, open, 0); !errors.Is(err, ErrSelectorNotAllowed) {
		t.Fatal(err)
	}
	if err := s.Simulate(ctx, common.Address{1}, open); !errors.Is(err, ErrSelectorNotAllowed) {
		t.Fatal(err)
	}
	if len(chain.Sent) != 2 {
		t.Fatalf("sent %d", len(chain.Sent))
	}
	if _, found, err := s.Receipt(ctx, common.Hash{9}); found || err != nil {
		t.Fatalf("missing receipt: %v %v", found, err)
	}
	if r.Nonce == nil || *r.Nonce != chain.Nonce {
		t.Fatalf("receipt nonce %v", r.Nonce)
	}
	if n, err := s.ConfirmedNonce(ctx); err != nil || n != 7 {
		t.Fatalf("confirmed nonce %d %v", n, err)
	}
}

type nonceChain struct {
	*testutil.Chain
	confirmed uint64
}

func (c nonceChain) NonceAt(context.Context, common.Address, *big.Int) (uint64, error) {
	return c.confirmed, nil
}

type codeErr struct {
	code int
	msg  string
}

func (e codeErr) Error() string  { return e.msg }
func (e codeErr) ErrorCode() int { return e.code }

// TestClassifyCallError separates contract reverts from transport failures: only node answers that say the call
// reverted become a *RevertError.
func TestClassifyCallError(t *testing.T) {
	reverts := []error{
		codeErr{3, "execution reverted: NotCrossed"},
		codeErr{-32000, "execution reverted"},
		&testutil.RevertError{Data: []byte{0xde, 0xad, 0xbe, 0xef}}, // code 3 with revert data
	}
	for _, err := range reverts {
		if !IsRevert(classifyCallError(err)) {
			t.Errorf("%v not classified as a revert", err)
		}
	}
	transport := []error{
		errors.New("Post \"https://rpc\": dial tcp: connection refused"),
		context.DeadlineExceeded,
		codeErr{-32005, "limit exceeded"},
		errors.New("execution reverted"), // text alone, without a JSON-RPC error object, is not trusted
	}
	for _, err := range transport {
		if IsRevert(classifyCallError(err)) {
			t.Errorf("%v classified as a revert", err)
		}
	}
	if classifyCallError(nil) != nil {
		t.Error("nil")
	}
}
