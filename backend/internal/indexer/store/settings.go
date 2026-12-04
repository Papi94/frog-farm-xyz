package store

import (
	"encoding/json"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// TxFact is what the follower records about a transaction that emitted GrantCreated or AdapterSet and carries
// settings: the sender, target, status, and the calldata after the vault call's canonical ABI encoding. It is stored
// in the chain batch, so a replay evaluates the same bytes. Transactions without a suffix are not recorded.
type TxFact struct {
	// Vault is the vault that emitted the owner event. A transaction not sent to it is recorded as wrong-target.
	Vault   common.Address  `json:"vault"`
	Hash    common.Hash     `json:"hash"`
	Block   uint64          `json:"block"`
	TxIndex uint            `json:"txIndex"`
	From    common.Address  `json:"from"`
	To      *common.Address `json:"to"`
	Status  uint64          `json:"status"`
	Suffix  hexutil.Bytes   `json:"suffix,omitempty"`
	// SplitError is a settings code when the calldata did not split into a vault call and a suffix but contains the
	// suffix magic.
	SplitError string `json:"splitError,omitempty"`
}

// vaultSettings is a vault's settings history in chain order and the index of the current record per Farmhand.
type vaultSettings struct {
	history []settings.Record
	current map[string]int
}

// applySettings evaluates one settings transaction after all of its logs were applied, so the grants it created are
// part of the permit it is checked against. txLogs are the vault's logs from that transaction.
func (st *state) applySettings(f TxFact, blockTime uint64, txLogs []RawLog) {
	v := st.vaults[f.Vault]
	if v == nil {
		return
	}
	rec := settings.Record{Status: settings.StatusInvalid, TxHash: f.Hash, Block: f.Block, BlockTime: blockTime,
		TxIndex: f.TxIndex, From: f.From}
	logs := make([]*types.Log, len(txLogs))
	for i, l := range txLogs {
		logs[i] = &types.Log{Address: l.Address, Topics: l.Topics, Data: l.Data}
	}
	bindErr := settings.Bind(settings.Tx{From: f.From, To: f.To, Status: f.Status, Logs: logs}, v.Address, v.Owner)
	var canonical []byte
	var err error
	if f.SplitError != "" {
		err = &settings.Error{Code: f.SplitError}
	} else {
		canonical, err = settings.DecodeSuffix(f.Suffix)
	}
	var issues []settings.Issue
	if err == nil {
		var s settings.Settings
		s, issues, err = settings.Check(canonical, st.permit(v, blockTime))
		if err == nil {
			h := s.Hash
			rec.Farmhand, rec.SettingsHash, rec.SettingsJSON = s.Farmhand, &h, string(s.Canonical)
			rec.Settings = json.RawMessage(s.Canonical)
			rec.Issues = issues
		}
	}
	switch {
	case bindErr != nil:
		rec.Error = settings.CodeOf(bindErr)
	case err != nil:
		rec.Error = settings.CodeOf(err)
	case len(issues) > 0:
		rec.Error = issues[0].Code
	default:
		rec.Status = settings.StatusValid
	}
	if v.settings.current == nil {
		v.settings.current = map[string]int{}
	}
	v.settings.history = append(v.settings.history, rec)
	if rec.Status == settings.StatusValid {
		v.settings.current[rec.Farmhand] = len(v.settings.history) - 1
	}
}

// permit is the vault's grants as of the settings transaction, for every operator. The indexer does not read token
// decimals, so the amount rules are left to the runner.
func (st *state) permit(v *vaultState, now uint64) *settings.Permit {
	p := &settings.Permit{ChainID: st.chainID, Now: now}
	for _, id := range v.grantOrder {
		g := v.grants[id]
		gid, ok1 := new(big.Int).SetString(g.GrantID, 10)
		maxPer, ok2 := new(big.Int).SetString(g.MaxAmountPerTrade, 10)
		budget, ok3 := new(big.Int).SetString(g.TotalBudget, 10)
		if !ok1 || !ok2 || !ok3 {
			continue
		}
		p.Grants = append(p.Grants, settings.PermitGrant{
			GrantID: gid, In: g.TokenIn, Out: g.TokenOut, MaxAmountPerTrade: maxPer, TotalBudget: budget,
			Expiry: g.Expiry, Revoked: g.Revoked, MaxExecutionsPerWindow: g.MaxExecutionsPerWindow,
			WindowSeconds: g.WindowSeconds,
		})
	}
	return p
}

// Settings returns a vault's settings: the latest valid record per Farmhand and the full history in chain order.
func (s *Store) Settings(addr common.Address) (settings.VaultSettings, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return settings.VaultSettings{}, false
	}
	out := settings.VaultSettings{
		ChainID: s.meta.ChainID, Vault: addr, Current: map[string]settings.Record{},
		History: append([]settings.Record{}, v.settings.history...),
	}
	for fh, i := range v.settings.current {
		out.Current[fh] = v.settings.history[i]
	}
	return out, true
}
