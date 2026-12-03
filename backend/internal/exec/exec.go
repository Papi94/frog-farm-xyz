// Package exec simulates a validated swap decision with eth_call from the operator address and, only when validation
// and simulation pass and the run is not a dry run, signs and submits it with the scoped operator key.
package exec

import (
	"context"
	"crypto/ecdsa"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Chain is the RPC surface the executor uses. *ethclient.Client satisfies it.
type Chain interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
	EstimateGas(ctx context.Context, msg ethereum.CallMsg) (uint64, error)
	PendingNonceAt(ctx context.Context, account common.Address) (uint64, error)
	SuggestGasTipCap(ctx context.Context) (*big.Int, error)
	HeaderByNumber(ctx context.Context, number *big.Int) (*types.Header, error)
	SendTransaction(ctx context.Context, tx *types.Transaction) error
	TransactionReceipt(ctx context.Context, txHash common.Hash) (*types.Receipt, error)
}

// Signer signs operator transactions. Implementations keep key material private.
type Signer interface {
	Address() common.Address
	SignTx(tx *types.Transaction) (*types.Transaction, error)
}

// KeySigner signs with an in-memory operator key loaded from a file.
type KeySigner struct {
	key    *ecdsa.PrivateKey
	addr   common.Address
	signer types.Signer
}

// LoadKeySigner reads a hex private key from a 0600 file. The key is never logged or returned.
func LoadKeySigner(path string, chainID *big.Int) (*KeySigner, error) {
	raw, err := config.ReadSecretFile(path)
	if err != nil {
		return nil, fmt.Errorf("operator key file: %w", err)
	}
	defer clear(raw)
	hexKey := strings.TrimPrefix(string(raw), "0x")
	b, err := hex.DecodeString(hexKey)
	if err != nil || len(b) != 32 {
		return nil, errors.New("operator key file must contain a 32-byte hex private key")
	}
	defer clear(b)
	key, err := crypto.ToECDSA(b)
	if err != nil {
		return nil, errors.New("operator key file does not contain a valid secp256k1 key")
	}
	return &KeySigner{key: key, addr: crypto.PubkeyToAddress(key.PublicKey), signer: types.LatestSignerForChainID(chainID)}, nil
}

// Address returns the operator address.
func (s *KeySigner) Address() common.Address { return s.addr }

// SignTx signs a transaction for the configured chain.
func (s *KeySigner) SignTx(tx *types.Transaction) (*types.Transaction, error) {
	return types.SignTx(tx, s.signer, s.key)
}

// String keeps the key out of formatted output.
func (s *KeySigner) String() string { return "KeySigner(" + s.addr.Hex() + ")" }

// GoString keeps the key out of %#v output.
func (s *KeySigner) GoString() string { return s.String() }

// maxErrorLen bounds error text from RPC nodes, which can echo large untrusted bodies.
const maxErrorLen = 512

func bounded(s string) string {
	if len(s) <= maxErrorLen {
		return s
	}
	return s[:maxErrorLen] + "...(truncated)"
}

// Status values recorded in results.
const (
	StatusSimulationFailed = "simulation-failed"
	StatusDryRun           = "dry-run"
	StatusRejected         = "rejected"
	StatusSubmitFailed     = "submit-failed"
	StatusConfirmed        = "confirmed"
	StatusReverted         = "reverted"
	StatusPending          = "pending"
)

// Simulation is the eth_call outcome.
type Simulation struct {
	OK        bool     `json:"ok"`
	From      string   `json:"from"`
	AmountOut *big.Int `json:"amountOut,omitempty"`
	Error     string   `json:"error,omitempty"`
}

// Result is the execution outcome.
type Result struct {
	Status     string      `json:"status"`
	Simulation *Simulation `json:"simulation,omitempty"`
	Submitted  bool        `json:"submitted"`
	// Signed is true once a transaction was signed. A send error does not prove the node dropped it, so a signed
	// transaction counts toward the cooldown and daily limit even when Submitted is false.
	Signed     bool             `json:"signed,omitempty"`
	TxHash     string           `json:"txHash,omitempty"`
	Nonce      *uint64          `json:"nonce,omitempty"`
	GasUsed    uint64           `json:"gasUsed,omitempty"`
	Block      uint64           `json:"block,omitempty"`
	Executed   []vault.Executed `json:"executed,omitempty"`
	Error      string           `json:"error,omitempty"`
	SubmitTime time.Time        `json:"-"`

	// RateLimitedUntil is the window reset time when the vault refused the swap with RateLimited, for example because
	// another instance used the grant's last execution after the policy read.
	RateLimitedUntil int64 `json:"rateLimitedUntil,omitempty"`
}

