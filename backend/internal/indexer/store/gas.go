package store

// Gas per trade (PLAN B9, rule 4). The store keeps, per transaction that emitted an Executed event, the fee its
// sender actually paid, fetched once by follow.GasFetcher and appended as a "gas" record:
//
//   - on EVM chains, from the transaction receipt: gasUsed × effectiveGasPrice, plus the OP-stack l1Fee when the
//     receipt has one;
//   - on Hedera, from the mirror node: the HBAR the sender's account was debited for the EthereumTransaction (the
//     charged fee, not gasUsed × price, which under-reports because Hedera charges at least 80% of the gas limit).
//
// A fee that cannot be known exactly is stored as unavailable with a reason code, never as 0 or an estimate. A
// transaction without a record is pending. Records are facts about confirmed transactions, so a stored record is
// never replaced: the first one wins, and a restart replays it instead of asking the chain again.
//
// Amounts are in the native coin's smallest EVM unit, 18 decimals: wei, or weibar on Hedera (1 tinybar = 10^10
// weibar), the unit eth_getBalance uses there.

import (
	"errors"
	"math/big"
	"slices"

	"github.com/ethereum/go-ethereum/common"
)

// Gas statuses.
const (
	// GasExact: FeeWei is what the payer paid for the transaction.
	GasExact = "exact"
	// GasPending: no record yet; the fetcher has not answered.
	GasPending = "pending"
	// GasUnavailable: the fee cannot be known exactly (Reason says why). It is never retried.
	GasUnavailable = "unavailable"
)

// Gas sources.
const (
	GasSourceReceipt = "receipt"
	GasSourceMirror  = "mirror"
)

// Gas reason codes. The per-execution ones explain an unavailable record; the book ones explain a null total.
const (
	// ReasonGasPending: at least one fill's fee has not been fetched yet.
	ReasonGasPending = "gas-pending"
	// ReasonGasUnavailable: at least one fill's fee is unavailable.
	ReasonGasUnavailable = "gas-unavailable"
	// ReasonGasSharedTx: a fill's transaction also executed a trade outside this book, so its fee is not the book's
	// alone.
	ReasonGasSharedTx = "gas-shared-tx"
	// ReasonGasMismatch: the receipt or mirror record did not match the indexed execution (hash, block, status).
	ReasonGasMismatch = "gas-mismatch"
	// ReasonGasFeeUnsupported: the receipt has a fee component the indexer cannot compute exactly (a blob
	// transaction, an OP-stack operator fee, no effectiveGasPrice).
	ReasonGasFeeUnsupported = "gas-fee-unsupported"
	// ReasonGasPayerUnresolved: on Hedera, the sender's debit is not exactly the charged fee plus the value it sent
	// (the relay paid part, or the call moved HBAR to or from the sender), or the sender's account and its EVM
	// address do not agree.
	ReasonGasPayerUnresolved = "gas-payer-unresolved"
	// ReasonGasL1FeeMissing: an OP-stack receipt (Optimism, Base, and their testnets) has no l1Fee, so the L1 data
	// fee is unknown.
	ReasonGasL1FeeMissing = "gas-l1-fee-missing"
)

// GasDecimals are the decimals of every gas amount: wei, or weibar on Hedera.
const GasDecimals = 18

// Payer kinds.
const (
	// GasPaidByPlatform: the payer is a house operator (config houseOperators), so Frog Farm paid.
	GasPaidByPlatform = "platform"
	// GasPaidByAgent: any other payer, the bring-your-own agent's operator key.
	GasPaidByAgent = "agent"
)

var gasReasons = []string{ReasonGasMismatch, ReasonGasFeeUnsupported, ReasonGasPayerUnresolved, ReasonGasL1FeeMissing}

