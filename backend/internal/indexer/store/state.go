package store

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/big"
	"strconv"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// RawLog is a chain log as the follower fetched it, stored verbatim with its block time. Replaying the store decodes
// the same logs again, so live indexing and a restart share one code path.
type RawLog struct {
	Address   common.Address `json:"address"`
	Topics    []common.Hash  `json:"topics"`
	Data      hexutil.Bytes  `json:"data"`
	Block     uint64         `json:"block"`
	BlockHash common.Hash    `json:"blockHash"`
	BlockTime uint64         `json:"blockTime"`
	TxHash    common.Hash    `json:"txHash"`
	TxIndex   uint           `json:"txIndex"`
	Index     uint           `json:"logIndex"`
}

// Cursor is the last block the follower has fully processed, with its hash for reorg detection.
type Cursor struct {
	Block uint64      `json:"block"`
	Hash  common.Hash `json:"hash"`
}

// ChainBatch is the result of processing blocks From to To inclusive. Logs are in chain order.
type ChainBatch struct {
	From   uint64      `json:"from"`
	To     uint64      `json:"to"`
	ToHash common.Hash `json:"toHash"`
	Logs   []RawLog    `json:"logs,omitempty"`
	// Txs are the settings transactions among the logs' transactions, in chain order.
	Txs []TxFact `json:"txs,omitempty"`
	// CoversTokens are the tokens whose Transfer logs into and out of every known vault the batch includes, and
	// CoversWithdrawn says it includes the vaults' Withdrawn events. They extend the money coverage (money.go).
	CoversTokens    []common.Address `json:"coversTokens,omitempty"`
	CoversWithdrawn bool             `json:"coversWithdrawn,omitempty"`
}

// Vault is an indexed vault created by the configured factory.
type Vault struct {
	Address      common.Address `json:"address"`
	Owner        common.Address `json:"owner"`
	Creator      common.Address `json:"creator"`
	CreatedBlock uint64         `json:"createdBlock"`
	CreatedAt    uint64         `json:"createdAt"`
	CreatedTx    common.Hash    `json:"createdTx"`
}

// Token is a vault's latest TokenSet for one token.
type Token struct {
	Token               common.Address `json:"token"`
	Allowed             bool           `json:"allowed"`
	OracleCheckDisabled bool           `json:"oracleCheckDisabled"`
	Feed                common.Address `json:"feed"`
	MaxSpreadBps        uint16         `json:"maxSpreadBps"`
	MaxStaleness        uint32         `json:"maxStaleness"`
	UpdatedBlock        uint64         `json:"updatedBlock"`
	UpdatedAt           uint64         `json:"updatedAt"`
}

// Grant is an indexed grant. Spent is the sum of its Executed amountIn, which is what the vault charges.
type Grant struct {
	GrantID                string         `json:"grantId"`
	Operator               common.Address `json:"operator"`
	Adapter                common.Address `json:"adapter"`
	TokenIn                common.Address `json:"tokenIn"`
	TokenOut               common.Address `json:"tokenOut"`
	MaxAmountPerTrade      string         `json:"maxAmountPerTrade"`
	TotalBudget            string         `json:"totalBudget"`
	Spent                  string         `json:"spent"`
	Expiry                 uint64         `json:"expiry"`
	RouteHashes            []common.Hash  `json:"routeHashes"`
	MaxExecutionsPerWindow uint32         `json:"maxExecutionsPerWindow"`
	WindowSeconds          uint32         `json:"windowSeconds"`
	Executions             uint64         `json:"executions"`
	CreatedBlock           uint64         `json:"createdBlock"`
	CreatedAt              uint64         `json:"createdAt"`
	CreatedTx              common.Hash    `json:"createdTx"`
	Revoked                bool           `json:"revoked"` // Effective finality: explicitly revoked or invalidated.
	Invalidated            bool           `json:"invalidated,omitempty"`
	RevokedBlock           uint64         `json:"revokedBlock,omitempty"`
	RevokedAt              uint64         `json:"revokedAt,omitempty"`
	RevokedTx              *common.Hash   `json:"revokedTx,omitempty"`
}

