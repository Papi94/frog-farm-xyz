package rangeorder

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// SenderChain is the RPC surface EthSender uses. *ethclient.Client satisfies it.
type SenderChain interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
	EstimateGas(ctx context.Context, msg ethereum.CallMsg) (uint64, error)
	PendingNonceAt(ctx context.Context, account common.Address) (uint64, error)
	SuggestGasTipCap(ctx context.Context) (*big.Int, error)
	HeaderByNumber(ctx context.Context, number *big.Int) (*types.Header, error)
	SendTransaction(ctx context.Context, tx *types.Transaction) error
	TransactionReceipt(ctx context.Context, txHash common.Hash) (*types.Receipt, error)
	NonceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (uint64, error)
}

// rpcCodeError is a JSON-RPC error object from the node, as opposed to a transport failure.
type rpcCodeError interface {
	ErrorCode() int
}

// classifyCallError turns a node's answer to eth_call or eth_estimateGas into a *RevertError when the contract
// reverted: decoded revert data, JSON-RPC code 3, or a JSON-RPC error whose message says the execution reverted.
// Anything else, such as a timeout, a refused connection, or an HTTP error, passes through unchanged.
func classifyCallError(err error) error {
	if err == nil {
		return nil
	}
	wrapped := vault.WrapRevert(err)
	var vr *vault.RevertError
	if errors.As(wrapped, &vr) {
		return &RevertError{Reason: vr.Reason, Err: wrapped}
	}
	var ce rpcCodeError
	if errors.As(err, &ce) && (ce.ErrorCode() == 3 || strings.Contains(err.Error(), "execution reverted")) {
		return &RevertError{Reason: "execution reverted", Err: err}
	}
	return err
}

// RawCaller makes a raw JSON-RPC call. *rpc.Client satisfies it. EthSender uses it to read the L1 data fee that
// OP-stack receipts carry and go-ethereum's Receipt type omits.
type RawCaller interface {
	CallContext(ctx context.Context, result any, method string, args ...any) error
}

// TxSigner signs transactions. exec.KeySigner satisfies it.
type TxSigner interface {
	Address() common.Address
	SignTx(tx *types.Transaction) (*types.Transaction, error)
}

// GasPriceOracle is the OP-stack L1 fee predeploy.
var GasPriceOracle = common.HexToAddress("0x420000000000000000000000000000000000000F")

const gasOracleABI = `[{"type":"function","name":"getL1FeeUpperBound","stateMutability":"view",
 "inputs":[{"name":"unsignedTxSize","type":"uint256"}],"outputs":[{"name":"","type":"uint256"}]}]`

var gasOracle = mustParseABI(gasOracleABI)

// EthSender implements TxSender with EIP-1559 transactions, a hard fee ceiling, and a gas limit cap.
type EthSender struct {
	Chain   SenderChain
	Raw     RawCaller      // optional: L1 fee from receipts
	Signer  TxSigner       // nil: simulation only
	Account common.Address // the sending address when Signer is nil (simulation only)
	ChainID *big.Int
	// MaxFeePerGas is required to send; the sender never signs above it.
	MaxFeePerGas *big.Int
	MaxGas       uint64
	// OPStack enables the L1 data fee estimate through the GasPriceOracle predeploy.
	OPStack        bool
	ReceiptTimeout time.Duration
	PollInterval   time.Duration
	// Allowed, when set, restricts the 4-byte selectors this sender will simulate or sign. The keeper sets it to
	// closeCrossed and unwind only.
	Allowed map[[4]byte]bool
}

var _ TxSender = (*EthSender)(nil)

// From returns the sending account.
func (s *EthSender) From() common.Address {
	if s.Signer != nil {
		return s.Signer.Address()
	}
	return s.Account
}

// ErrSelectorNotAllowed is returned for calldata outside the sender's allowlist.
var ErrSelectorNotAllowed = errors.New("call is not on this sender's allowlist")

func (s *EthSender) allowed(data []byte) error {
	if s.Allowed == nil {
		return nil
	}
	if len(data) < 4 || !s.Allowed[[4]byte(data[:4])] {
		return ErrSelectorNotAllowed
	}
	return nil
}