// TxGas is the stored gas fact of one transaction.
type TxGas struct {
	TxHash common.Hash `json:"txHash"`
	Block  uint64      `json:"block"`
	Status string      `json:"status"`
	Reason string      `json:"reason,omitempty"`
	Source string      `json:"source,omitempty"`
	// Payer is the account that signed and paid: the receipt's from, and on Hedera its EVM alias (the Executed
	// operator's form) when the receipt names it by its long-zero address.
	Payer common.Address `json:"payer"`
	// PayerAccount is the payer's Hedera account number (shard 0, realm 0), from the mirror node; 0 elsewhere.
	PayerAccount uint64 `json:"payerAccount,omitempty"`
	// FeeWei is the fee the payer paid, a decimal integer in 18-decimal units. Set only when Status is exact.
	FeeWei string `json:"feeWei,omitempty"`
	// The receipt's parts, kept for audit: gasUsed, effectiveGasPrice, and the OP-stack l1Fee when present.
	GasUsed           string `json:"gasUsed,omitempty"`
	EffectiveGasPrice string `json:"effectiveGasPrice,omitempty"`
	L1FeeWei          string `json:"l1FeeWei,omitempty"`
	// The mirror node's parts on Hedera, in tinybars: the transaction's charged_tx_fee and the sender's debit.
	ChargedTinybar string `json:"chargedTinybar,omitempty"`
	PaidTinybar    string `json:"paidTinybar,omitempty"`
}

// GasBatch is one "gas" record: the facts a fetcher sync produced.
type GasBatch struct {
	Items []TxGas `json:"items"`
}

// GasTask is a transaction whose fee is not stored yet, with the indexed block and block hash its receipt must match.
type GasTask struct {
	TxHash    common.Hash
	Block     uint64
	BlockHash common.Hash
	// Operators are the Executed operators in the transaction.
	Operators []common.Address
}

type execRef struct {
	v   *vaultState
	idx int
}

type gasTx struct {
	block     uint64
	blockHash common.Hash
	execs     []execRef
}

// gasState indexes every transaction with an Executed event and the stored facts.
type gasState struct {
	txs   map[common.Hash]*gasTx
	order []common.Hash
	facts map[common.Hash]*TxGas
}

func (g *gasState) init() {
	if g.txs == nil {
		g.txs = map[common.Hash]*gasTx{}
		g.facts = map[common.Hash]*TxGas{}
	}
}

// onExecution indexes the execution just appended to v.executions, from log l, and attaches a stored fact.
func (g *gasState) onExecution(v *vaultState, l RawLog) {
	g.init()
	idx := len(v.executions) - 1
	t := g.txs[l.TxHash]
	if t == nil {
		t = &gasTx{block: l.Block, blockHash: l.BlockHash}
		g.txs[l.TxHash] = t
		g.order = append(g.order, l.TxHash)
	}
	t.execs = append(t.execs, execRef{v: v, idx: idx})
	v.executions[idx].Gas = g.facts[l.TxHash]
}

func checkGas(f TxGas) error {
	bad := errors.New("store: malformed gas record")
	if f.TxHash == (common.Hash{}) {
		return bad
	}
	switch f.Status {
	case GasExact:
		n, ok := new(big.Int).SetString(f.FeeWei, 10)
		if !ok || n.Sign() < 0 || n.String() != f.FeeWei || f.Reason != "" ||
			(f.Source != GasSourceReceipt && f.Source != GasSourceMirror) {
			return bad
		}
	case GasUnavailable:
		if !slices.Contains(gasReasons, f.Reason) || f.FeeWei != "" {
			return bad
		}
	default:
		return bad
	}
	return nil
}

// applyGas stores the batch's facts for known transactions; a transaction already stored keeps its first fact.
func (st *state) applyGas(b GasBatch) error {
	g := &st.gas
	g.init()
	for _, f := range b.Items {
		if err := checkGas(f); err != nil {
			return err
		}
		t := g.txs[f.TxHash]
		if t == nil || t.block != f.Block {
			return errors.New("store: gas record for a transaction without an indexed execution")
		}
	}
	for _, f := range b.Items {
		if g.facts[f.TxHash] != nil {
			continue
		}
		fact := f
		g.facts[f.TxHash] = &fact
		for _, r := range g.txs[f.TxHash].execs {
			r.v.executions[r.idx].Gas = &fact
		}
	}
	return nil
}