// Execution is an Executed event.
type Execution struct {
	GrantID      string         `json:"grantId"`
	Operator     common.Address `json:"operator"`
	TokenIn      common.Address `json:"tokenIn"`
	TokenOut     common.Address `json:"tokenOut"`
	AmountIn     string         `json:"amountIn"`
	AmountOut    string         `json:"amountOut"`
	MinAmountOut string         `json:"minAmountOut"`
	RouteHash    common.Hash    `json:"routeHash"`
	Block        uint64         `json:"block"`
	BlockTime    uint64         `json:"blockTime"`
	TxHash       common.Hash    `json:"txHash"`
	LogIndex     uint           `json:"logIndex"`
	// Gas is the transaction's stored gas fact (gas.go), or nil while pending. Served through ExecutionView.
	Gas *TxGas `json:"-"`
}

// OwnerCall is an OwnerCallExecuted event.
type OwnerCall struct {
	Target    common.Address `json:"target"`
	Value     string         `json:"value"`
	Selector  string         `json:"selector"`
	Block     uint64         `json:"block"`
	BlockTime uint64         `json:"blockTime"`
	TxHash    common.Hash    `json:"txHash"`
	LogIndex  uint           `json:"logIndex"`
}

// SignedAuthorization is a ReporterAuthorization message with the operator's signature, both exactly as received.
// It has the shape of authorization-request.v1 without the envelope members.
type SignedAuthorization struct {
	Authorization report.AuthorizationMessage `json:"authorization"`
	Signature     string                      `json:"signature"`
}

// AuthorizationRecord is an accepted authorization or revocation.
type AuthorizationRecord struct {
	ChainID       uint64                      `json:"chainId"`
	Authorization report.AuthorizationMessage `json:"authorization"`
	Signature     string                      `json:"signature"`
	ReceivedAt    int64                       `json:"receivedAt"`
}

// ReportRecord is an accepted report in the report-record.v1 shape: the signed message and signature, the exact
// payload bytes as base64, and the authorization that covered it. It never holds the sender's network address.
type ReportRecord struct {
	SchemaVersion string               `json:"schemaVersion"`
	ChainID       uint64               `json:"chainId"`
	Report        report.ReportMessage `json:"report"`
	Signature     string               `json:"signature"`
	PayloadBase64 string               `json:"payloadBase64"`
	Authorization SignedAuthorization  `json:"authorization"`
	ReceivedAt    int64                `json:"receivedAt"`
}

// StreamKey identifies a report stream: the chain is fixed per store, so vault, grant, and operator.
type StreamKey struct {
	Vault    common.Address
	GrantID  string
	Operator common.Address
}

// Authorization is a stored authorization with its parsed message.
type Authorization struct {
	Record AuthorizationRecord
	Parsed report.Authorization
	// bytes is the size of the record's log line, counted against the agent byte quotas (usage.go).
	bytes int64
}

// Report is a stored report with its parsed message. TxHash is set for execution-context reports. Epoch is the nonce
// of the authorization the report was accepted under (Record.Authorization).
type Report struct {
	Record ReportRecord
	Parsed report.Report
	TxHash common.Hash
	Epoch  uint64
	// bytes is the size of the record's log line, counted against the agent byte quotas (usage.go).
	bytes int64
}

// Key returns the report's epoch and sequence.
func (r *Report) Key() SeqKey { return SeqKey{Epoch: r.Epoch, Sequence: r.Parsed.Sequence} }

type grantState struct {
	Grant
	spent *big.Int
}

type vaultState struct {
	Vault
	tokens     map[common.Address]*Token
	tokenOrder []common.Address
	grants     map[string]*grantState
	grantOrder []string
	executions []Execution
	ownerCalls []OwnerCall
	settings   vaultSettings
	money      vaultMoney
	// adapters are the vault's adapter flags from AdapterSet (adapters.go).
	adapters vaultAdapters
}

