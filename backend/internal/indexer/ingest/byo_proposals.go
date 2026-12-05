package ingest

import (
	"context"
	"errors"
	"math/big"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// PathBYOProposals is the public endpoint for signed agent proposals. It takes a proposal-request.v1 body (the same
// JSON an inbox link carries) and answers with proposal-response.v1.
const PathBYOProposals = "/v1/byo/proposals"

// CodeQuotaExceeded refuses a proposal over a ProposalLimits quota. The agent should wait for open proposals to be
// executed, superseded, or to expire rather than retry.
const CodeQuotaExceeded = "quota-exceeded"

// Proposal defaults (BYO scope: 5 open requests per agent, 20 per vault, 30 per day per agent; an operator whose
// grant expired within the last 7 days can still reach the inbox, for example to propose a renewal).
const (
	DefaultProposalOpenPerAgent  = 5
	DefaultProposalOpenPerVault  = 20
	DefaultProposalDailyPerAgent = 30
	DefaultProposalGrantGrace    = 7 * 24 * time.Hour
	DefaultProposalPerMinute     = 60
	DefaultProposalBurst         = 20
)

// CodeNonceTooHigh refuses a nonce more than store.MaxNonceLead seconds above the indexer clock.
const CodeNonceTooHigh = "nonce-too-high"

// adapter.enable refusals after the code read: no runtime code at the adapter, or code whose keccak256 differs from
// the payload's codehash.
const (
	CodeAdapterNoCode           = "adapter-no-code"
	CodeAdapterCodehashMismatch = "adapter-codehash-mismatch"
)

// CodeReader reads an account's runtime code; *ethclient.Client implements it. A nil block is the latest.
type CodeReader interface {
	CodeAt(ctx context.Context, account common.Address, blockNumber *big.Int) ([]byte, error)
}

func (cfg *BYOConfig) proposalDefaults() {
	if cfg.Proposals.OpenPerAgent == 0 {
		cfg.Proposals.OpenPerAgent = DefaultProposalOpenPerAgent
	}
	if cfg.Proposals.OpenPerVault == 0 {
		cfg.Proposals.OpenPerVault = DefaultProposalOpenPerVault
	}
	if cfg.Proposals.DailyPerAgent == 0 {
		cfg.Proposals.DailyPerAgent = DefaultProposalDailyPerAgent
	}
	if cfg.ProposalGrantGrace == 0 {
		cfg.ProposalGrantGrace = DefaultProposalGrantGrace
	}
	if cfg.ProposalPerMinute == 0 {
		cfg.ProposalPerMinute = DefaultProposalPerMinute
	}
	if cfg.ProposalBurst == 0 {
		cfg.ProposalBurst = DefaultProposalBurst
	}
}

// proposal serves POST /v1/byo/proposals with the BYO check order (byo.go), refusing a stranger before its first
// lookup in anything but the follower store, and calling the chain only for an adapter.enable from a verified
// proposer (step 7). Before it runs, the source bucket, the proposal route bucket (empty: rate-limited before any
// work), and the body size and type are checked (preflight).
// Then:
//
//  1. strict decoding (byo.DecodeProposalRequest) and the chain ID; the claimed fields with no signature work
//     (byo.ProposalRequest.Claims: formats, kind, zero playbookHash, nonce >= 1, issuedAt < expiresAt <= issuedAt +
//     72 h);
//  2. an exact copy of a stored proposal is a duplicate, before the clock and standing (Codex I5);
//  3. a house operator as operator or proposer is refused (operator-mismatch); then the clock (clock-skew, expired);
//  4. the follower store, from the claimed fields: the vault is indexed; the operator is not its owner or the vault,
//     and holds an indexed grant on it that is unrevoked and unexpired, or else its newest grant is unrevoked and
//     expired at most ProposalGrantGrace ago; a reporter proposer's embedded authorization is exactly the grant's
//     stored current one (same nonce, expiry, and signature) and unexpired now (Codex I3, Gemini I-3);
//  5. the signatures, under the verify gate
//     (byo.ProposalRequest.VerifySignatures: payloadHash, the proposer's signature, the embedded authorization);
//  6. the global bucket and the per-signer bucket, keyed by the proposer;
//  7. the kind's payload schema and rules (VerifiedProposal.CheckPayload); for adapter.enable also that the adapter is
//     not one of the vault's indexed tokens (payload-invalid), then one eth_getCode at the latest block under the RPC
//     gate: no code is adapter-no-code, and code whose keccak256 is not the payload's codehash is
//     adapter-codehash-mismatch. This is the only chain call, and only a verified proposer within its buckets reaches
//     it;
//  8. under the store lock: step 4 again with every grant the proposal revokes or replaces being the operator's and
//     not revoked, so a reporter rotation or revocation indexed meanwhile cannot be missed; then the duplicate,
//     nonce, and quota rules, the storage high-water mark, and the durable append.
func (b *BYO) proposal(ctx context.Context, body []byte, adm *admission) outcome {
	req, err := byo.DecodeProposalRequest(body)
	if err != nil {
		return fromBYOError(err)
	}
	if req.ChainID != b.core.cfg.ChainID {
		return rejected(CodeUnsupportedChain)
	}
	p, _, err := req.Claims(b.core.cfg.ChainID)
	if err != nil {
		return fromBYOError(err)
	}
	receivedAt := b.core.cfg.Now().Unix()
	rec := store.ProposalRecord{Request: req, ReceivedAt: receivedAt}
	if b.core.st.IsStoredProposal(rec) {
		return accepted(CodeDuplicate)
	}
	if b.house[p.Operator] || b.house[p.Proposer] {
		return rejected(CodeOperatorMismatch)
	}
	now := uint64(max(receivedAt, 0))
	if err := (byo.VerifiedProposal{Proposal: p}).CheckTime(now); err != nil {
		return fromBYOError(err)
	}
	vi, found := b.core.st.Vault(p.Vault)
	var vp *store.Vault
	if found {
		vp = &vi
	}
	grants, _ := b.core.st.OperatorGrants(p.Vault, p.Operator)
	if o, ok := b.standing(req, p, vp, grants, nil, now); !ok {
		return o
	}
	var v byo.VerifiedProposal
	if o, ok := b.core.verifySigMapped(ctx, func() (err error) {
		v, err = req.VerifySignatures(b.core.cfg.ChainID)
		return err
	}, fromBYOError); !ok {
		return o
	}
	if o, ok := b.allowVerified(adm, p.Proposer); !ok {
		return o
	}
	if err := v.CheckPayload(); err != nil {
		return fromBYOError(err)
	}
	var adapterCode *adapterRead
	if a := v.Parsed.Adapter; a != nil {
		r, o, ok := b.checkAdapter(ctx, p.Vault, a)
		if !ok {
			return o
		}
		adapterCode = &r
	}
	touched := v.Parsed.ReplaceGrantIDs
	if v.Parsed.Kind == byo.KindPermitRevoke {
		touched = v.Parsed.GrantIDs
	}
	if b.beforeProposalCommit != nil {
		b.beforeProposalCommit()
	}
	err = b.core.st.CommitProposalChecked(rec, b.proposals, func(c store.ProposalContext) error {
		if o, ok := b.standing(req, p, c.Vault, c.Grants, touched, now); !ok {
			return outcomeError{o}
		}
		return nil
	})
	var oe outcomeError
	switch {
	case errors.As(err, &oe):
		return oe.o
	case errors.Is(err, store.ErrDuplicate):
		return accepted(CodeDuplicate)
	case errors.Is(err, store.ErrStaleNonce):
		return rejected(CodeStaleNonce)
	case errors.Is(err, store.ErrProposalQuota):
		return rejected(CodeQuotaExceeded)
	case errors.Is(err, store.ErrNonceTooHigh):
		return rejected(CodeNonceTooHigh)
	case errors.Is(err, store.ErrStorageFull):
		return fromStoreError(err)
	case err != nil:
		b.logger.Error("store commit failed for a proposal")
		return retry(CodeUnavailable, unavailableRetry)
	}
	if adapterCode != nil {
		// The read matched the proposal's codehash, but it can still differ from an enabled baseline on another vault.
		if _, err := b.core.st.ObserveAdapterCode(v.Parsed.Adapter.Adapter, adapterCode.codehash, receivedAt, adapterCode.gen); err != nil {
			b.logger.Error("store commit failed for an adapter read")
		}
	}
	return accepted(CodeAccepted)
}

// checkAdapter is step 7's adapter.enable check. It returns the code's hash.
func (b *BYO) checkAdapter(ctx context.Context, vault common.Address, a *byo.AdapterEnable) (adapterRead, outcome, bool) {
	if b.code == nil {
		return adapterRead{}, rejected(byo.CodeUnknownKind), false
	}
	if b.core.st.IsVaultToken(vault, a.Adapter) {
		return adapterRead{}, rejected(byo.CodePayloadInvalid), false
	}
	if !b.core.rpc.acquire(ctx) {
		return adapterRead{}, retry(CodeRateLimited, verifyBusyWait), false
	}
	defer b.core.rpc.release()
	gen := b.core.st.AdapterGeneration(a.Adapter)
	cctx, cancel := context.WithTimeout(ctx, b.core.cfg.ChainTimeout)
	defer cancel()
	code, err := b.code.CodeAt(cctx, a.Adapter, nil)
	switch {
	case err != nil:
		return adapterRead{}, retry(CodeUnavailable, unavailableRetry), false
	case len(code) == 0:
		return adapterRead{}, rejected(CodeAdapterNoCode), false
	}
	h := crypto.Keccak256Hash(code)
	if h != a.Codehash {
		return adapterRead{}, rejected(CodeAdapterCodehashMismatch), false
	}
	return adapterRead{h, gen}, outcome{}, true
}

// adapterRead is the ingest's code read: the hash, and the adapter generation taken before the read.
type adapterRead struct {
	codehash common.Hash
	gen      uint64
}

// standing is steps 4 and 8: the proposer's standing from vault (nil when not indexed) and the operator's grants in
// creation order. touched are the grants the proposal revokes or replaces, nil before the payload is parsed.
func (b *BYO) standing(req byo.ProposalRequest, p byo.Proposal, vault *store.Vault, grants []store.GrantView,
	touched []*big.Int, now uint64) (outcome, bool) {
	if vault == nil {
		return rejected(CodeUnknownVault), false
	}
	if p.Operator == vault.Owner || p.Operator == vault.Address || p.Proposer == vault.Owner || p.Proposer == vault.Address {
		return rejected(CodeOperatorMismatch), false
	}
	grace := uint64(b.proposalGrace / time.Second)
	// A grant gives standing while it is unrevoked and unexpired, or unrevoked and expired at most grace ago.
	reachable := func(g store.GrantView) bool { return !g.Revoked && (g.Expiry > now || now-g.Expiry <= grace) }
	standing := false
	byID := map[string]store.GrantView{}
	for _, g := range grants {
		byID[g.GrantID] = g
		standing = standing || (!g.Revoked && g.Expiry > now)
	}
	// With no live grant, only the operator's newest grant can give grace: once the owner revokes it, an older grant
	// that merely expired gives no standing.
	if !standing && len(grants) > 0 {
		standing = reachable(grants[len(grants)-1])
	}
	if !standing {
		return rejected(CodeOperatorMismatch), false
	}
	if p.Proposer != p.Operator {
		// The embedded authorization must be exactly the grant's current one, unexpired at receipt: a superseded
		// lower-nonce authorization with a longer expiry, or a replaced or revoked reporter, cannot propose.
		if req.Authorization == nil {
			return rejected(report.CodeReporterNotAuthorized), false
		}
		a, err := req.Authorization.Authorization.Parse()
		if err != nil {
			return rejected(report.CodeReporterNotAuthorized), false
		}
		g, found := byID[a.GrantID.String()]
		if !found || !reachable(g) || !exactCurrent(g, *req.Authorization, p.Proposer, now) {
			return rejected(report.CodeReporterNotAuthorized), false
		}
	}
	for _, id := range touched {
		g, found := byID[id.String()]
		if !found {
			return rejected(CodeOperatorMismatch), false
		}
		if g.Revoked {
			return rejected(CodeGrantRevoked), false
		}
	}
	return outcome{}, true
}

// exactCurrent reports whether ar is exactly the grant's stored current authorization, naming reporter, and not
// expired at now.
func exactCurrent(g store.GrantView, ar report.AuthorizationRequest, reporter common.Address, now uint64) bool {
	cur := g.CurrentAuthorization
	if cur == nil || cur.ChainID != ar.ChainID || cur.Authorization != ar.Authorization || cur.Signature != ar.Signature {
		return false
	}
	a, err := cur.Authorization.Parse()
	return err == nil && !a.IsRevocation() && a.Reporter == reporter && a.ExpiresAt > now
}

// fromBYOError maps a byo verification error to its code; byo and the house ingest share the code names.
func fromBYOError(err error) outcome {
	if code := byo.CodeOf(err); code != "" {
		if code == byo.CodeChainMismatch {
			return rejected(CodeUnsupportedChain)
		}
		return rejected(code)
	}
	return fromError(err)
}
