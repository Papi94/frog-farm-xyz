package ingest_test

import (
	"crypto/ecdsa"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

var (
	proposalSchemaOnce sync.Once
	proposalSchema     *jsonschema.Schema
)

func proposalResponseSchema(t *testing.T) *jsonschema.Schema {
	proposalSchemaOnce.Do(func() {
		proposalSchema = compileSchema(t, "byo/proposal-response.v1.schema.json")
	})
	return proposalSchema
}

// byoProp describes a proposal for the BYO env, signed at the env's clock unless issuedAt is set.
type byoProp struct {
	vault              common.Address
	operator, proposer int
	authGrant          int64
	nonce              uint64
	payload            []byte
	issuedAt           uint64
	lifetime           uint64
	chainID            uint64
}

func (e *byoEnv) signProposal(p byoProp) byo.ProposalRequest {
	e.t.Helper()
	if p.vault == (common.Address{}) {
		p.vault = indexertest.VectorVault
	}
	if p.operator == 0 {
		p.operator = byoOperator
	}
	if p.proposer == 0 {
		p.proposer = p.operator
	}
	if p.authGrant == 0 {
		p.authGrant = 1
	}
	if p.nonce == 0 {
		p.nonce = 1
	}
	if p.issuedAt == 0 {
		p.issuedAt = uint64(e.clock().Unix())
	}
	if p.lifetime == 0 {
		p.lifetime = 24 * 3600
	}
	if p.chainID == 0 {
		p.chainID = e.cfg.ChainID
	}
	return indexertest.SignProposalWith(e.t, p.chainID, indexertest.ProposalSpec{
		Vault: p.vault, Operator: devAddress(e.t, p.operator), Nonce: p.nonce,
		IssuedAt: p.issuedAt, ExpiresAt: p.issuedAt + p.lifetime, Payload: p.payload,
	}, devKey(e.t, p.proposer), devKey(e.t, p.operator), p.authGrant)
}

func (e *byoEnv) proposal(p byoProp) []byte { return mustJSON(e.t, e.signProposal(p)) }

// rawProposal signs a proposal over arbitrary payload bytes, bypassing byo.SignProposal's own verification.
func rawProposal(t *testing.T, chainID uint64, p byo.Proposal, payload []byte, key *ecdsa.PrivateKey) []byte {
	t.Helper()
	p.PayloadHash = byo.PayloadHash(payload)
	d := p.Digest(chainID)
	sig, err := crypto.Sign(d[:], key)
	if err != nil {
		t.Fatal(err)
	}
	sig[64] += 27
	var s report.Signature
	copy(s[:], sig)
	return mustJSON(t, byo.ProposalRequest{
		SchemaVersion: byo.SchemaVersion, ChainID: chainID, Proposal: p.Message(),
		PayloadBase64: b64(payload), Signature: s.Hex(),
	})
}

func revoke(t *testing.T, ids ...int64) []byte { return indexertest.RevokePayload(t, ids...) }

func defaultGrantPayload(t *testing.T) []byte {
	return indexertest.GrantPayload(t, indexertest.DefaultGrantSpec(issuedAt0+30*86400))
}

// TestBYOProposalAccepted: the operator and its current reporter can propose; a resubmission is a duplicate; an
// older nonce is stale; and the proposal is stored for the read API.
func TestBYOProposalAccepted(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	body := e.proposal(byoProp{nonce: 1, payload: revoke(t, 1)})
	e.expect(ingest.PathBYOProposals, body, ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOProposals, body, ingest.CodeDuplicate, 200)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 1, payload: defaultGrantPayload(t)}), ingest.CodeStaleNonce, 409)

	// The reporter proposes once the operator's authorization naming it is stored. Storing that authorization is
	// the only RPC call in this test.
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	calls := e.rpcCalls()
	byReporter := e.proposal(byoProp{proposer: byoReporter, nonce: 2, payload: indexertest.ChangePayload(t, []int64{1},
		indexertest.DefaultGrantSpec(issuedAt0+30*86400))})
	e.expect(ingest.PathBYOProposals, byReporter, ingest.CodeAccepted, 200)
	if got := e.rpcCalls(); got != calls {
		t.Fatalf("proposals made %d RPC calls, want 0", got-calls)
	}
	page, _, err := e.st.Proposals(indexertest.VectorVault, true, uint64(e.clock().Unix()), "", 50)
	if err != nil || len(page.Items) != 2 || page.Items[0].ProposerRole != "reporter" || page.Items[1].Kind != byo.KindPermitRevoke {
		t.Fatalf("stored page %+v, %v", page, err)
	}
}

