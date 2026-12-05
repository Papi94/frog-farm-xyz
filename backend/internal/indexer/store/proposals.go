package store

// BYO proposals (PLAN D4): the requests an outside agent signs for the vault owner, received on the public BYO
// ingest (POST /v1/byo/proposals) and served by GET /v1/vaults/{vault}/proposals.
//
// A proposal record holds the proposal-request.v1 body exactly as received, plus the indexer's receive time. Its
// status is derived, never stored, so a replay reproduces it:
//
//   - executed: an on-chain change the follower indexed satisfies it (matchProposals below);
//   - superseded: a newer nonce of the same kind from the same operator on the same vault arrived while it was open,
//     and no indexed change executed it (a superseded proposal still matches, so a late-indexed execution wins);
//   - expired: the clock is past expiresAt;
//   - pending: none of these.
//
// Executed matching uses only indexed chain events after the proposal's basedOnBlock and no later than its expiresAt:
//
//   - permit.revoke: every grant in grantIds has a GrantRevoked;
//   - permit.grant: a GrantCreated for the proposal's operator that "Tighten and sign" can build from the proposed
//     grant (byo.Tightens, pinned by schemas/byo/tighten-vectors.json with the browser);
//   - permit.change: both of the above, for replaceGrantIds and grant, where the new grant is not a replaced one;
//   - adapter.enable: an AdapterSet(adapter, true) on the vault.
//
// A new grant executes at most one proposal: permit.change proposals are matched first, then permit.grant, each
// newest first, and the first match claims the grant. So when an old proposal and the one that superseded it both
// fit a grant, the newer one takes it. The executed transaction is the one that completed the match:
// the later of the new grant's and the last revocation's (one multicall transaction in the usual case).

import (
	"encoding/base64"
	"errors"
	"math/big"
	"strconv"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
)

// Proposal statuses, as proposals.v1 serves them.
const (
	ProposalPending    = "pending"
	ProposalExecuted   = "executed"
	ProposalSuperseded = "superseded"
	ProposalExpired    = "expired"
)

// quotaDay is the window of ProposalLimits.DailyPerAgent, in seconds.
const quotaDay = 24 * 3600

// Errors from CommitProposal besides ErrDuplicate.
var (
	// ErrStaleNonce: the nonce is not above every stored nonce of the same vault and operator.
	ErrStaleNonce = errors.New("store: proposal nonce is not above the stored nonce")
	// ErrProposalQuota: storing the proposal would exceed a ProposalLimits quota.
	ErrProposalQuota = errors.New("store: proposal quota exceeded")
	// ErrNonceTooHigh: the nonce is more than MaxNonceLead above the receive time.
	ErrNonceTooHigh = errors.New("store: proposal nonce is too high")
)

// MaxNonceLead bounds a proposal nonce to receivedAt + MaxNonceLead. Nonces only increase, so without a bound one
// proposal with nonce 2^64-1 would end the operator's proposals on the vault for good. With it, a counter nonce
// (1, 2, 3, ...) and frogfarm-agent's max(last+1, unix time) both fit, and a nonce pushed ahead blocks the channel
// for at most a day.
const MaxNonceLead = 24 * 3600

// ProposalLimits are the proposal quotas. An agent is an operator: a reporter's proposals count for the operator it
// speaks for.
type ProposalLimits struct {
	// OpenPerAgent bounds pending proposals per vault and operator.
	OpenPerAgent int
	// OpenPerVault bounds pending proposals per vault, over every operator.
	OpenPerVault int
	// DailyPerAgent bounds proposals stored per operator over any 24 h, on every vault.
	DailyPerAgent int
}

// ProposalRecord is an accepted proposal: the proposal-request.v1 body as received and the indexer's clock when it
// was stored. It never holds the sender's network address.
type ProposalRecord struct {
	Request    byo.ProposalRequest `json:"request"`
	ReceivedAt int64               `json:"receivedAt"`
}

// ProposalExecution is the transaction that satisfied a proposal.
type ProposalExecution struct {
	TxHash common.Hash `json:"txHash"`
	Block  uint64      `json:"block"`
	Time   string      `json:"time"`
}