type stream struct {
	current *Authorization
	history []*Authorization
	reports []*Report
	// bySeq indexes reports by authorization epoch and sequence. Sequences increase within an epoch only (Codex I7):
	// a new operator-signed authorization starts a new epoch, so a reporter that pinned the sequence near 2^64-1
	// cannot end the stream for its replacement.
	bySeq map[SeqKey]*Report
	// bySig indexes reports by signature, for the exact-duplicate check (Codex I5).
	bySig map[string]*Report
	// contexts maps a transaction hash to the epoch and sequence of the execution-context reports that name it.
	contexts map[common.Hash][]SeqKey
}

// SeqKey is a report's place in its stream: the nonce of the authorization it was accepted under (its epoch) and its
// sequence.
type SeqKey struct {
	Epoch    uint64
	Sequence uint64
}

type grantRef struct {
	vault   common.Address
	grantID string
}

type state struct {
	// guarded are the oracle-optional guarded adapters given to OpenWithGuards, for the settings permit.
	guarded    []common.Address
	chainID    uint64
	factory    common.Address
	cursor     *Cursor
	vaults     map[common.Address]*vaultState
	vaultOrder []common.Address
	streams    map[StreamKey]*stream
	// grantStreams lists the stream keys of each grant in creation order.
	grantStreams map[grantRef][]StreamKey
	// plan is the plan, heartbeat, and activity index (plan.go, activity.go).
	plan  planIndex
	money moneyState
	// proposals is the BYO proposal index (proposals.go).
	proposals proposalIndex
	// gas indexes the transactions with executions and their stored fees (gas.go).
	gas gasState
	// usage counts accepted agent bytes per vault and operator over the last day (usage.go).
	usage usageIndex
	// adapterReads holds the latest read of each watched adapter's code, in memory only (adapters.go).
	adapterReads map[common.Address]adapterRead
	// adapterGen counts each adapter's enable and disable transitions over all vaults (AdapterGeneration).
	adapterGen map[common.Address]uint64
}

func newState(chainID uint64, factory common.Address) *state {
	return &state{
		chainID:      chainID,
		factory:      factory,
		vaults:       map[common.Address]*vaultState{},
		streams:      map[StreamKey]*stream{},
		grantStreams: map[grantRef][]StreamKey{},
		usage:        newUsageIndex(),
	}
}

func (st *state) applyChain(b ChainBatch, logger *slog.Logger) {
	// Register vaults first: a vault's constructor logs precede the factory's VaultCreated in the same transaction.
	for _, l := range b.Logs {
		if l.Address == st.factory && len(l.Topics) > 0 && l.Topics[0] == VaultCreatedTopic {
			if err := st.addVault(l); err != nil {
				logger.Warn("skipping malformed VaultCreated log", "block", l.Block, "logIndex", l.Index)
			}
		}
	}
	facts := map[common.Hash]TxFact{}
	for _, f := range b.Txs {
		facts[f.Hash] = f
	}
	// A settings transaction is evaluated after its last log, so the grants it created count. A transaction's logs
	// are contiguous in chain order.
	var txLogs []RawLog
	flush := func() {
		if len(txLogs) == 0 {
			return
		}
		last := txLogs[len(txLogs)-1]
		if f, ok := facts[last.TxHash]; ok {
			var own []RawLog
			for _, l := range txLogs {
				if l.Address == f.Vault {
					own = append(own, l)
				}
			}
			st.applySettings(f, last.BlockTime, own)
			delete(facts, last.TxHash)
		}
		txLogs = txLogs[:0]
	}
	for _, l := range b.Logs {
		if len(txLogs) > 0 && (txLogs[0].TxHash != l.TxHash || txLogs[0].Block != l.Block) {
			flush()
		}
		txLogs = append(txLogs, l)
		st.applyMoneyLog(l)
		if l.Address == st.factory {
			continue
		}
		v := st.vaults[l.Address]
		if v == nil || l.Block < v.CreatedBlock || len(l.Topics) == 0 {
			continue
		}
		name, ok := vaultEventByID[l.Topics[0]]
		if !ok {
			continue
		}
		if err := st.applyVaultLog(v, name, l); err != nil {
			logger.Warn("skipping malformed vault log", "event", name, "block", l.Block, "logIndex", l.Index)
		} else {
			st.plan.onVaultLog(v.Address, name, l)
		}
	}
	flush()
	st.cover(b.From, b.To, b.CoversTokens, b.CoversWithdrawn)
	// Match proposals once the whole batch is applied, so a grant's GrantRateLimitSet, which follows its
	// GrantCreated in the same transaction, is in place.
	matched := map[common.Address]bool{}
	for _, l := range b.Logs {
		if !matched[l.Address] && len(st.proposals.byVault[l.Address]) > 0 {
			matched[l.Address] = true
			st.matchProposals(l.Address)
		}
	}
	st.cursor = &Cursor{Block: b.To, Hash: b.ToHash}
}

