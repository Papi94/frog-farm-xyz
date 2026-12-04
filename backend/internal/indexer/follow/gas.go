package follow

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// Gas fetcher defaults.
const (
	DefaultGasPoll       = 30 * time.Second
	DefaultGasMaxPerSync = 20
	DefaultGasBackoffMin = time.Minute
	DefaultGasBackoffMax = time.Hour
	// DefaultGasMismatchTries is how many times a mismatching receipt or mirror record is asked again before the
	// fee is stored as unavailable: a load-balanced RPC can answer from a node that is behind.
	DefaultGasMismatchTries = 3
)

// RawCaller is a JSON-RPC client, such as *rpc.Client.
type RawCaller interface {
	CallContext(ctx context.Context, result any, method string, args ...any) error
}

// GasConfig configures the gas fetcher.
type GasConfig struct {
	ChainID uint64
	// Mirror reads the charged fee on Hedera. It is required on Hedera chains and unused elsewhere.
	Mirror *HederaFees
	// Poll is the time between syncs; MaxPerSync bounds the transactions fetched per sync.
	Poll       time.Duration
	MaxPerSync int
	// BackoffMin and BackoffMax bound the exponential backoff of a transaction whose fetch failed.
	BackoffMin, BackoffMax time.Duration
	// MismatchTries is how many mismatching answers make the fee unavailable.
	MismatchTries int
	RedactError   func(error) string
	Now           func() time.Time
}

// GasFetcher records, once per transaction with an Executed event, the fee its sender paid (store/gas.go). It asks
// only for transactions the store has no fact for, at most MaxPerSync per sync, so the cost is one receipt (and on
// Hedera two or three mirror reads) per transaction, ever. A failed fetch is retried with exponential backoff;
// backoff state is in memory, so a restart retries at once.
type GasFetcher struct {
	rpc    RawCaller
	st     *store.Store
	cfg    GasConfig
	logger *slog.Logger
	retry  map[common.Hash]*gasRetry
}

type gasRetry struct {
	tries      int
	mismatches int
	next       time.Time
}

