package ingest_test

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

var (
	testAdapter  = common.HexToAddress("0xada0000000000000000000000000000000000001")
	emptyAdapter = common.HexToAddress("0xada0000000000000000000000000000000000002")
	vaultToken   = common.HexToAddress("0x600d000000000000000000000000000000000001")
)

// newAdapterEnv is a BYO env whose listener reads adapter code from a FakeCode: testAdapter has the vectors' runtime
// code, emptyAdapter none, and the vault has tUSDC set as a token.
func newAdapterEnv(t *testing.T, cfg ingest.BYOConfig) (*byoEnv, *indexertest.FakeCode) {
	t.Helper()
	code := indexertest.NewFakeCode()
	code.Set(testAdapter, indexertest.AdapterRuntime)
	code.Set(vaultToken, []byte{0x60, 0x01})
	cfg.Code = code
	e := newBYOEnv(t, cfg)
	if err := e.st.CommitChain(store.ChainBatch{From: 2, To: 2, ToHash: indexertest.BlockHash(2), Logs: []store.RawLog{
		indexertest.TokenSet(t, indexertest.VectorVault, vaultToken, common.HexToAddress("0xfeed000000000000000000000000000000000001"),
			indexertest.At{Block: 2, Time: issuedAt0 - 50}),
	}}, true); err != nil {
		t.Fatal(err)
	}
	return e, code
}

func (e *byoEnv) adapterSpec(adapter common.Address) byo.AdapterEnable {
	return indexertest.AdapterSpec(e.cfg.ChainID, indexertest.VectorVault, adapter, indexertest.AdapterRuntime)
}

// rawAdapterProposal signs an adapter.enable over payload bytes as the operator, skipping SignProposal's checks.
func (e *byoEnv) rawAdapterProposal(nonce uint64, payload []byte) []byte {
	now := uint64(e.clock().Unix())
	op := devAddress(e.t, byoOperator)
	return rawProposal(e.t, e.cfg.ChainID, byo.Proposal{
		Vault: indexertest.VectorVault, Operator: op, Proposer: op, Nonce: nonce, IssuedAt: now, ExpiresAt: now + 3600,
		Kind: byo.KindAdapterEnable,
	}, payload, devKey(e.t, byoOperator))
}

// TestBYOAdapterProposalAccepted: the operator, never its reporter, can propose an adapter with deployed code; the
// stored proposal serves its codehash watch as ok from the ingest's own read; it counts toward the quotas like any
// proposal.
func TestBYOAdapterProposalAccepted(t *testing.T) {
	cfg := defaultBYOConfig()
	cfg.Proposals.OpenPerAgent = 2
	e, code := newAdapterEnv(t, cfg)
	spec := e.adapterSpec(testAdapter)
	body := e.proposal(byoProp{nonce: 1, payload: indexertest.AdapterPayload(t, spec)})
	e.expect(ingest.PathBYOProposals, body, ingest.CodeAccepted, 200)
	if code.Calls() != 1 {
		t.Fatalf("%d code reads, want 1", code.Calls())
	}
	e.expect(ingest.PathBYOProposals, body, ingest.CodeDuplicate, 200)
	if code.Calls() != 1 {
		t.Fatalf("a duplicate read the code again")
	}

	// A reporter speaks only for its own grant: even with the operator's current authorization it cannot ask for a
	// vault-level adapter, and the refusal costs no code read.
	e.expect(ingest.PathBYOAuthorizations, e.ownAuthorization(1), ingest.CodeAccepted, 200)
	// byo.SignProposal refuses to build it, so sign it by hand and attach the reporter's authorization.
	authorized := e.signProposal(byoProp{proposer: byoReporter, nonce: 2, payload: revoke(t, 1)})
	now := uint64(e.clock().Unix())
	var byReporter byo.ProposalRequest
	if err := json.Unmarshal(rawProposal(t, e.cfg.ChainID, byo.Proposal{
		Vault: indexertest.VectorVault, Operator: devAddress(t, byoOperator), Proposer: devAddress(t, byoReporter), Nonce: 2,
		IssuedAt: now, ExpiresAt: now + 3600, Kind: byo.KindAdapterEnable,
	}, indexertest.AdapterPayload(t, spec), devKey(t, byoReporter)), &byReporter); err != nil {
		t.Fatal(err)
	}
	byReporter.Authorization = authorized.Authorization
	e.expect(ingest.PathBYOProposals, mustJSON(t, byReporter), report.CodeReporterNotAuthorized, 403)
	if code.Calls() != 1 {
		t.Fatalf("the reporter's request read the code")
	}
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 2, payload: indexertest.AdapterPayload(t, spec)}), ingest.CodeAccepted, 200)

	page, _, err := e.st.Proposals(indexertest.VectorVault, false, uint64(e.clock().Unix()), "", 50)
	if err != nil || len(page.Items) != 2 {
		t.Fatalf("stored page %+v, %v", page, err)
	}
	for _, it := range page.Items {
		w := it.AdapterWatch
		if it.Kind != byo.KindAdapterEnable || w == nil || w.Status != store.AdapterOK || *w.Codehash != spec.Codehash ||
			*w.ObservedCodehash != spec.Codehash || len(it.GrantIDs) != 0 {
			t.Fatalf("item %+v watch %+v", it, w)
		}
	}
	// The newer adapter.enable supersedes the older one.
	if page.Items[1].Status != store.ProposalSuperseded {
		t.Fatalf("older adapter.enable status %s, want superseded", page.Items[1].Status)
	}
	// Quotas apply: with the open adapter.enable, one more proposal fills OpenPerAgent = 2.
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 3, payload: revoke(t, 1)}), ingest.CodeAccepted, 200)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{nonce: 4, payload: defaultGrantPayload(t)}), ingest.CodeQuotaExceeded, 429)
}