// ProposalView is one proposals.v1 item.
type ProposalView struct {
	ID           common.Hash         `json:"id"`
	Status       string              `json:"status"`
	Kind         string              `json:"kind"`
	Operator     string              `json:"operator"`
	Proposer     string              `json:"proposer"`
	ProposerRole string              `json:"proposerRole"`
	Nonce        string              `json:"nonce"`
	IssuedAt     string              `json:"issuedAt"`
	ExpiresAt    string              `json:"expiresAt"`
	ReceivedAt   string              `json:"receivedAt"`
	GrantIDs     []string            `json:"grantIds"`
	SupersededBy *common.Hash        `json:"supersededBy"`
	Executed     *ProposalExecution  `json:"executed"`
	AdapterWatch *AdapterWatch       `json:"adapterWatch"`
	Request      byo.ProposalRequest `json:"request"`
}

// ProposalPage is the proposals.v1 body.
type ProposalPage struct {
	ChainID    uint64         `json:"chainId"`
	Vault      string         `json:"vault"`
	Status     string         `json:"status"`
	Items      []ProposalView `json:"items"`
	NextCursor *string        `json:"nextCursor"`
}

type proposalState struct {
	rec          ProposalRecord
	p            byo.Proposal
	payload      byo.Payload
	id           common.Hash
	executed     *ProposalExecution
	supersededBy *common.Hash
	// adapterChanged latches a read of an adapter.enable proposal's adapter that differed from its codehash.
	adapterChanged bool
}

func (ps *proposalState) open(now uint64) bool {
	return ps.executed == nil && ps.supersededBy == nil && now <= ps.p.ExpiresAt
}

func (ps *proposalState) status(now uint64) string {
	switch {
	case ps.executed != nil:
		return ProposalExecuted
	case ps.supersededBy != nil:
		return ProposalSuperseded
	case now > ps.p.ExpiresAt:
		return ProposalExpired
	}
	return ProposalPending
}

// touchedGrants lists the existing grants the proposal ends: replaceGrantIds or grantIds.
func (ps *proposalState) touchedGrants() []*big.Int {
	if ps.payload.Kind == byo.KindPermitChange {
		return ps.payload.ReplaceGrantIDs
	}
	return ps.payload.GrantIDs
}

type operatorKey struct {
	vault    common.Address
	operator common.Address
}

// nonceKey is one proposer's nonce stream on a vault for an operator. The operator's own proposals and each
// reporter's have separate watermarks (Codex I7): a reporter that pushes its nonce ahead before it is revoked cannot
// block the operator's or its replacement's proposals.
type nonceKey struct {
	vault    common.Address
	operator common.Address
	proposer common.Address
}

type proposalIndex struct {
	byVault map[common.Address][]*proposalState
	byID    map[common.Hash]*proposalState
	// maxNonce is the highest stored nonce per vault, operator, and proposer.
	maxNonce map[nonceKey]uint64
	// received lists each operator's receive times in store order, for the daily quota.
	received map[common.Address][]int64
	// claimed holds the grants that executed a permit.grant or permit.change, per vault.
	claimed map[common.Address]map[string]bool
}

func (ix *proposalIndex) init() {
	if ix.byVault == nil {
		ix.byVault = map[common.Address][]*proposalState{}
		ix.byID = map[common.Hash]*proposalState{}
		ix.maxNonce = map[nonceKey]uint64{}
		ix.received = map[common.Address][]int64{}
		ix.claimed = map[common.Address]map[string]bool{}
	}
}

func parseProposal(rec ProposalRecord) (*proposalState, error) {
	p, err := rec.Request.Proposal.Parse()
	if err != nil {
		return nil, err
	}
	payload, err := base64.StdEncoding.Strict().DecodeString(rec.Request.PayloadBase64)
	if err != nil {
		return nil, err
	}
	parsed, err := byo.ValidatePayload(p.Kind, payload)
	if err != nil {
		return nil, err
	}
	return &proposalState{rec: rec, p: p, payload: parsed, id: p.Digest(rec.Request.ChainID)}, nil
}

