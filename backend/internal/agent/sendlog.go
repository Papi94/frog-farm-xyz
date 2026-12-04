package agent

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
)

// HoldPendingTx: an execute this operator signed earlier is not resolved. It has no receipt, the operator's mined
// nonce has not passed it, and its deadline has not passed, so it may still land. execute_trade refuses to sign
// another until it resolves, and sends the same signed bytes again meanwhile.
const HoldPendingTx = "pending-tx-unresolved"

// sentDir holds one record per signed execute that is not resolved yet, written and synced before the send.
const sentDir = "sent"

// sentPending is the status of every record on disk: a record is removed once it resolves.
const sentPending = "pending"

// sentRecord is a signed execute, kept from before the send until a receipt, a passed nonce, or a passed deadline
// resolves it. RawTx is the exact signed transaction, so a rebroadcast cannot differ from what was simulated.
type sentRecord struct {
	SchemaVersion string `json:"schemaVersion"`
	Status        string `json:"status"`
	ChainID       uint64 `json:"chainId"`
	Vault         string `json:"vault"`
	Operator      string `json:"operator"`
	GrantID       string `json:"grantId"`
	TxHash        string `json:"txHash"`
	Nonce         string `json:"nonce"`
	// Deadline is the execute's deadline argument: after a block with a later timestamp, the vault reverts it.
	Deadline        string  `json:"deadline"`
	FeeMode         string  `json:"feeMode"`
	GasLimit        string  `json:"gasLimit"`
	MaxFeePerGasWei string  `json:"maxFeePerGasWei"`
	MaxTipWei       *string `json:"maxPriorityFeePerGasWei"`
	RawTx           string  `json:"rawTx"`
}

// nonceReader reads the operator's mined nonce. *ethclient.Client satisfies it; a sender without it cannot tell a
// replaced transaction from a pending one, so its records resolve only by receipt or deadline.
type nonceReader interface {
	NonceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (uint64, error)
}

func sentPrefix(chainID uint64, op common.Address) string {
	return fmt.Sprintf("%d-%s-", chainID, hexAddr(op))
}

func sentName(chainID uint64, op common.Address, nonce uint64, h common.Hash) string {
	return fmt.Sprintf("%s%020d-%s.json", sentPrefix(chainID, op), nonce, strings.ToLower(h.Hex()))
}

// recordSent durably writes the pending record of a signed execute. broadcast calls it before SendTransaction, so
// any outcome of the send, including a crash, leaves a record for reconcileSent.
func (a *Agent) recordSent(signed *types.Transaction, op common.Address, grantID, deadline string) *ToolError {
	dir, terr := a.stateSubdir(sentDir)
	if terr != nil {
		return terr
	}
	raw, err := signed.MarshalBinary()
	if err != nil {
		return fail(CodeStateUnavailable)
	}
	rec := sentRecord{
		SchemaVersion: stateSchemaVersion, Status: sentPending, ChainID: a.o.Chain.ChainID, Vault: hexAddr(a.o.Vault),
		Operator: hexAddr(op), GrantID: grantID, TxHash: signed.Hash().Hex(), Nonce: u64(signed.Nonce()),
		Deadline: deadline, FeeMode: a.o.Chain.FeeMode, GasLimit: u64(signed.Gas()),
		MaxFeePerGasWei: dec(signed.GasFeeCap()), RawTx: hexutil.Encode(raw),
	}
	if signed.Type() == types.DynamicFeeTxType {
		rec.MaxTipWei = decPtr(signed.GasTipCap())
	}
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	if err := writeStateJSON(filepath.Join(dir, sentName(a.o.Chain.ChainID, op, signed.Nonce(), signed.Hash())), rec); err != nil {
		return fail(CodeStateUnavailable)
	}
	return nil
}