// NewGasFetcher returns a fetcher. It fails on a Hedera chain without a mirror client.
func NewGasFetcher(c RawCaller, st *store.Store, cfg GasConfig, logger *slog.Logger) (*GasFetcher, error) {
	if settings.IsHedera(cfg.ChainID) && cfg.Mirror == nil {
		return nil, errors.New("follow: a Hedera chain needs a mirror node for gas")
	}
	if cfg.Poll == 0 {
		cfg.Poll = DefaultGasPoll
	}
	if cfg.MaxPerSync == 0 {
		cfg.MaxPerSync = DefaultGasMaxPerSync
	}
	if cfg.BackoffMin == 0 {
		cfg.BackoffMin = DefaultGasBackoffMin
	}
	if cfg.BackoffMax == 0 {
		cfg.BackoffMax = DefaultGasBackoffMax
	}
	if cfg.MismatchTries == 0 {
		cfg.MismatchTries = DefaultGasMismatchTries
	}
	if cfg.RedactError == nil {
		cfg.RedactError = func(error) string { return "rpc error" }
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &GasFetcher{rpc: c, st: st, cfg: cfg, logger: logger, retry: map[common.Hash]*gasRetry{}}, nil
}

// Run syncs every Poll until ctx ends.
func (g *GasFetcher) Run(ctx context.Context) error {
	for {
		if _, err := g.Sync(ctx); err != nil && ctx.Err() == nil {
			g.logger.Warn("gas fetch failed; retrying", "error", g.cfg.RedactError(err), "retryIn", g.cfg.Poll.String())
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(g.cfg.Poll):
		}
	}
}

// Sync fetches up to MaxPerSync pending transactions whose backoff has passed and stores what it learned in one
// record. It returns how many facts it stored. A failed fetch is not an error of the sync: it is backed off.
func (g *GasFetcher) Sync(ctx context.Context) (int, error) {
	now := g.cfg.Now()
	tasks := g.st.GasPending(g.cfg.MaxPerSync, func(h common.Hash) bool {
		r := g.retry[h]
		return r != nil && now.Before(r.next)
	})
	var batch store.GasBatch
	for _, t := range tasks {
		if ctx.Err() != nil {
			break
		}
		f, err := g.fetch(ctx, t)
		var mm *gasMismatch
		switch {
		case err == nil:
		case errors.As(err, &mm):
			r := g.backoff(t.TxHash, now)
			r.mismatches++
			if r.mismatches < g.cfg.MismatchTries {
				g.logger.Warn("gas fetch: answer does not match the execution; asking again later", "tx", t.TxHash.Hex(),
					"why", mm.why, "retryIn", r.next.Sub(now).String())
				continue
			}
			g.logger.Warn("gas fetch: answer does not match the execution; storing it as unavailable", "tx", t.TxHash.Hex(),
				"why", mm.why)
			f = store.TxGas{TxHash: t.TxHash, Block: t.Block, Status: store.GasUnavailable, Reason: mm.reason, Payer: mm.payer}
		default:
			r := g.backoff(t.TxHash, now)
			g.logger.Info("gas fetch: not available yet", "tx", t.TxHash.Hex(), "error", g.cfg.RedactError(err),
				"tries", r.tries, "retryIn", r.next.Sub(now).String())
			continue
		}
		batch.Items = append(batch.Items, f)
	}
	if len(batch.Items) == 0 {
		return 0, nil
	}
	n, err := g.st.CommitGas(batch)
	if err != nil {
		return 0, err
	}
	for _, f := range batch.Items {
		delete(g.retry, f.TxHash)
	}
	stored, pending := g.st.GasCounts()
	g.logger.Info("gas fees stored", "new", n, "stored", stored, "pending", pending)
	return n, nil
}

// backoff counts a failed try and schedules the next: BackoffMin doubled per try, at most BackoffMax.
func (g *GasFetcher) backoff(h common.Hash, now time.Time) *gasRetry {
	r := g.retry[h]
	if r == nil {
		r = &gasRetry{}
		g.retry[h] = r
	}
	r.tries++
	d := g.cfg.BackoffMin
	for i := 1; i < r.tries && d < g.cfg.BackoffMax; i++ {
		d *= 2
	}
	r.next = now.Add(min(d, g.cfg.BackoffMax))
	return r
}

// gasMismatch is an answer that does not match the indexed execution, or whose fee the indexer cannot compute
// exactly. reason is the code it is stored with once the tries run out.
type gasMismatch struct {
	reason string
	why    string
	payer  common.Address
}

func (e *gasMismatch) Error() string { return "gas: " + e.why }

func mismatch(reason, why string, payer common.Address) error {
	return &gasMismatch{reason: reason, why: why, payer: payer}
}

// receiptJSON is the part of eth_getTransactionReceipt the fee needs. L1Fee is the OP-stack data fee; the operator
// fee fields are OP-stack Isthmus.
type receiptJSON struct {
	TransactionHash     *common.Hash    `json:"transactionHash"`
	BlockHash           *common.Hash    `json:"blockHash"`
	BlockNumber         *hexutil.Uint64 `json:"blockNumber"`
	Status              *hexutil.Uint64 `json:"status"`
	From                *common.Address `json:"from"`
	Type                *hexutil.Uint64 `json:"type"`
	GasUsed             *hexutil.Big    `json:"gasUsed"`
	EffectiveGasPrice   *hexutil.Big    `json:"effectiveGasPrice"`
	L1Fee               *hexutil.Big    `json:"l1Fee"`
	OperatorFeeScalar   *hexutil.Big    `json:"operatorFeeScalar"`
	OperatorFeeConstant *hexutil.Big    `json:"operatorFeeConstant"`
}

// opStackChains are the OP-stack chains, whose fee includes an L1 data fee that only the receipt's l1Fee gives:
// Optimism, Base, and their Sepolia testnets. A receipt there without l1Fee has no exact fee.
var opStackChains = map[uint64]bool{10: true, 8453: true, 84532: true, 11155420: true}

// tinybarWei is weibar per tinybar.
var tinybarWei = big.NewInt(10_000_000_000)

// fetch returns the transaction's fact. A transient failure is a plain error; an answer that contradicts the
// execution or a fee the indexer cannot compute is a *gasMismatch.
func (g *GasFetcher) fetch(ctx context.Context, t store.GasTask) (store.TxGas, error) {
	var raw json.RawMessage
	if err := g.rpc.CallContext(ctx, &raw, "eth_getTransactionReceipt", t.TxHash); err != nil {
		return store.TxGas{}, err
	}
	if len(raw) == 0 || string(raw) == "null" {
		return store.TxGas{}, errors.New("receipt not found")
	}
	var r receiptJSON
	if err := json.Unmarshal(raw, &r); err != nil {
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "malformed receipt", common.Address{})
	}
	var payer common.Address
	if r.From != nil {
		payer = *r.From
	}
	switch {
	case r.TransactionHash == nil || *r.TransactionHash != t.TxHash:
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "receipt for another transaction", payer)
	case r.BlockNumber == nil || uint64(*r.BlockNumber) != t.Block:
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "receipt in another block", payer)
	case r.BlockHash == nil || *r.BlockHash != t.BlockHash:
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "receipt block hash differs", payer)
	case r.Status == nil || *r.Status != 1:
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "receipt status is not success", payer)
	case r.From == nil:
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "receipt has no sender", payer)
	case r.GasUsed == nil:
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "receipt has no gasUsed", payer)
	}
	f := store.TxGas{TxHash: t.TxHash, Block: t.Block, Status: store.GasExact, Payer: payer,
		GasUsed: r.GasUsed.ToInt().String()}
	if r.EffectiveGasPrice != nil {
		f.EffectiveGasPrice = r.EffectiveGasPrice.ToInt().String()
	}
	if settings.IsHedera(g.cfg.ChainID) {
		return g.hederaFee(ctx, t, f)
	}
	// EVM: gasUsed × effectiveGasPrice, plus the OP-stack L1 data fee. Anything else charged is not in these
	// fields, so such a receipt has no exact fee here.
	switch {
	case r.EffectiveGasPrice == nil:
		return store.TxGas{}, mismatch(store.ReasonGasFeeUnsupported, "receipt has no effectiveGasPrice", payer)
	case r.Type != nil && *r.Type == 3:
		return store.TxGas{}, mismatch(store.ReasonGasFeeUnsupported, "blob transaction", payer)
	case (r.OperatorFeeScalar != nil && r.OperatorFeeScalar.ToInt().Sign() != 0) ||
		(r.OperatorFeeConstant != nil && r.OperatorFeeConstant.ToInt().Sign() != 0):
		return store.TxGas{}, mismatch(store.ReasonGasFeeUnsupported, "OP-stack operator fee", payer)
	}
	if opStackChains[g.cfg.ChainID] && r.L1Fee == nil {
		return store.TxGas{}, mismatch(store.ReasonGasL1FeeMissing, "OP-stack receipt without l1Fee", payer)
	}
	fee := new(big.Int).Mul(r.GasUsed.ToInt(), r.EffectiveGasPrice.ToInt())
	if r.L1Fee != nil {
		fee.Add(fee, r.L1Fee.ToInt())
		f.L1FeeWei = r.L1Fee.ToInt().String()
	}
	if fee.Sign() < 0 {
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "negative fee", payer)
	}
	f.Source, f.FeeWei = store.GasSourceReceipt, fee.String()
	return f, nil
}