func (st *state) applyGasRecord(b *GasBatch) error {
	if b == nil || len(b.Items) == 0 {
		return errors.New("empty gas record")
	}
	return st.applyGas(*b)
}

// CommitGas stores the facts of transactions not stored yet and returns how many it stored. Every item must name a
// transaction with an indexed execution at its block.
func (s *Store) CommitGas(b GasBatch) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	g := &s.st.gas
	g.init()
	var fresh []TxGas
	seen := map[common.Hash]bool{}
	for _, f := range b.Items {
		if err := checkGas(f); err != nil {
			return 0, err
		}
		if t := g.txs[f.TxHash]; t == nil || t.block != f.Block {
			return 0, errors.New("store: gas record for a transaction without an indexed execution")
		}
		if g.facts[f.TxHash] == nil && !seen[f.TxHash] {
			seen[f.TxHash] = true
			fresh = append(fresh, f)
		}
	}
	if len(fresh) == 0 {
		return 0, nil
	}
	rec := GasBatch{Items: fresh}
	if err := s.appendLocked(record{Type: recGas, Gas: &rec}); err != nil {
		return 0, err
	}
	return len(fresh), s.st.applyGas(rec)
}

// GasPending returns up to limit transactions without a stored fee, oldest first, leaving out those skip names.
// skip runs under the store's read lock and must not call the store.
func (s *Store) GasPending(limit int, skip func(common.Hash) bool) []GasTask {
	s.mu.RLock()
	defer s.mu.RUnlock()
	g := &s.st.gas
	var out []GasTask
	for _, h := range g.order {
		if len(out) >= limit {
			break
		}
		if g.facts[h] != nil || (skip != nil && skip(h)) {
			continue
		}
		t := g.txs[h]
		task := GasTask{TxHash: h, Block: t.block, BlockHash: t.blockHash}
		for _, r := range t.execs {
			if op := r.v.executions[r.idx].Operator; !slices.Contains(task.Operators, op) {
				task.Operators = append(task.Operators, op)
			}
		}
		out = append(out, task)
	}
	return out
}

// GasCounts returns how many indexed transactions with executions have a stored fact, and how many do not.
func (s *Store) GasCounts() (stored, pending int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	stored = len(s.st.gas.facts)
	return stored, len(s.st.gas.order) - stored
}

// TxGasOf returns a transaction's stored fact.
func (s *Store) TxGasOf(h common.Hash) (TxGas, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	f := s.st.gas.facts[h]
	if f == nil {
		return TxGas{}, false
	}
	return *f, true
}

// txExecutions is the number of executions, on any vault, in transaction h.
func (g *gasState) txExecutions(h common.Hash) int {
	if t := g.txs[h]; t != nil {
		return len(t.execs)
	}
	return 0
}

// ExecutionGas is an execution's gas as /v1/vaults/{vault}/executions serves it. Unknown is null with a reason,
// never 0.
type ExecutionGas struct {
	// Status is exact, pending, or unavailable.
	Status string `json:"status"`
	// Reason is null when exact; gas-pending when pending; the stored reason when unavailable.
	Reason *string `json:"reason"`
	// FeeRaw is the whole transaction's fee in 18-decimal native units, set only when exact.
	FeeRaw   *string `json:"feeRaw"`
	Decimals uint8   `json:"decimals"`
	// Payer is the account that paid, and PaidBy platform (a house operator) or agent; both null while pending or
	// when an unavailable record could not name the payer.
	Payer  *string `json:"payer"`
	PaidBy *string `json:"paidBy"`
	// Source is receipt or mirror for an exact fee, and null otherwise.
	Source *string `json:"source"`
	// TxExecutions is how many executions share the transaction, and so its fee.
	TxExecutions int `json:"txExecutions"`
}

// paidBy is platform when the payer is a house operator, in either Hedera form: the same EVM address (addresses
// compare as bytes, so hex case never matters), or the long-zero address of the payer's account.
func paidBy(f *TxGas, house []common.Address) string {
	for _, h := range house {
		if h == f.Payer {
			return GasPaidByPlatform
		}
		if n, ok := longZeroAccount(h); ok && f.PayerAccount != 0 && n == f.PayerAccount {
			return GasPaidByPlatform
		}
	}
	return GasPaidByAgent
}