func (st *state) addVault(l RawLog) error {
	if len(l.Topics) != 3 {
		return errLayout
	}
	owner, err := topicAddress(l.Topics[1])
	if err != nil {
		return err
	}
	addr, err := topicAddress(l.Topics[2])
	if err != nil {
		return err
	}
	if _, ok := st.vaults[addr]; ok || addr == (common.Address{}) {
		return nil
	}
	st.vaults[addr] = &vaultState{
		Vault: Vault{
			Address: addr, Owner: owner, Creator: owner,
			CreatedBlock: l.Block, CreatedAt: l.BlockTime, CreatedTx: l.TxHash,
		},
		tokens: map[common.Address]*Token{},
		grants: map[string]*grantState{},
	}
	st.vaultOrder = append(st.vaultOrder, addr)
	return nil
}

func (st *state) applyVaultLog(v *vaultState, name string, l RawLog) error {
	switch name {
	case evAdapterSet:
		// Marks settings-only updates, and keeps the vault's adapter flags for the codehash watch (adapters.go). A log
		// whose adapter or flag does not decode still marks the update, as before the watch; it is not tracked.
		if len(l.Topics) != 2 {
			return errLayout
		}
		adapter, aerr := topicAddress(l.Topics[1])
		vals, verr := unpack(name, l, 2)
		if aerr == nil && verr == nil && len(vals) == 1 {
			if enabled, err := asBool(vals[0]); err == nil {
				if v.onAdapterSet(adapter, enabled, l) {
					if st.adapterGen == nil {
						st.adapterGen = map[common.Address]uint64{}
					}
					st.adapterGen[adapter]++
				}
			}
		}
	case evOwnershipTransferred:
		if len(l.Topics) != 3 {
			return errLayout
		}
		owner, err := topicAddress(l.Topics[2])
		if err != nil {
			return err
		}
		v.Owner = owner
	case evTokenSet:
		vals, err := unpack(name, l, 2)
		if err != nil || len(vals) != 5 {
			return errLayout
		}
		token, err := topicAddress(l.Topics[1])
		if err != nil {
			return err
		}
		allowed, err1 := asBool(vals[0])
		disabled, err2 := asBool(vals[1])
		feed, err3 := asAddress(vals[2])
		spread, ok4 := vals[3].(uint16)
		stale, ok5 := vals[4].(uint32)
		if err1 != nil || err2 != nil || err3 != nil || !ok4 || !ok5 {
			return errLayout
		}
		t := v.tokens[token]
		if t == nil {
			t = &Token{Token: token}
			v.tokens[token] = t
			v.tokenOrder = append(v.tokenOrder, token)
		}
		t.Allowed, t.OracleCheckDisabled, t.Feed, t.MaxSpreadBps, t.MaxStaleness = allowed, disabled, feed, spread, stale
		t.UpdatedBlock, t.UpdatedAt = l.Block, l.BlockTime
	case evTokenProtectionWeakened:
		vals, err := unpack(name, l, 2)
		if err != nil || len(vals) != 1 {
			return errLayout
		}
		token, err := topicAddress(l.Topics[1])
		if err != nil {
			return err
		}
		cutoff, err := asBig(vals[0])
		// The current implementation emits [1, MaxUint32], but the ABI uses uint256.
		// Its meaning is always exclusive: no grant is below zero, and larger cutoffs need no coercion.
		if err != nil {
			return errLayout
		}
		for _, id := range v.grantOrder {
			g := v.grants[id]
			if g.Revoked || (g.TokenIn != token && g.TokenOut != token) {
				continue
			}
			grantID, _ := new(big.Int).SetString(id, 10)
			if grantID.Cmp(cutoff) < 0 {
				tx := l.TxHash
				g.Revoked, g.Invalidated, g.RevokedBlock, g.RevokedAt, g.RevokedTx = true, true, l.Block, l.BlockTime, &tx
			}
		}
	case evGrantCreated:
		vals, err := unpack(name, l, 4)
		if err != nil || len(vals) != 6 {
			return errLayout
		}
		id := new(big.Int).SetBytes(l.Topics[1][:]).String()
		operator, err1 := topicAddress(l.Topics[2])
		adapter, err2 := topicAddress(l.Topics[3])
		tokenIn, err3 := asAddress(vals[0])
		tokenOut, err4 := asAddress(vals[1])
		maxPer, err5 := asBig(vals[2])
		budget, err6 := asBig(vals[3])
		expiry, ok7 := vals[4].(uint64)
		routes, ok8 := vals[5].([][32]byte)
		if err1 != nil || err2 != nil || err3 != nil || err4 != nil || err5 != nil || err6 != nil || !ok7 || !ok8 {
			return errLayout
		}
		if _, exists := v.grants[id]; exists {
			return nil
		}
		g := &grantState{spent: new(big.Int)}
		g.GrantID, g.Operator, g.Adapter, g.TokenIn, g.TokenOut = id, operator, adapter, tokenIn, tokenOut
		g.MaxAmountPerTrade, g.TotalBudget, g.Expiry = maxPer.String(), budget.String(), expiry
		g.RouteHashes = make([]common.Hash, len(routes))
		for i, r := range routes {
			g.RouteHashes[i] = common.Hash(r)
		}
		g.CreatedBlock, g.CreatedAt, g.CreatedTx = l.Block, l.BlockTime, l.TxHash
		v.grants[id] = g
		v.grantOrder = append(v.grantOrder, id)
	case evGrantRateLimitSet:
		vals, err := unpack(name, l, 2)
		if err != nil || len(vals) != 2 {
			return errLayout
		}
		maxExec, ok1 := vals[0].(uint32)
		window, ok2 := vals[1].(uint32)
		if !ok1 || !ok2 {
			return errLayout
		}
		if g := v.grants[new(big.Int).SetBytes(l.Topics[1][:]).String()]; g != nil {
			g.MaxExecutionsPerWindow, g.WindowSeconds = maxExec, window
		}
	case evGrantRevoked:
		if len(l.Topics) != 2 || len(l.Data) != 0 {
			return errLayout
		}
		if g := v.grants[new(big.Int).SetBytes(l.Topics[1][:]).String()]; g != nil && !g.Revoked {
			tx := l.TxHash
			g.Revoked, g.RevokedBlock, g.RevokedAt, g.RevokedTx = true, l.Block, l.BlockTime, &tx
		}
	case evExecuted:
		evs, err := vault.ParseExecuted(v.Address, []*types.Log{{
			Address: l.Address, Topics: l.Topics, Data: l.Data,
		}})
		if err != nil || len(evs) != 1 {
			return errLayout
		}
		e := evs[0]
		ex := Execution{
			GrantID: e.GrantID.String(), Operator: e.Operator, TokenIn: e.TokenIn, TokenOut: e.TokenOut,
			AmountIn: e.AmountIn.String(), AmountOut: e.AmountOut.String(), MinAmountOut: e.MinAmountOut.String(),
			RouteHash: e.RouteHash, Block: l.Block, BlockTime: l.BlockTime, TxHash: l.TxHash, LogIndex: l.Index,
		}
		v.executions = append(v.executions, ex)
		st.gas.onExecution(v, l)
		if g := v.grants[ex.GrantID]; g != nil {
			g.Executions++
			g.spent.Add(g.spent, e.AmountIn)
		}
	case evOwnerCallExecuted:
		vals, err := unpack(name, l, 2)
		if err != nil || len(vals) != 2 {
			return errLayout
		}
		target, err1 := topicAddress(l.Topics[1])
		value, err2 := asBig(vals[0])
		sel, ok3 := vals[1].([4]byte)
		if err1 != nil || err2 != nil || !ok3 {
			return errLayout
		}
		v.ownerCalls = append(v.ownerCalls, OwnerCall{
			Target: target, Value: value.String(), Selector: hexutil.Encode(sel[:]),
			Block: l.Block, BlockTime: l.BlockTime, TxHash: l.TxHash, LogIndex: l.Index,
		})
	}
	return nil
}