// TestBYOProposalRefusals: every refusal comes before any RPC call, with the documented code and HTTP status.
func TestBYOProposalRefusals(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	calls := e.rpcCalls()
	now := uint64(e.clock().Unix())

	// A proposal changed after signing recovers to someone else.
	tampered := e.signProposal(byoProp{payload: revoke(t, 1)})
	tampered.Proposal.Nonce = "2"
	// A reporter whose authorization verifies but is not the grant's current one (account 3, not account 2).
	replacedReporter := e.signProposal(byoProp{proposer: byoStranger, payload: revoke(t, 1)})
	// A reporter proposer must carry the operator's authorization.
	noAuth := e.signProposal(byoProp{proposer: byoReporter, payload: revoke(t, 1)})
	noAuth.Authorization = nil
	op := devAddress(t, byoOperator)
	badPayload := rawProposal(t, e.cfg.ChainID, byo.Proposal{
		Vault: indexertest.VectorVault, Operator: op, Proposer: op, Nonce: 1, IssuedAt: now, ExpiresAt: now + 3600,
		Kind: byo.KindPermitRevoke,
	}, []byte(`{"schemaVersion":"1","kind":"permit.revoke","grantIds":[]}`), devKey(t, byoOperator))
	tooLong := rawProposal(t, e.cfg.ChainID, byo.Proposal{
		Vault: indexertest.VectorVault, Operator: op, Proposer: op, Nonce: 1, IssuedAt: now, ExpiresAt: now + 73*3600,
		Kind: byo.KindPermitRevoke,
	}, revoke(t, 1), devKey(t, byoOperator))

	cases := []struct {
		name string
		body []byte
		code string
		http int
	}{
		{"not JSON", []byte(`{`), report.CodeMalformed, 400},
		{"unknown member", []byte(`{"schemaVersion":"1","extra":1}`), report.CodeMalformed, 400},
		{"another chain", e.proposal(byoProp{chainID: 296, payload: revoke(t, 1)}), ingest.CodeUnsupportedChain, 400},
		{"tampered after signing", mustJSON(t, tampered), report.CodeSignerMismatch, 403},
		{"payload fails its schema", badPayload, report.CodePayloadInvalid, 400},
		{"lifetime over 72 h", tooLong, byo.CodeBadExpiry, 400},
		{"reporter without authorization", mustJSON(t, noAuth), report.CodeReporterNotAuthorized, 403},
		{"reporter not current", mustJSON(t, replacedReporter), report.CodeReporterNotAuthorized, 403},
		{"stranger operator", e.proposal(byoProp{operator: byoStranger, payload: revoke(t, 1)}), ingest.CodeOperatorMismatch, 403},
		{"house operator", e.proposal(byoProp{operator: byoHouse, payload: revoke(t, 2)}), ingest.CodeOperatorMismatch, 403},
		{"vault owner as operator", e.proposal(byoProp{vault: ownedVault, operator: byoOwner, payload: revoke(t, 1)}), ingest.CodeOperatorMismatch, 403},
		{"unknown vault", e.proposal(byoProp{vault: common.HexToAddress("0x1234"), payload: revoke(t, 1)}), ingest.CodeUnknownVault, 404},
		{"revokes another operator's grant", e.proposal(byoProp{payload: revoke(t, 2)}), ingest.CodeOperatorMismatch, 403},
		{"replaces an unknown grant", e.proposal(byoProp{payload: indexertest.ChangePayload(t, []int64{99},
			indexertest.DefaultGrantSpec(issuedAt0+86400))}), ingest.CodeOperatorMismatch, 403},
		{"expired", e.proposal(byoProp{issuedAt: now - 7200, lifetime: 3600, payload: revoke(t, 1)}), byo.CodeExpired, 400},
		{"issued in the future", e.proposal(byoProp{issuedAt: now + 3600, payload: revoke(t, 1)}), ingest.CodeClockSkew, 400},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) { e.expect(ingest.PathBYOProposals, c.body, c.code, c.http) })
	}
	if got := e.rpcCalls(); got != calls {
		t.Fatalf("refusals made %d RPC calls, want 0", got-calls)
	}
	if n, _, _ := e.st.Proposals(indexertest.VectorVault, false, now, "", 50); len(n.Items) != 0 {
		t.Fatalf("a refused proposal was stored: %+v", n.Items)
	}
}