// hederaFee completes f from the mirror node. The contract result names the consensus timestamp, the value sent,
// and the sender's account; the EthereumTransaction at that timestamp has charged_tx_fee and the HBAR transfers.
//
// On Hedera the parent record's transfer list carries the net HBAR change of every account in the transaction: the
// fee and the value the sender sent, and anything the call moved. The fee is attributed to the sender only when its
// net debit is exactly charged_tx_fee + value, so it paid the whole fee and nothing else moved its balance. Any other
// debit (the relay covering part of the fee, a refund or payment to the sender inside the call) cannot be split
// exactly and is gas-payer-unresolved.
func (g *GasFetcher) hederaFee(ctx context.Context, t store.GasTask, f store.TxGas) (store.TxGas, error) {
	cr, err := g.cfg.Mirror.ContractResult(ctx, t.TxHash)
	if err != nil {
		return store.TxGas{}, mirrorErr(err, f.Payer)
	}
	switch {
	case cr.Hash != t.TxHash:
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "mirror result for another transaction", f.Payer)
	case cr.BlockNumber != t.Block:
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "mirror result in another block", f.Payer)
	case !cr.blockHashMatches(t.BlockHash):
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "mirror block hash differs", f.Payer)
	case cr.Result != "SUCCESS":
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "mirror result is not SUCCESS", f.Payer)
	}
	account, ok := settings.LongZeroAccount(cr.From)
	if !ok {
		if account, err = g.accountNum(ctx, cr.From, f.Payer); err != nil {
			return store.TxGas{}, err
		}
	}
	if f.Payer, err = g.hederaPayer(ctx, t, f.Payer, account); err != nil {
		return store.TxGas{}, err
	}
	f.PayerAccount = account
	tx, err := g.cfg.Mirror.Transaction(ctx, cr.Timestamp)
	if err != nil {
		return store.TxGas{}, mirrorErr(err, f.Payer)
	}
	if tx.Result != "SUCCESS" || tx.Name != "ETHEREUMTRANSACTION" {
		return store.TxGas{}, mismatch(store.ReasonGasMismatch, "mirror transaction is not a successful EthereumTransaction", f.Payer)
	}
	id := fmt.Sprintf("0.0.%d", account)
	debit := new(big.Int)
	for _, tr := range tx.Transfers {
		if tr.Account == id {
			debit.Sub(debit, tr.Amount)
		}
	}
	if want := new(big.Int).Add(tx.ChargedTxFee, cr.Amount); debit.Cmp(want) != 0 {
		return store.TxGas{}, mismatch(store.ReasonGasPayerUnresolved,
			"sender debit is not exactly the charged fee plus the value sent", f.Payer)
	}
	f.Source = store.GasSourceMirror
	f.ChargedTinybar, f.PaidTinybar = tx.ChargedTxFee.String(), tx.ChargedTxFee.String()
	f.FeeWei = new(big.Int).Mul(tx.ChargedTxFee, tinybarWei).String()
	return f, nil
}