// resolveSent removes a resolved record and syncs the directory. A removal lost in a crash only repeats the
// reconciliation, which can count a revert twice toward the breaker: the safe direction.
func (a *Agent) resolveSent(op common.Address, nonce uint64, h common.Hash) error {
	dir := filepath.Join(a.o.Actions.StateDir, sentDir)
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	if err := os.Remove(filepath.Join(dir, sentName(a.o.Chain.ChainID, op, nonce, h))); err != nil && !os.IsNotExist(err) {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// loadSent returns the operator's unresolved records on this chain, by nonce. A record that does not parse, or whose
// signed bytes do not match its hash, nonce, or operator, is an error: the caller fails closed.
func (a *Agent) loadSent(op common.Address) ([]sentRecord, []*types.Transaction, error) {
	dir := filepath.Join(a.o.Actions.StateDir, sentDir)
	a.act.mu.Lock()
	defer a.act.mu.Unlock()
	ents, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	prefix := sentPrefix(a.o.Chain.ChainID, op)
	var names []string
	for _, e := range ents {
		if n := e.Name(); e.Type().IsRegular() && strings.HasPrefix(n, prefix) && strings.HasSuffix(n, ".json") {
			names = append(names, n)
		}
	}
	sort.Strings(names)
	signer := types.LatestSignerForChainID(new(big.Int).SetUint64(a.o.Chain.ChainID))
	recs := make([]sentRecord, 0, len(names))
	txs := make([]*types.Transaction, 0, len(names))
	for _, n := range names {
		var r sentRecord
		if err := readStateJSON(filepath.Join(dir, n), &r); err != nil {
			return nil, nil, err
		}
		raw, err := hexutil.Decode(r.RawTx)
		if err != nil {
			return nil, nil, err
		}
		tx := new(types.Transaction)
		if err := tx.UnmarshalBinary(raw); err != nil {
			return nil, nil, err
		}
		from, err := types.Sender(signer, tx)
		if err != nil || r.SchemaVersion != stateSchemaVersion || r.Status != sentPending || r.ChainID != a.o.Chain.ChainID ||
			from != op || tx.Hash().Hex() != r.TxHash || u64(tx.Nonce()) != r.Nonce || n != sentName(r.ChainID, op, tx.Nonce(), tx.Hash()) {
			return nil, nil, fmt.Errorf("sent record %s does not match its signed transaction", n)
		}
		recs, txs = append(recs, r), append(txs, tx)
	}
	return recs, txs, nil
}

// reconcileSent resolves the operator's earlier signed executes before a new one is signed. execute_trade calls it
// under the operator lock, live only. For each record, in nonce order, it reads the mined nonce, then the receipt:
//
//   - a receipt resolves it as mined, and its status is recorded on the revert breaker;
//   - no receipt and a mined nonce past it: another transaction used the nonce (replaced or dropped);
//   - no receipt and a head past its deadline: the vault would revert it, so it can no longer trade (expired);
//   - otherwise it is unresolved: the same signed bytes are sent again and the trade holds with
//     pending-tx-unresolved.
//
// It returns the hold code, if any, and updates t.Breaker when it recorded an outcome. An RPC failure is
// rpc-unavailable and a bad record state-unavailable, so nothing is signed while the state is unknown.
func (a *Agent) reconcileSent(ctx context.Context, dir string, op common.Address, t *Trade) (string, *ToolError) {
	s := a.o.Actions.Sender
	if s == nil {
		return "", nil
	}
	recs, txs, err := a.loadSent(op)
	if err != nil {
		return "", fail(CodeStateUnavailable)
	}
	if len(recs) == 0 {
		return "", nil
	}
	var mined *uint64
	if nr, ok := s.(nonceReader); ok {
		n, err := nr.NonceAt(ctx, op, nil)
		if err != nil {
			return "", fail(CodeRPCUnavailable)
		}
		mined = &n
	}
	head, terr := a.head(ctx)
	if terr != nil {
		return "", terr
	}
	hold := ""
	for i := range recs {
		tx := txs[i]
		rc, err := s.TransactionReceipt(ctx, tx.Hash())
		switch {
		case err == nil && rc != nil:
			br, err := a.recordOutcome(dir, op, rc.Status != types.ReceiptStatusSuccessful)
			if err != nil {
				return "", fail(CodeStateUnavailable)
			}
			t.Breaker = TradeBreaker{ConsecutiveReverts: br.ConsecutiveReverts, Latched: br.Latched}
		case err != nil && !errors.Is(err, ethereum.NotFound):
			return "", fail(CodeRPCUnavailable)
		case mined != nil && *mined > tx.Nonce():
			// Replaced or dropped: another transaction used the nonce.
		case deadlinePassed(recs[i].Deadline, head.Time):
			// Expired: if it ever lands, the vault reverts it.
		default:
			// Still unresolved. Send the identical bytes again in case the node dropped them; any answer, including
			// "already known", leaves it pending.
			_ = s.SendTransaction(ctx, tx)
			hold = HoldPendingTx
			continue
		}
		if err := a.resolveSent(op, tx.Nonce(), tx.Hash()); err != nil {
			return "", fail(CodeStateUnavailable)
		}
	}
	return hold, nil
}

// deadlinePassed reports whether a block at headTime is past the execute deadline, after which the vault reverts.
func deadlinePassed(deadline string, headTime uint64) bool {
	d, err := strconv.ParseUint(deadline, 10, 64)
	return err == nil && headTime > d
}