// TestBYOAdapterProposalRefusals: each refusal has its code; the code is read only for a verified, well-formed
// adapter.enable within its buckets.
func TestBYOAdapterProposalRefusals(t *testing.T) {
	e, code := newAdapterEnv(t, defaultBYOConfig())
	good := e.adapterSpec(testAdapter)

	tampered := e.signProposal(byoProp{payload: indexertest.AdapterPayload(t, good)})
	tampered.Proposal.Nonce = "2"

	wrongVault := good
	wrongVault.Vault = ownedVault
	wrongChain := good
	wrongChain.ChainID = 296
	isVault := good
	isVault.Adapter = indexertest.VectorVault
	longPurpose := good
	longPurpose.Purpose = strings.Repeat("a", 141)
	payloadOf := func(a byo.AdapterEnable, purpose string) []byte {
		// Bypasses MarshalAdapterEnable's checks: the purpose is written as given.
		ok := good
		ok.Purpose = "PURPOSE"
		b := strings.Replace(string(indexertest.AdapterPayload(t, ok)), `"PURPOSE"`, `"`+purpose+`"`, 1)
		b = strings.Replace(b, strings.ToLower(good.Vault.Hex()), strings.ToLower(a.Vault.Hex()), 1)
		b = strings.Replace(b, `"chainId":`+itoa(good.ChainID), `"chainId":`+itoa(a.ChainID), 1)
		b = strings.Replace(b, `"adapter":"`+strings.ToLower(good.Adapter.Hex()), `"adapter":"`+strings.ToLower(a.Adapter.Hex()), 1)
		return []byte(b)
	}
	noCode := e.adapterSpec(emptyAdapter)
	otherCode := good
	otherCode.Codehash = common.HexToHash("0x1111111111111111111111111111111111111111111111111111111111111111")
	token := e.adapterSpec(vaultToken)
	token.Pairs = []byo.AdapterPair{{TokenIn: common.HexToAddress("0x9a65000000000000000000000000000000000002"),
		TokenOut: common.HexToAddress("0x9a65000000000000000000000000000000000003")}}

	before := []struct {
		name string
		body []byte
		code string
		http int
	}{
		{"bad signature", mustJSON(t, tampered), report.CodeSignerMismatch, 403},
		{"wrong vault in payload", e.rawAdapterProposal(1, payloadOf(wrongVault, good.Purpose)), report.CodePayloadInvalid, 400},
		{"wrong chain in payload", e.rawAdapterProposal(1, payloadOf(wrongChain, good.Purpose)), report.CodePayloadInvalid, 400},
		{"adapter is the vault", e.rawAdapterProposal(1, payloadOf(isVault, good.Purpose)), report.CodePayloadInvalid, 400},
		{"oversized purpose", e.rawAdapterProposal(1, payloadOf(good, longPurpose.Purpose)), report.CodePayloadInvalid, 400},
		{"markup purpose", e.rawAdapterProposal(1, payloadOf(good, "<script>")), report.CodePayloadInvalid, 400},
		{"adapter is a vault token", e.rawAdapterProposal(1, indexertest.AdapterPayload(t, token)), report.CodePayloadInvalid, 400},
		{"stranger operator", e.proposal(byoProp{operator: byoStranger, payload: indexertest.AdapterPayload(t, good)}), ingest.CodeOperatorMismatch, 403},
	}
	for _, c := range before {
		t.Run(c.name, func(t *testing.T) { e.expect(ingest.PathBYOProposals, c.body, c.code, c.http) })
	}
	if code.Calls() != 0 {
		t.Fatalf("refusals before the code check made %d code reads", code.Calls())
	}
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{payload: indexertest.AdapterPayload(t, noCode)}),
		ingest.CodeAdapterNoCode, 400)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{payload: indexertest.AdapterPayload(t, otherCode)}),
		ingest.CodeAdapterCodehashMismatch, 400)
	code.SetErr(errors.New("node down"))
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{payload: indexertest.AdapterPayload(t, good)}),
		ingest.CodeUnavailable, 503)
	if n, _, _ := e.st.Proposals(indexertest.VectorVault, false, uint64(e.clock().Unix()), "", 50); len(n.Items) != 0 {
		t.Fatalf("a refused proposal was stored: %+v", n.Items)
	}
	code.SetErr(nil)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{payload: indexertest.AdapterPayload(t, good)}), ingest.CodeAccepted, 200)
}

// TestBYOAdapterProposalNeedsCodeReader: a listener without a code reader cannot check adapter.enable and refuses it.
func TestBYOAdapterProposalNeedsCodeReader(t *testing.T) {
	e := newBYOEnv(t, defaultBYOConfig())
	spec := indexertest.AdapterSpec(e.cfg.ChainID, indexertest.VectorVault, testAdapter, indexertest.AdapterRuntime)
	e.expect(ingest.PathBYOProposals, e.proposal(byoProp{payload: indexertest.AdapterPayload(t, spec)}), byo.CodeUnknownKind, 400)
}

func itoa(v uint64) string { return strconv.FormatUint(v, 10) }