// applyProposal stores ps and supersedes the open older proposals of the same vault, operator and kind, then
// matches ps against the indexed chain.
func (st *state) applyProposal(ps *proposalState) {
	ix := &st.proposals
	ix.init()
	now := uint64(max(ps.rec.ReceivedAt, 0))
	list := ix.byVault[ps.p.Vault]
	for _, old := range list {
		if old.p.Operator == ps.p.Operator && old.p.Kind == ps.p.Kind && old.p.Nonce < ps.p.Nonce && old.open(now) {
			id := ps.id
			old.supersededBy = &id
		}
	}
	ix.byVault[ps.p.Vault] = append(list, ps)
	ix.byID[ps.id] = ps
	k := nonceKey{ps.p.Vault, ps.p.Operator, ps.p.Proposer}
	ix.maxNonce[k] = max(ix.maxNonce[k], ps.p.Nonce)
	ix.received[ps.p.Operator] = append(ix.received[ps.p.Operator], ps.rec.ReceivedAt)
	st.matchProposals(ps.p.Vault)
}

// matchProposals marks the vault's matchable proposals executed when the indexed chain satisfies them.
func (st *state) matchProposals(vault common.Address) {
	ix := &st.proposals
	v := st.vaults[vault]
	if v == nil || len(ix.byVault[vault]) == 0 {
		return
	}
	claimed := ix.claimed[vault]
	if claimed == nil {
		claimed = map[string]bool{}
		ix.claimed[vault] = claimed
	}
	// permit.change first: a multicall(revoke, grant) is a change, so its new grant must not go to a pending
	// permit.grant with the same parameters.
	for _, kind := range []string{byo.KindPermitChange, byo.KindPermitGrant, byo.KindPermitRevoke, byo.KindAdapterEnable} {
		list := ix.byVault[vault]
		for i := len(list) - 1; i >= 0; i-- {
			if ps := list[i]; ps.payload.Kind == kind && ps.executed == nil {
				ps.executed = matchOne(v, ps, claimed)
			}
		}
	}
}

// matchOne returns the execution that satisfies ps, or nil, and claims the new grant it uses.
func matchOne(v *vaultState, ps *proposalState, claimed map[string]bool) *ProposalExecution {
	if ps.payload.Kind == byo.KindAdapterEnable {
		return v.firstEnable(ps)
	}
	var revokes *ProposalExecution
	if ids := ps.touchedGrants(); len(ids) > 0 {
		if revokes = revokedAll(v, ps, ids); revokes == nil {
			return nil
		}
	}
	if ps.payload.Kind == byo.KindPermitRevoke {
		return revokes
	}
	g := newGrantFor(v, ps, claimed)
	if g == nil {
		return nil
	}
	claimed[g.GrantID] = true
	if revokes != nil && revokes.Block > g.CreatedBlock {
		return revokes
	}
	return &ProposalExecution{TxHash: g.CreatedTx, Block: g.CreatedBlock, Time: strconv.FormatUint(g.CreatedAt, 10)}
}

// revokedAll returns the last revocation when every grant in ids was revoked after basedOnBlock and by expiresAt.
func revokedAll(v *vaultState, ps *proposalState, ids []*big.Int) *ProposalExecution {
	var last *grantState
	for _, id := range ids {
		g := v.grants[id.String()]
		if g == nil || !g.Revoked || g.Invalidated || g.RevokedTx == nil || g.RevokedBlock <= ps.p.BasedOnBlock || g.RevokedAt > ps.p.ExpiresAt {
			return nil
		}
		if last == nil || g.RevokedBlock > last.RevokedBlock {
			last = g
		}
	}
	return &ProposalExecution{TxHash: *last.RevokedTx, Block: last.RevokedBlock, Time: strconv.FormatUint(last.RevokedAt, 10)}
}

// newGrantFor returns the earliest unclaimed grant that executes ps's proposed grant, or nil.
func newGrantFor(v *vaultState, ps *proposalState, claimed map[string]bool) *grantState {
	want := ps.payload.Grant
	if want == nil {
		return nil
	}
	replaced := map[string]bool{}
	for _, id := range ps.payload.ReplaceGrantIDs {
		replaced[id.String()] = true
	}
	for _, id := range v.grantOrder {
		g := v.grants[id]
		if claimed[id] || replaced[id] || g.Operator != ps.p.Operator || g.CreatedBlock <= ps.p.BasedOnBlock ||
			g.CreatedAt > ps.p.ExpiresAt {
			continue
		}
		if byo.Tightens(*want, g.params()) {
			return g
		}
	}
	return nil
}