// Simulate runs eth_call from From.
func (s *EthSender) Simulate(ctx context.Context, to common.Address, data []byte) error {
	if err := s.allowed(data); err != nil {
		return err
	}
	_, err := s.Chain.CallContract(ctx, ethereum.CallMsg{From: s.From(), To: &to, Data: data}, nil)
	return classifyCallError(err)
}

// ConfirmedNonce reads the sender's nonce at the latest block.
func (s *EthSender) ConfirmedNonce(ctx context.Context) (uint64, error) {
	return s.Chain.NonceAt(ctx, s.From(), nil)
}

// FeeQuote returns the fee per gas this sender would pay now and, on OP-stack chains, the L1 fee upper bound for a
// typical vault call.
func (s *EthSender) FeeQuote(ctx context.Context) (FeeQuote, error) {
	tip, feeCap, err := s.fees(ctx, 0)
	if err != nil {
		return FeeQuote{}, err
	}
	head, err := s.Chain.HeaderByNumber(ctx, nil)
	if err != nil {
		return FeeQuote{}, err
	}
	per := new(big.Int).Set(tip)
	if head.BaseFee != nil {
		per.Add(per, head.BaseFee)
	}
	if per.Cmp(feeCap) > 0 {
		per.Set(feeCap)
	}
	q := FeeQuote{FeePerGasWei: per, L1FeeWei: new(big.Int)}
	if s.OPStack {
		data, _ := gasOracle.Pack("getL1FeeUpperBound", big.NewInt(300))
		out, err := s.Chain.CallContract(ctx, ethereum.CallMsg{To: &GasPriceOracle, Data: data}, nil)
		if err != nil {
			return FeeQuote{}, fmt.Errorf("L1 fee: %w", err)
		}
		v, err := gasOracle.Unpack("getL1FeeUpperBound", out)
		if err != nil {
			return FeeQuote{}, fmt.Errorf("L1 fee: %w", err)
		}
		q.L1FeeWei = v[0].(*big.Int)
	}
	return q, nil
}

// fees returns the priority fee, raised 25% per retry attempt, and the fee cap, both within MaxFeePerGas.
func (s *EthSender) fees(ctx context.Context, attempt int) (tip, feeCap *big.Int, err error) {
	if s.MaxFeePerGas == nil || s.MaxFeePerGas.Sign() <= 0 {
		return nil, nil, errors.New("no fee ceiling configured; refusing to sign without one")
	}
	tip, err = s.Chain.SuggestGasTipCap(ctx)
	if err != nil {
		return nil, nil, fmt.Errorf("gas tip: %w", err)
	}
	tip = new(big.Int).Mul(tip, big.NewInt(int64(100+25*min(attempt, 8))))
	tip.Quo(tip, big.NewInt(100))
	head, err := s.Chain.HeaderByNumber(ctx, nil)
	if err != nil {
		return nil, nil, fmt.Errorf("head: %w", err)
	}
	base := head.BaseFee
	if base == nil {
		base = new(big.Int)
	}
	feeCap = new(big.Int).Add(new(big.Int).Mul(base, big.NewInt(2)), tip)
	if feeCap.Cmp(s.MaxFeePerGas) > 0 {
		feeCap = new(big.Int).Set(s.MaxFeePerGas)
	}
	if tip.Cmp(feeCap) > 0 {
		tip = new(big.Int).Set(feeCap)
	}
	if feeCap.Cmp(base) < 0 {
		return nil, nil, errors.New("base fee above the fee ceiling")
	}
	return tip, feeCap, nil
}