// TestBYOProposalGrantStanding: a revoked grant cannot be revoked or replaced again, and an operator whose only grant
// expired can still propose for exactly the configured grace, then not.
func TestBYOProposalGrantStanding(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	op := devAddress(t, byoOperator)
	at := func(i uint) indexertest.At { return indexertest.At{Block: 2, Time: issuedAt0 - 50, Index: i} }
	logs := indexertest.GrantCreatedSpec(t, indexertest.VectorVault, 3, op, indexertest.DefaultGrantSpec(issuedAt0+3600), at(0))
	logs = append(logs, indexertest.GrantRevoked(indexertest.VectorVault, 1, at(2)))
	if err := e.st.CommitChain(store.ChainBatch{From: 2, To: 2, ToHash: indexertest.BlockHash(2), Logs: logs}, true); err != nil {
		t.Fatal(err)
	}
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 1, payload: revoke(t, 1)}), ingest.CodeGrantRevoked, 403)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 1, payload: revoke(t, 3)}), ingest.CodeAccepted, 200)

	// Grant 3 expires at issuedAt0 + 1 h. Exactly the default grace of 7 days later the operator can still propose;
	// one second later it cannot.
	e.advance(time.Hour + ingest.DefaultProposalGrantGrace)
	renew := indexertest.ChangePayload(t, []int64{3}, indexertest.DefaultGrantSpec(issuedAt0+30*86400))
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 2, payload: renew}), ingest.CodeAccepted, 200)
	e.advance(time.Second)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 3, payload: renew}), ingest.CodeOperatorMismatch, 403)
}

// TestBYOProposalStandingEndsWithNewestRevoked: with no live grant, the grace comes only from the operator's newest
// grant. Once the owner revokes it, an older grant that merely expired gives no standing.
func TestBYOProposalStandingEndsWithNewestRevoked(t *testing.T) {
	for _, revoked := range []bool{false, true} {
		e := newBYOEnv(t, defaultBYOConfig())
		op := devAddress(t, byoOperator)
		at := func(i uint) indexertest.At { return indexertest.At{Block: 2, Time: issuedAt0 - 50, Index: i} }
		logs := indexertest.GrantCreatedSpec(t, indexertest.VectorVault, 3, op, indexertest.DefaultGrantSpec(issuedAt0+3600), at(0))
		if revoked {
			logs = append(logs, indexertest.GrantRevoked(indexertest.VectorVault, 3, at(2)))
		}
		if err := e.st.CommitChain(store.ChainBatch{From: 2, To: 2, ToHash: indexertest.BlockHash(2), Logs: logs}, true); err != nil {
			t.Fatal(err)
		}
		// Two days on, grant 1 (expiry about issuedAt0 + 1 day) and grant 3 (issuedAt0 + 1 h) have both expired
		// within the grace.
		e.advance(48 * time.Hour)
		want, status := ingest.CodeAccepted, 200
		if revoked {
			want, status = ingest.CodeOperatorMismatch, 403
		}
		e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 1, payload: defaultGrantPayload(t)}), want, status)
	}
}