// accountNum resolves an EVM address to its account number through the mirror node. An unexpected answer is
// gas-payer-unresolved; a transport failure stays transient.
func (g *GasFetcher) accountNum(ctx context.Context, a, payer common.Address) (uint64, error) {
	n, err := g.cfg.Mirror.AccountNum(ctx, a)
	if errors.Is(err, errMirrorAnswer) {
		return 0, mismatch(store.ReasonGasPayerUnresolved, "mirror account unresolved", payer)
	}
	return n, err
}

// hederaPayer returns the payer's EVM address in the form houseOperators uses, checked against the mirror node's
// sender account. Hedera names an account either by its EVM alias or by its long-zero address (0x00…{account}):
//
//   - a receipt sender in alias form must resolve to the mirror's sender account;
//   - a receipt sender in long-zero form must be that account, and is replaced by the Executed operator whose
//     account it is (the address the vault saw), else by the account's alias, else kept.
func (g *GasFetcher) hederaPayer(ctx context.Context, t store.GasTask, from common.Address, account uint64) (common.Address, error) {
	if n, ok := settings.LongZeroAccount(from); ok {
		if n != account {
			return common.Address{}, mismatch(store.ReasonGasPayerUnresolved, "receipt sender is not the mirror sender", from)
		}
		for _, op := range t.Operators {
			if op == from {
				return op, nil
			}
			if _, long := settings.LongZeroAccount(op); long {
				continue
			}
			m, err := g.accountNum(ctx, op, from)
			if err != nil {
				var mm *gasMismatch
				if errors.As(err, &mm) {
					continue // the operator has no account the mirror knows: not this sender
				}
				return common.Address{}, err
			}
			if m == account {
				return op, nil
			}
		}
		alias, found, err := g.cfg.Mirror.AccountAlias(ctx, account)
		if err != nil {
			return common.Address{}, mirrorErr(err, from)
		}
		if found {
			return alias, nil
		}
		return from, nil
	}
	n, err := g.accountNum(ctx, from, from)
	if err != nil {
		return common.Address{}, err
	}
	if n != account {
		return common.Address{}, mismatch(store.ReasonGasPayerUnresolved, "receipt sender is not the mirror sender", from)
	}
	return from, nil
}

// mirrorErr makes an unexpected mirror answer a mismatch, so that it is asked again only MismatchTries times. Other
// errors stay transient.
func mirrorErr(err error, payer common.Address) error {
	if errors.Is(err, errMirrorAnswer) {
		return mismatch(store.ReasonGasMismatch, err.Error(), payer)
	}
	return err
}