// params is the grant in byo form. Amounts were parsed from uint256 event fields, so they are valid decimals.
func (g *grantState) params() byo.GrantParams {
	maxPer, _ := new(big.Int).SetString(g.MaxAmountPerTrade, 10)
	budget, _ := new(big.Int).SetString(g.TotalBudget, 10)
	return byo.GrantParams{
		Adapter: g.Adapter, TokenIn: g.TokenIn, TokenOut: g.TokenOut, MaxAmountPerTrade: maxPer, TotalBudget: budget,
		Expiry: g.Expiry, MaxExecutionsPerWindow: g.MaxExecutionsPerWindow, WindowSeconds: g.WindowSeconds,
		RouteHashes: g.RouteHashes,
	}
}

// ProposalContext is what a proposal check sees under the store lock: the indexed vault (nil when unknown) and the
// operator's grants on it in creation order, each with its current authorization.
type ProposalContext struct {
	Vault  *Vault
	Grants []GrantView
}

// ProposalCheck validates a proposal against stored state under the store lock, so a reporter rotation or a grant
// revocation indexed while the request was being verified cannot be missed (Codex I3).
type ProposalCheck func(ProposalContext) error

// CommitProposal durably stores a verified proposal that passes the nonce rule and lim, supersedes the open older
// proposals of its kind, and matches it against the indexed chain. A nonce above receivedAt + MaxNonceLead returns
// ErrNonceTooHigh. Callers have verified the signature and the
// proposer's standing; rec.ReceivedAt is the clock the quotas use. An identical resubmission of a stored proposal
// returns ErrDuplicate without writing; another nonce at or below the proposer's stored one returns ErrStaleNonce.
func (s *Store) CommitProposal(rec ProposalRecord, lim ProposalLimits) error {
	return s.CommitProposalChecked(rec, lim, nil)
}

// CommitProposalChecked is CommitProposal with check, which runs under the store lock after the duplicate and nonce
// rules and before the quotas and the append. Every proposal is subject to the storage high-water mark.
func (s *Store) CommitProposalChecked(rec ProposalRecord, lim ProposalLimits, check ProposalCheck) error {
	ps, err := parseProposal(rec)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ix := &s.st.proposals
	ix.init()
	if prev := ix.byID[ps.id]; prev != nil && prev.rec.Request.Signature == rec.Request.Signature {
		return ErrDuplicate
	}
	if n, ok := ix.maxNonce[nonceKey{ps.p.Vault, ps.p.Operator, ps.p.Proposer}]; ok && ps.p.Nonce <= n {
		return ErrStaleNonce
	}
	now := uint64(max(rec.ReceivedAt, 0))
	if ps.p.Nonce > now+MaxNonceLead {
		return ErrNonceTooHigh
	}
	if check != nil {
		ctx := ProposalContext{}
		if v := s.st.vaults[ps.p.Vault]; v != nil {
			vv := v.Vault
			ctx.Vault = &vv
			for _, id := range v.grantOrder {
				if g := v.grants[id]; g.Operator == ps.p.Operator {
					ctx.Grants = append(ctx.Grants, s.grantViewLocked(v, g))
				}
			}
		}
		if err := check(ctx); err != nil {
			return err
		}
	}
	agent, vault := 1, 1
	for _, old := range ix.byVault[ps.p.Vault] {
		if !old.open(now) || (old.p.Operator == ps.p.Operator && old.p.Kind == ps.p.Kind && old.p.Nonce < ps.p.Nonce) {
			// Closed, or about to be superseded by this one.
			continue
		}
		vault++
		if old.p.Operator == ps.p.Operator {
			agent++
		}
	}
	day := 1
	times := ix.received[ps.p.Operator]
	for i := len(times) - 1; i >= 0 && times[i] > rec.ReceivedAt-quotaDay; i-- {
		day++
	}
	if agent > lim.OpenPerAgent || vault > lim.OpenPerVault || day > lim.DailyPerAgent {
		return ErrProposalQuota
	}
	line, err := encodeLine(record{Type: recProposal, Proposal: &rec})
	if err != nil {
		return err
	}
	if err := s.checkHighWaterLocked(int64(len(line)), 0); err != nil {
		return err
	}
	if err := s.appendLineLocked(line); err != nil {
		return err
	}
	s.st.applyProposal(ps)
	return nil
}