// Send signs and submits a call and waits for its receipt. The returned Receipt has TxHash set whenever a
// transaction was signed, even if sending or waiting failed, so the caller can track it.
func (s *EthSender) Send(ctx context.Context, to common.Address, data []byte, attempt int) (Receipt, error) {
	if err := s.allowed(data); err != nil {
		return Receipt{}, err
	}
	if s.Signer == nil {
		return Receipt{}, errors.New("no signer: simulation only")
	}
	from := s.Signer.Address()
	msg := ethereum.CallMsg{From: from, To: &to, Data: data}
	gas, err := s.Chain.EstimateGas(ctx, msg)
	if err != nil {
		return Receipt{}, fmt.Errorf("estimate gas: %w", classifyCallError(err))
	}
	limit := gas + gas/5
	if s.MaxGas > 0 && limit > s.MaxGas {
		return Receipt{}, fmt.Errorf("gas limit %d above cap %d", limit, s.MaxGas)
	}
	tip, feeCap, err := s.fees(ctx, attempt)
	if err != nil {
		return Receipt{}, err
	}
	nonce, err := s.Chain.PendingNonceAt(ctx, from)
	if err != nil {
		return Receipt{}, fmt.Errorf("nonce: %w", err)
	}
	tx := types.NewTx(&types.DynamicFeeTx{ChainID: s.ChainID, Nonce: nonce, GasTipCap: tip, GasFeeCap: feeCap,
		Gas: limit, To: &to, Value: new(big.Int), Data: data})
	signed, err := s.Signer.SignTx(tx)
	if err != nil {
		return Receipt{}, errors.New("sign transaction failed")
	}
	r := Receipt{TxHash: signed.Hash(), Attempts: attempt + 1, Nonce: &nonce}
	if err := s.Chain.SendTransaction(ctx, signed); err != nil {
		return r, fmt.Errorf("send: %w", vault.WrapRevert(err))
	}
	return s.wait(ctx, signed.Hash(), r)
}

func (s *EthSender) wait(ctx context.Context, h common.Hash, r Receipt) (Receipt, error) {
	timeout, poll := s.ReceiptTimeout, s.PollInterval
	if timeout <= 0 {
		timeout = 2 * time.Minute
	}
	if poll <= 0 {
		poll = 2 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	t := time.NewTicker(poll)
	defer t.Stop()
	for {
		got, found, err := s.Receipt(ctx, h)
		if err == nil && found {
			got.Attempts, got.Nonce = r.Attempts, r.Nonce
			return got, nil
		}
		select {
		case <-ctx.Done():
			return r, errors.New("receipt wait timed out")
		case <-t.C:
		}
	}
}

// Receipt reads a mined receipt.
func (s *EthSender) Receipt(ctx context.Context, h common.Hash) (Receipt, bool, error) {
	rc, err := s.Chain.TransactionReceipt(ctx, h)
	if errors.Is(err, ethereum.NotFound) {
		return Receipt{}, false, nil
	}
	if err != nil {
		return Receipt{}, false, err
	}
	if rc == nil {
		return Receipt{}, false, nil
	}
	cost := new(big.Int)
	if rc.EffectiveGasPrice != nil {
		cost.Mul(new(big.Int).SetUint64(rc.GasUsed), rc.EffectiveGasPrice)
	}
	if s.Raw != nil {
		var raw struct {
			L1Fee *hexutil.Big `json:"l1Fee"`
		}
		var msg json.RawMessage
		if err := s.Raw.CallContext(ctx, &msg, "eth_getTransactionReceipt", h); err == nil && json.Unmarshal(msg, &raw) == nil && raw.L1Fee != nil {
			cost.Add(cost, raw.L1Fee.ToInt())
		}
	}
	out := Receipt{TxHash: h, Success: rc.Status == types.ReceiptStatusSuccessful, GasUsed: rc.GasUsed, CostWei: cost}
	if rc.BlockNumber != nil {
		out.Block = rc.BlockNumber.Uint64()
	}
	for _, l := range rc.Logs {
		out.Logs = append(out.Logs, Log{Address: l.Address, Topics: l.Topics, Data: l.Data, BlockNumber: l.BlockNumber,
			TxHash: l.TxHash, Index: l.Index})
	}
	return out, true, nil
}

// Selector returns a method's 4-byte selector from the vault ABI.
func Selector(method string) [4]byte { return [4]byte(VaultABI.Methods[method].ID) }

// KeeperSelectors are the only calls a keeper may make: the permissionless collect-if-crossed and unwind.
func KeeperSelectors() map[[4]byte]bool {
	return map[[4]byte]bool{Selector("closeCrossed"): true, Selector("unwind"): true}
}