// TestBYOProposalQuotaAndSupersede: quotas answer 429 quota-exceeded; a newer nonce of the same kind replaces the
// open one without counting twice.
func TestBYOProposalQuotaAndSupersede(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.Proposals = store.ProposalLimits{OpenPerAgent: 1, OpenPerVault: 20, DailyPerAgent: 3}
	e := newBYOEnv(t, cfg)
	first := e.signProposal(byoProp{nonce: 1, payload: defaultGrantPayload(t)})
	e.expect(ingest.PathBYOProposals, mustJSON(t, first), ingest.CodeAccepted, 200)
	r := e.post(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 2, payload: revoke(t, 1)}))
	if r.Status != "rejected" || r.Code != ingest.CodeQuotaExceeded || r.http != http.StatusTooManyRequests {
		t.Fatalf("second open proposal: %+v", r)
	}
	second := e.signProposal(byoProp{nonce: 2, payload: defaultGrantPayload(t)})
	e.expect(ingest.PathBYOProposals, mustJSON(t, second), ingest.CodeAccepted, 200)
	now := uint64(e.clock().Unix())
	firstID := digestOf(t, first)
	if s, _ := e.st.ProposalStatus(firstID, now); s != store.ProposalSuperseded {
		t.Fatalf("first proposal is %q, want superseded", s)
	}
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 3, payload: defaultGrantPayload(t)}), ingest.CodeAccepted, 200)
	// The fourth in a day is over the daily quota, even though it would supersede.
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 4, payload: defaultGrantPayload(t)}), ingest.CodeQuotaExceeded, 429)
}

func digestOf(t *testing.T, req byo.ProposalRequest) common.Hash {
	t.Helper()
	p, err := req.Proposal.Parse()
	if err != nil {
		t.Fatal(err)
	}
	return p.Digest(req.ChainID)
}

// TestBYOProposalSignerLimit: the per-signer bucket is keyed by the proposer.
func TestBYOProposalSignerLimit(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.SignerPerMinute, cfg.SignerBurst = 1, 1
	e := newBYOEnv(t, cfg)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 1, payload: revoke(t, 1)}), ingest.CodeAccepted, 200)
	r := e.post(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 2, payload: defaultGrantPayload(t)}))
	if r.Code != ingest.CodeRateLimited || r.http != 429 || r.RetryAfter < 1 {
		t.Fatalf("second proposal within a minute: %+v", r)
	}
}

// TestBYOProposalNonceTooHigh: a nonce more than a day above the clock is refused, so one proposal cannot block the
// operator's later ones for good.
func TestBYOProposalNonceTooHigh(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	now := uint64(e.clock().Unix())
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: ^uint64(0), payload: revoke(t, 1)}), ingest.CodeNonceTooHigh, 400)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: now + store.MaxNonceLead + 1, payload: revoke(t, 1)}), ingest.CodeNonceTooHigh, 400)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: now, payload: revoke(t, 1)}), ingest.CodeAccepted, 200)
}

// TestBYOProposalBucket: proposals have their own route bucket. A verified proposal is not charged to it, junk is,
// and once junk drains it every proposal is refused with 429 before decoding, while the other routes still serve.
func TestBYOProposalBucket(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.ProposalPerMinute, cfg.ProposalBurst = 1, 1
	cfg.GlobalPerMinute, cfg.GlobalBurst = 3, 3
	cfg.MaxSigners = ingest.MinBYOSigners(cfg.SignerPerMinute, cfg.SignerBurst, cfg.GlobalPerMinute, cfg.GlobalBurst)
	e := newBYOEnv(t, cfg)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 1, payload: revoke(t, 1)}), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 2, payload: defaultGrantPayload(t)}), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOProposals, []byte(`{}`), report.CodeMalformed, 400)
	for range 5 {
		e.expect(ingest.PathBYOProposals, []byte(`{}`), ingest.CodeRateLimited, 429)
	}
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 3, payload: revoke(t, 1)}), ingest.CodeRateLimited, 429)
	// The junk took no global token: the third serves an authorization.
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
}