func (st *state) stream(k StreamKey, create bool) *stream {
	s := st.streams[k]
	if s == nil && create {
		s = &stream{bySeq: map[SeqKey]*Report{}, bySig: map[string]*Report{}, contexts: map[common.Hash][]SeqKey{}}
		st.streams[k] = s
		ref := grantRef{k.Vault, k.GrantID}
		st.grantStreams[ref] = append(st.grantStreams[ref], k)
	}
	return s
}

// KeyOfAuthorization returns the stream key of a parsed authorization.
func KeyOfAuthorization(a report.Authorization) StreamKey {
	return StreamKey{Vault: a.Vault, GrantID: a.GrantID.String(), Operator: a.Operator}
}

// KeyOfReport returns the stream key of a parsed report.
func KeyOfReport(r report.Report) StreamKey {
	return StreamKey{Vault: r.Vault, GrantID: r.GrantID.String(), Operator: r.Operator}
}

func parseAuthorization(rec AuthorizationRecord) (*Authorization, error) {
	a, err := rec.Authorization.Parse()
	if err != nil {
		return nil, err
	}
	return &Authorization{Record: rec, Parsed: a}, nil
}

func parseReport(rec ReportRecord) (*Report, error) {
	r, err := rec.Report.Parse()
	if err != nil {
		return nil, err
	}
	out := &Report{Record: rec, Parsed: r}
	if n := rec.Authorization.Authorization.Nonce; n != "" {
		// Records always carry the authorization they were accepted under; an incoming record gets it in CommitReport.
		if out.Epoch, err = strconv.ParseUint(n, 10, 64); err != nil {
			return nil, fmt.Errorf("report authorization nonce: %w", err)
		}
	}
	if r.Kind == report.KindExecutionContext {
		payload, err := base64.StdEncoding.Strict().DecodeString(rec.PayloadBase64)
		if err != nil {
			return nil, err
		}
		h, err := ContextTxHash(payload)
		if err != nil {
			return nil, err
		}
		out.TxHash = h
	}
	return out, nil
}

