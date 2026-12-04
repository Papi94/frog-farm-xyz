package ingest

import (
	"context"
	"errors"
	"time"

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

// proposal serves POST /v1/byo/proposals with the BYO check order, refusing a stranger before its first lookup in
// anything but the follower store, and never calling the chain. Before it runs, the body size, the content type, the
// proposal bucket, and the global bucket are checked (serveLimited). Then:
//
//  1. strict decoding (byo.DecodeProposalRequest) and the chain ID;
//  2. byo verification: formats, kind, zero playbookHash, nonce >= 1, issuedAt < expiresAt <= issuedAt + 72 h,
//     payloadHash, the kind's payload schema and rules, the proposer's signature, and for a reporter proposer the
//     embedded operator-signed ReporterAuthorization naming it;
//  3. a house operator as operator or proposer is refused (operator-mismatch); then the clock (clock-skew, expired);
//  4. the follower store: the vault is indexed; the operator is not its owner or the vault, and holds an indexed
//     grant on it that is unrevoked and unexpired, or else its newest grant is unrevoked and expired at most
//     ProposalGrantGrace ago; a reporter proposer is the stored
//     current reporter of the live grant its authorization names; every grant the proposal revokes or replaces is
//     the operator's and not revoked;
//  5. the per-signer bucket, keyed by the proposer;
//  6. the durable append under the store lock: a resubmission is a duplicate, an older nonce is stale-nonce, and
//     the quotas hold.
func (b *BYO) proposal(_ context.Context, body []byte) outcome {
	req, err := byo.DecodeProposalRequest(body)
	if err != nil {
		return fromBYOError(err)
	}
	if req.ChainID != b.core.cfg.ChainID {
		return rejected(CodeUnsupportedChain)
	}
	vp, err := req.Verify(b.core.cfg.ChainID)
	if err != nil {
		return fromBYOError(err)
	}
	p := vp.Proposal
	if b.house[p.Operator] || b.house[p.Proposer] {
		return rejected(CodeOperatorMismatch)
	}
	now := b.now()
	if err := vp.CheckTime(now); err != nil {
		return fromBYOError(err)
	}
	if o, ok := b.proposerStanding(vp, now); !ok {
		return o
	}
	if o, ok := b.allowSigner(p.Proposer); !ok {
		return o
	}
	rec := store.ProposalRecord{Request: req, ReceivedAt: b.core.cfg.Now().Unix()}
	err = b.core.st.CommitProposal(rec, b.proposals)
	switch {
	case errors.Is(err, store.ErrDuplicate):
		return accepted(CodeDuplicate)
	case errors.Is(err, store.ErrStaleNonce):
		return rejected(CodeStaleNonce)
	case errors.Is(err, store.ErrProposalQuota):
		return rejected(CodeQuotaExceeded)
	case errors.Is(err, store.ErrNonceTooHigh):
		return rejected(CodeNonceTooHigh)
	case err != nil:
		b.logger.Error("store commit failed for a proposal")
		return retry(CodeUnavailable, unavailableRetry)
	}
	return accepted(CodeAccepted)
}

// proposerStanding is step 4, from the follower store only.
func (b *BYO) proposerStanding(vp byo.VerifiedProposal, now uint64) (outcome, bool) {
	p := vp.Proposal
	vi, ok := b.core.st.Vault(p.Vault)
	if !ok {
		return rejected(CodeUnknownVault), false
	}
	if p.Operator == vi.Owner || p.Operator == vi.Address || p.Proposer == vi.Owner || p.Proposer == vi.Address {
		return rejected(CodeOperatorMismatch), false
	}
	grants, _ := b.core.st.OperatorGrants(p.Vault, p.Operator)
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
		// byo verification checked the embedded authorization; the indexer also requires that it is still the
		// grant's current one, so a reporter the operator has replaced or revoked cannot propose.
		g, found := byID[vp.Authorization.Authorization.GrantID.String()]
		if !found || !reachable(g) || !currentReporter(g, p.Proposer) {
			return rejected(report.CodeReporterNotAuthorized), false
		}
	}
	touched := vp.Parsed.ReplaceGrantIDs
	if vp.Parsed.Kind == byo.KindPermitRevoke {
		touched = vp.Parsed.GrantIDs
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