// IsStoredProposal reports whether a proposal with rec's digest, signature, and payload is already stored. It does no
// signature work: an exact copy of a stored request was verified when it was accepted.
func (s *Store) IsStoredProposal(rec ProposalRecord) bool {
	p, err := rec.Request.Proposal.Parse()
	if err != nil {
		return false
	}
	id := p.Digest(rec.Request.ChainID)
	s.mu.RLock()
	defer s.mu.RUnlock()
	prev := s.st.proposals.byID[id]
	return prev != nil && prev.rec.Request.Signature == rec.Request.Signature &&
		prev.rec.Request.PayloadBase64 == rec.Request.PayloadBase64 && prev.rec.Request.ChainID == rec.Request.ChainID
}

// ProposalStatus returns the status of the stored proposal with EIP-712 digest id, or false.
func (s *Store) ProposalStatus(id common.Hash, now uint64) (string, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	ps := s.st.proposals.byID[id]
	if ps == nil {
		return "", false
	}
	return ps.status(now), true
}

// Page sizes of Proposals.
const (
	ProposalDefaultLimit = 50
	ProposalMaxLimit     = 200
)

// Proposals returns one page of a vault's proposals, newest first. With pendingOnly it lists only pending ones.
// cursor is "" for the first page, then the previous page's NextCursor: the arrival index to continue from. It
// returns false for an unknown vault and an error for a bad cursor.
func (s *Store) Proposals(vault common.Address, pendingOnly bool, now uint64, cursor string, limit int) (ProposalPage, bool, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.st.vaults[vault] == nil {
		return ProposalPage{}, false, nil
	}
	list := s.st.proposals.byVault[vault]
	from := len(list) - 1
	if cursor != "" {
		n, err := strconv.Atoi(cursor)
		if err != nil || n < 0 || n >= len(list) || strconv.Itoa(n) != cursor {
			return ProposalPage{}, true, errors.New("store: bad proposal cursor")
		}
		from = n
	}
	status := "all"
	if pendingOnly {
		status = ProposalPending
	}
	page := ProposalPage{ChainID: s.meta.ChainID, Vault: lowerAddr(vault), Status: status, Items: []ProposalView{}}
	for i := from; i >= 0; i-- {
		ps := list[i]
		if pendingOnly && ps.status(now) != ProposalPending {
			continue
		}
		if len(page.Items) == limit {
			next := strconv.Itoa(i)
			page.NextCursor = &next
			break
		}
		item := ps.view(now)
		item.AdapterWatch = s.st.adapterWatch(ps)
		page.Items = append(page.Items, item)
	}
	return page, true, nil
}

func (ps *proposalState) view(now uint64) ProposalView {
	role := "operator"
	if ps.p.Proposer != ps.p.Operator {
		role = "reporter"
	}
	ids := []string{}
	for _, id := range ps.touchedGrants() {
		ids = append(ids, id.String())
	}
	v := ProposalView{
		ID: ps.id, Status: ps.status(now), Kind: ps.p.Kind,
		Operator: lowerAddr(ps.p.Operator), Proposer: lowerAddr(ps.p.Proposer), ProposerRole: role,
		Nonce:    strconv.FormatUint(ps.p.Nonce, 10),
		IssuedAt: strconv.FormatUint(ps.p.IssuedAt, 10), ExpiresAt: strconv.FormatUint(ps.p.ExpiresAt, 10),
		ReceivedAt: strconv.FormatInt(ps.rec.ReceivedAt, 10), GrantIDs: ids,
		Request: ps.rec.Request,
	}
	if ps.executed != nil && v.Status == ProposalExecuted {
		e := *ps.executed
		v.Executed = &e
	}
	if ps.supersededBy != nil && v.Status == ProposalSuperseded {
		id := *ps.supersededBy
		v.SupersededBy = &id
	}
	return v
}

// OperatorGrants returns the operator's indexed grants on a vault in creation order, or false for an unknown vault.
func (s *Store) OperatorGrants(vault, operator common.Address) ([]GrantView, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[vault]
	if v == nil {
		return nil, false
	}
	var out []GrantView
	for _, id := range v.grantOrder {
		if g := v.grants[id]; g.Operator == operator {
			out = append(out, s.grantViewLocked(v, g))
		}
	}
	return out, true
}