// ContextTxHash returns the txHash of an execution-context payload that already passed its schema.
func ContextTxHash(payload []byte) (common.Hash, error) {
	var p struct {
		TxHash string `json:"txHash"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return common.Hash{}, err
	}
	b, err := hexutil.Decode(p.TxHash)
	if err != nil || len(b) != common.HashLength {
		return common.Hash{}, fmt.Errorf("execution-context txHash is not bytes32")
	}
	return common.BytesToHash(b), nil
}

func (st *state) applyAuthorization(a *Authorization) {
	s := st.stream(KeyOfAuthorization(a.Parsed), true)
	s.current = a
	s.history = append(s.history, a)
	st.usage.add(a.Parsed.Vault, a.Parsed.Operator, a.Record.ReceivedAt, a.bytes)
}

func (st *state) applyReport(r *Report) {
	s := st.stream(KeyOfReport(r.Parsed), true)
	s.reports = append(s.reports, r)
	s.bySeq[r.Key()] = r
	s.bySig[r.Record.Signature] = r
	if r.Parsed.Kind == report.KindExecutionContext {
		s.contexts[r.TxHash] = append(s.contexts[r.TxHash], r.Key())
	}
	st.usage.add(r.Parsed.Vault, r.Parsed.Operator, r.Record.ReceivedAt, r.bytes)
	st.plan.onReport(r)
}
