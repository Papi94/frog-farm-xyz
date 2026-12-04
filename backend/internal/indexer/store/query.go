package store

import (
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// Page selects items [Offset, Offset+Limit) of an append-only list. Lists only grow at the end, so an offset taken
// from an earlier page stays valid.
type Page struct {
	Offset int
	Limit  int
}

func window[T any](items []T, p Page) ([]T, int) {
	total := len(items)
	if p.Offset >= total || p.Limit <= 0 {
		return []T{}, total
	}
	end := min(total, p.Offset+p.Limit)
	return append([]T(nil), items[p.Offset:end]...), total
}

// OwnerPage selects vaults by creation index, the vault's position among all vaults the factory created. That index
// never changes, so a cursor stays valid when ownership moves between pages, unlike an offset into the owner's list.
type OwnerPage struct {
	// From is the first creation index to consider: 0 for the first page, then the previous page's next cursor.
	From  int
	Limit int
}

// VaultsByOwner returns up to p.Limit vaults currently owned by owner with a creation index of at least p.From, in
// creation order. total counts all vaults the owner currently has. next is the From of the following page, or nil
// when no owned vault follows the returned ones.
func (s *Store) VaultsByOwner(owner common.Address, p OwnerPage) (items []Vault, total int, next *int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	items = []Vault{}
	last := -1
	for i, a := range s.st.vaultOrder {
		v := s.st.vaults[a]
		if v.Owner != owner {
			continue
		}
		total++
		if i < p.From {
			continue
		}
		if len(items) < p.Limit {
			items = append(items, v.Vault)
			last = i
		} else if next == nil && last >= 0 {
			n := last + 1
			next = &n
		}
	}
	return items, total, next
}

// Vault returns one vault.
func (s *Store) Vault(addr common.Address) (Vault, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return Vault{}, false
	}
	return v.Vault, true
}

// Tokens returns a vault's tokens in first-seen order.
func (s *Store) Tokens(addr common.Address, p Page) ([]Token, int, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return nil, 0, false
	}
	all := make([]Token, 0, len(v.tokenOrder))
	for _, t := range v.tokenOrder {
		all = append(all, *v.tokens[t])
	}
	out, total := window(all, p)
	return out, total, true
}

// GrantView is a grant with its current reporter authorization, if any.
type GrantView struct {
	Grant
	// CurrentAuthorization is the stored highest-nonce authorization for the grant's operator. It can be a
	// revocation (zero-address reporter).
	CurrentAuthorization *ServedAuthorization `json:"currentAuthorization"`
}

// ServedAuthorization is an authorization in the authorization-request.v1 shape, as the read API serves it.
type ServedAuthorization struct {
	SchemaVersion string                      `json:"schemaVersion"`
	ChainID       uint64                      `json:"chainId"`
	Authorization report.AuthorizationMessage `json:"authorization"`
	Signature     string                      `json:"signature"`
}

func served(rec AuthorizationRecord) *ServedAuthorization {
	return &ServedAuthorization{
		SchemaVersion: report.SchemaVersion, ChainID: rec.ChainID,
		Authorization: rec.Authorization, Signature: rec.Signature,
	}
}

func (s *Store) grantViewLocked(v *vaultState, g *grantState) GrantView {
	gv := GrantView{Grant: g.Grant}
	gv.Spent = g.spent.String()
	gv.RouteHashes = append([]common.Hash(nil), g.RouteHashes...)
	if st := s.st.streams[StreamKey{Vault: v.Address, GrantID: g.GrantID, Operator: g.Operator}]; st != nil && st.current != nil {
		gv.CurrentAuthorization = served(st.current.Record)
	}
	return gv
}

// Grants returns a vault's grants in creation order.
func (s *Store) Grants(addr common.Address, p Page) ([]GrantView, int, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return nil, 0, false
	}
	ids, total := window(v.grantOrder, p)
	out := make([]GrantView, 0, len(ids))
	for _, id := range ids {
		out = append(out, s.grantViewLocked(v, v.grants[id]))
	}
	return out, total, true
}

// Grant returns one grant.
func (s *Store) Grant(addr common.Address, grantID string) (GrantView, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil || v.grants[grantID] == nil {
		return GrantView{}, false
	}
	return s.grantViewLocked(v, v.grants[grantID]), true
}

// ExecutionView is an Executed event with the sequences of the execution-context reports that name its transaction
// and match its vault, grant, and operator, and the fee its transaction paid (gas.go).
type ExecutionView struct {
	Execution
	ContextReports []uint64     `json:"contextReports"`
	GasView        ExecutionGas `json:"gas"`
}