// Options configures an Executor.
type Options struct {
	ChainID        *big.Int
	Vault          common.Address
	From           common.Address // simulation sender; must equal Signer.Address() when a signer is set
	Signer         Signer         // nil disables submission
	DryRun         bool
	MaxGas         uint64
	MaxFeePerGas   *big.Int // required fee cap; submit refuses to sign without it
	ReceiptTimeout time.Duration
	PollInterval   time.Duration
	Now            func() time.Time
}

// Executor simulates and submits swap decisions.
type Executor struct {
	chain Chain
	o     Options
}

// New validates options.
func New(chain Chain, o Options) (*Executor, error) {
	if chain == nil || o.ChainID == nil || o.ChainID.Sign() <= 0 || o.Vault == (common.Address{}) {
		return nil, errors.New("executor needs a chain, chain ID, and vault")
	}
	if o.From == (common.Address{}) {
		return nil, errors.New("executor needs an operator address")
	}
	if o.Signer != nil && o.Signer.Address() != o.From {
		return nil, errors.New("signer address does not match the operator address")
	}
	if !o.DryRun && o.Signer == nil {
		return nil, errors.New("submission needs an operator signer; use dry-run otherwise")
	}
	if o.MaxGas == 0 {
		o.MaxGas = 1_000_000
	}
	if o.ReceiptTimeout <= 0 {
		o.ReceiptTimeout = 2 * time.Minute
	}
	if o.PollInterval <= 0 {
		o.PollInterval = 2 * time.Second
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return &Executor{chain: chain, o: o}, nil
}

// Run validates, simulates, and (unless dry-run) submits a swap decision, then waits for the receipt.
// A failed validation or simulation never reaches signing.
func (e *Executor) Run(ctx context.Context, d decision.Decision) Result {
	now := e.o.Now()
	if err := e.precheck(d, now); err != nil {
		return Result{Status: StatusRejected, Error: err.Error()}
	}
	data, err := vault.PackExecute(d.GrantID, d.AmountIn, d.MinAmountOut, d.Route, big.NewInt(d.Deadline))
	if err != nil {
		return Result{Status: StatusRejected, Error: err.Error()}
	}
	msg := ethereum.CallMsg{From: e.o.From, To: &e.o.Vault, Data: data}

	sim, rateLimitedUntil := e.simulate(ctx, msg, d)
	res := Result{Simulation: &sim, RateLimitedUntil: rateLimitedUntil}
	if !sim.OK {
		res.Status = StatusSimulationFailed
		return res
	}
	if e.o.DryRun || e.o.Signer == nil {
		res.Status = StatusDryRun
		return res
	}
	// Time passes during simulation; never submit an expired decision.
	if err := e.precheck(d, e.o.Now()); err != nil {
		res.Status, res.Error = StatusRejected, err.Error()
		return res
	}
	return e.submit(ctx, msg, res)
}

func (e *Executor) precheck(d decision.Decision, now time.Time) error {
	if err := decision.Validate(d, now); err != nil {
		return fmt.Errorf("invalid decision: %w", err)
	}
	if d.Kind != decision.KindSwap {
		return errors.New("only swap decisions execute")
	}
	if d.ChainID != e.o.ChainID.Uint64() || d.Vault != e.o.Vault {
		return errors.New("decision is bound to a different chain or vault")
	}
	return nil
}

// simulate runs execute with eth_call. It also returns the window reset time when the vault reverted with RateLimited.
func (e *Executor) simulate(ctx context.Context, msg ethereum.CallMsg, d decision.Decision) (Simulation, int64) {
	sim := Simulation{From: e.o.From.Hex()}
	out, err := e.chain.CallContract(ctx, msg, nil)
	if err != nil {
		err = vault.WrapRevert(err)
		sim.Error = bounded(err.Error())
		if at, ok := vault.RateLimitedUntil(err); ok {
			// Lead with the readable cause so it survives truncation.
			sim.Error = bounded("grant rate limited until " + vault.FormatTime(at) + ": " + err.Error())
			return sim, at
		}
		return sim, 0
	}
	amountOut, err := vault.UnpackExecute(out)
	if err != nil {
		sim.Error = "decode simulation result: " + err.Error()
		return sim, 0
	}
	sim.AmountOut = amountOut
	if amountOut.Cmp(d.MinAmountOut) < 0 {
		sim.Error = "simulated output below minAmountOut"
		return sim, 0
	}
	sim.OK = true
	return sim, 0
}

func (e *Executor) submit(ctx context.Context, msg ethereum.CallMsg, res Result) Result {
	fail := func(err error) Result {
		err = vault.WrapRevert(err)
		res.Status, res.Error = StatusSubmitFailed, bounded(err.Error())
		if at, ok := vault.RateLimitedUntil(err); ok {
			res.RateLimitedUntil = at
		}
		return res
	}
	gas, err := e.chain.EstimateGas(ctx, msg)
	if err != nil {
		return fail(fmt.Errorf("estimate gas: %w", err))
	}
	gasLimit := gas + gas/5
	if gasLimit > e.o.MaxGas {
		return fail(fmt.Errorf("gas limit %d above cap %d", gasLimit, e.o.MaxGas))
	}
	if e.o.MaxFeePerGas == nil || e.o.MaxFeePerGas.Sign() <= 0 {
		return fail(errors.New("no fee cap configured; refusing to sign without maxFeePerGasWei"))
	}
	nonce, err := e.chain.PendingNonceAt(ctx, e.o.From)
	if err != nil {
		return fail(fmt.Errorf("nonce: %w", err))
	}
	tip, err := e.chain.SuggestGasTipCap(ctx)
	if err != nil {
		return fail(fmt.Errorf("gas tip: %w", err))
	}
	head, err := e.chain.HeaderByNumber(ctx, nil)
	if err != nil {
		return fail(fmt.Errorf("head: %w", err))
	}
	base := head.BaseFee
	if base == nil {
		base = new(big.Int)
	}
	feeCap := new(big.Int).Add(new(big.Int).Mul(base, big.NewInt(2)), tip)
	if e.o.MaxFeePerGas != nil && e.o.MaxFeePerGas.Sign() > 0 {
		if feeCap.Cmp(e.o.MaxFeePerGas) > 0 {
			feeCap = new(big.Int).Set(e.o.MaxFeePerGas)
		}
		if tip.Cmp(feeCap) > 0 {
			tip = new(big.Int).Set(feeCap)
		}
		if feeCap.Cmp(base) < 0 {
			return fail(errors.New("base fee above the configured fee cap"))
		}
	}
	tx := types.NewTx(&types.DynamicFeeTx{
		ChainID:   e.o.ChainID,
		Nonce:     nonce,
		GasTipCap: tip,
		GasFeeCap: feeCap,
		Gas:       gasLimit,
		To:        msg.To,
		Value:     new(big.Int),
		Data:      msg.Data,
	})
	signed, err := e.o.Signer.SignTx(tx)
	if err != nil {
		return fail(errors.New("sign transaction failed"))
	}
	res.Signed = true
	res.TxHash = signed.Hash().Hex()
	res.Nonce = &nonce
	if err := e.chain.SendTransaction(ctx, signed); err != nil {
		return fail(fmt.Errorf("send: %w", err))
	}
	res.Submitted = true
	res.SubmitTime = e.o.Now()
	return e.wait(ctx, signed.Hash(), res)
}

func (e *Executor) wait(ctx context.Context, h common.Hash, res Result) Result {
	ctx, cancel := context.WithTimeout(ctx, e.o.ReceiptTimeout)
	defer cancel()
	t := time.NewTicker(e.o.PollInterval)
	defer t.Stop()
	for {
		rc, err := e.chain.TransactionReceipt(ctx, h)
		if err == nil && rc != nil {
			res.GasUsed = rc.GasUsed
			if rc.BlockNumber != nil {
				res.Block = rc.BlockNumber.Uint64()
			}
			if rc.Status != types.ReceiptStatusSuccessful {
				res.Status = StatusReverted
				return res
			}
			ev, perr := vault.ParseExecuted(e.o.Vault, rc.Logs)
			res.Executed = ev
			res.Status = StatusConfirmed
			if perr != nil {
				res.Error = perr.Error()
			} else if len(ev) == 0 {
				res.Error = "receipt has no Executed event"
			}
			return res
		}
		if err != nil && !errors.Is(err, ethereum.NotFound) {
			res.Error = bounded("receipt: " + err.Error())
		}
		select {
		case <-ctx.Done():
			res.Status = StatusPending
			if res.Error == "" {
				res.Error = "receipt wait timed out"
			}
			return res
		case <-t.C:
		}
	}
}