// longZeroAccount returns the account number of a Hedera long-zero address: 12 zero bytes and a non-zero number.
func longZeroAccount(a common.Address) (uint64, bool) {
	for _, b := range a[:12] {
		if b != 0 {
			return 0, false
		}
	}
	var n uint64
	for _, b := range a[12:] {
		n = n<<8 | uint64(b)
	}
	return n, n != 0
}

// gasView renders an execution's fact.
func gasView(f *TxGas, house []common.Address, txExecs int) ExecutionGas {
	out := ExecutionGas{Status: GasPending, Decimals: GasDecimals, TxExecutions: txExecs}
	if f == nil {
		out.Reason = strOrNil(ReasonGasPending)
		return out
	}
	out.Status, out.Source = f.Status, strOrNil(f.Source)
	if f.Payer != (common.Address{}) {
		payer := lowerAddr(f.Payer)
		out.Payer, out.PaidBy = &payer, strOrNil(paidBy(f, house))
	}
	if f.Status == GasExact {
		fee := f.FeeWei
		out.FeeRaw = &fee
	} else {
		out.Reason = strOrNil(f.Reason)
	}
	return out
}

// GasTotal is summary.v1 book.gasPaidByPlatform: the fees house operators paid for the book's fills, in the native
// coin's 18-decimal units. AmountRaw is null, with Reason, unless every fill's fee is exact and its transaction
// executed only this book's trades.
type GasTotal struct {
	Symbol    string  `json:"symbol"`
	Decimals  uint8   `json:"decimals"`
	AmountRaw *string `json:"amountRaw"`
	Reason    *string `json:"reason"`
}

// bookGas sums the platform-paid fees of the transactions of fills (each counted once). counts are the executions
// per transaction across the store; a transaction with more executions than the book's fills in it is shared.
func bookGas(fills []Execution, counts map[common.Hash]int, house []common.Address, symbol string) *GasTotal {
	out := &GasTotal{Symbol: symbol, Decimals: GasDecimals}
	inBook := map[common.Hash]int{}
	var txs []common.Hash
	facts := map[common.Hash]*TxGas{}
	for _, e := range fills {
		if inBook[e.TxHash] == 0 {
			txs = append(txs, e.TxHash)
			facts[e.TxHash] = e.Gas
		}
		inBook[e.TxHash]++
	}
	total := new(big.Int)
	reason := ""
	for _, h := range txs {
		f := facts[h]
		switch {
		case f == nil:
			reason = ReasonGasPending
		case f.Status != GasExact:
			if reason != ReasonGasPending {
				reason = ReasonGasUnavailable
			}
		case counts[h] != inBook[h]:
			if reason == "" {
				reason = ReasonGasSharedTx
			}
		case paidBy(f, house) == GasPaidByPlatform:
			fee, _ := new(big.Int).SetString(f.FeeWei, 10)
			total.Add(total, fee)
		}
	}
	if reason != "" {
		out.Reason = &reason
		return out
	}
	amount := total.String()
	out.AmountRaw = &amount
	return out
}

// counts returns the executions per transaction, across the store, of the transactions of execs.
func (g *gasState) counts(execs []Execution) map[common.Hash]int {
	out := map[common.Hash]int{}
	for _, e := range execs {
		out[e.TxHash] = g.txExecutions(e.TxHash)
	}
	return out
}

// bookExecs are the executions behind planFills(ids, asset, stable, before), in the same order.
func (sn *summarySnap) bookExecs(ids map[string]bool, asset, stable common.Address, before uint64) []Execution {
	var out []Execution
	for _, e := range sn.execs {
		if !ids[e.GrantID] || (before > 0 && e.Block >= before) {
			continue
		}
		if (e.TokenIn == stable && e.TokenOut == asset) || (e.TokenIn == asset && e.TokenOut == stable) {
			out = append(out, e)
		}
	}
	return out
}