// Executions returns a vault's executions in chain order, optionally for one grant.
func (s *Store) Executions(addr common.Address, grantID string, p Page) ([]ExecutionView, int, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return nil, 0, false
	}
	list := v.executions
	if grantID != "" {
		list = nil
		for _, e := range v.executions {
			if e.GrantID == grantID {
				list = append(list, e)
			}
		}
	}
	page, total := window(list, p)
	out := make([]ExecutionView, 0, len(page))
	for _, e := range page {
		ev := ExecutionView{Execution: e, ContextReports: []uint64{},
			GasView: gasView(e.Gas, s.planCfg.HouseOperators, s.st.gas.txExecutions(e.TxHash))}
		if st := s.st.streams[StreamKey{Vault: addr, GrantID: e.GrantID, Operator: e.Operator}]; st != nil {
			for _, k := range st.contexts[e.TxHash] {
				ev.ContextReports = append(ev.ContextReports, k.Sequence)
			}
		}
		out = append(out, ev)
	}
	return out, total, true
}

// OwnerCalls returns a vault's owner calls in chain order.
func (s *Store) OwnerCalls(addr common.Address, p Page) ([]OwnerCall, int, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return nil, 0, false
	}
	out, total := window(v.ownerCalls, p)
	return out, total, true
}

// Reports returns a grant's accepted reports: by operator stream in first-seen order, then by sequence.
func (s *Store) Reports(addr common.Address, grantID string, p Page) ([]ReportRecord, int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var all []ReportRecord
	for _, k := range s.st.grantStreams[grantRef{addr, grantID}] {
		for _, r := range s.st.streams[k].reports {
			all = append(all, r.Record)
		}
	}
	return window(all, p)
}

// Status summarizes the indexed state.
type Status struct {
	ChainID        uint64         `json:"chainId"`
	Factory        common.Address `json:"factory"`
	StartBlock     uint64         `json:"startBlock"`
	IndexedBlock   *uint64        `json:"indexedBlock"`
	Vaults         int            `json:"vaults"`
	HouseOperators []string       `json:"houseOperators"`
}

// Status returns the indexed block and counts.
func (s *Store) Status() Status {
	s.mu.RLock()
	defer s.mu.RUnlock()
	st := Status{ChainID: s.meta.ChainID, Factory: s.meta.Factory, StartBlock: s.meta.StartBlock, Vaults: len(s.st.vaultOrder),
		HouseOperators: make([]string, 0, len(s.planCfg.HouseOperators))}
	for _, operator := range s.planCfg.HouseOperators {
		st.HouseOperators = append(st.HouseOperators, lowerAddr(operator))
	}
	if s.st.cursor != nil {
		b := s.st.cursor.Block
		st.IndexedBlock = &b
	}
	return st
}

// OperatorVault is a vault with the grants it gave one operator, in creation order.
type OperatorVault struct {
	Vault
	Grants []GrantView `json:"grants"`
}

// VaultsByOperator returns up to p.Limit vaults, in creation order with a creation index of at least p.From, that
// gave operator at least one grant, each with only that operator's grants. With activeAt set, it keeps only grants
// that are not revoked and expire after activeAt (unix seconds), and only vaults that still have one. total counts
// every matching vault. next is the From of the following page, or nil when no matching vault follows.
//
// This is the hosted runner's discovery list. It is advisory: the runner re-reads every grant on-chain before it
// trades, so a stale or wrong list can only make it skip a vault or hold.
func (s *Store) VaultsByOperator(operator common.Address, activeAt uint64, p OwnerPage) (items []OperatorVault, total int, next *int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	items = []OperatorVault{}
	last := -1
	for i, a := range s.st.vaultOrder {
		v := s.st.vaults[a]
		var grants []GrantView
		for _, id := range v.grantOrder {
			g := v.grants[id]
			if g.Operator != operator {
				continue
			}
			if activeAt != 0 && (g.Revoked || g.Expiry <= activeAt) {
				continue
			}
			grants = append(grants, s.grantViewLocked(v, g))
		}
		if len(grants) == 0 {
			continue
		}
		total++
		if i < p.From {
			continue
		}
		if len(items) < p.Limit {
			items = append(items, OperatorVault{Vault: v.Vault, Grants: grants})
			last = i
		} else if next == nil && last >= 0 {
			n := last + 1
			next = &n
		}
	}
	return items, total, next
}
