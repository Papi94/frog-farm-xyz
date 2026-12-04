package indexertest

import (
	"crypto/ecdsa"
	"encoding/json"
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// GrantSpec is a grant's parameters for GrantCreatedSpec and the proposal payload builders.
type GrantSpec struct {
	Adapter, TokenIn, TokenOut     common.Address
	MaxAmountPerTrade, TotalBudget int64
	Expiry                         uint64
	MaxExecutionsPerWindow         uint32
	WindowSeconds                  uint32
	RouteHashes                    []common.Hash
}

// DefaultGrantSpec is a valid grant: 100 per trade, 300 in total, 2 trades per 6 h, one route.
func DefaultGrantSpec(expiry uint64) GrantSpec {
	return GrantSpec{
		Adapter:           common.HexToAddress("0x00000000000000000000000000000000000ada97"),
		TokenIn:           common.HexToAddress("0x600d000000000000000000000000000000000001"),
		TokenOut:          common.HexToAddress("0x9a65000000000000000000000000000000000002"),
		MaxAmountPerTrade: 100, TotalBudget: 300, Expiry: expiry,
		MaxExecutionsPerWindow: 2, WindowSeconds: 21600,
		RouteHashes: []common.Hash{crypto.Keccak256Hash([]byte("route"))},
	}
}

// GrantCreatedSpec builds the GrantCreated and GrantRateLimitSet logs FrogVault.grant emits, at indexes at.Index and
// at.Index+1 of transaction at.Tx.
func GrantCreatedSpec(t testing.TB, v common.Address, id int64, operator common.Address, g GrantSpec, at At) []store.RawLog {
	t.Helper()
	routes := make([][32]byte, len(g.RouteHashes))
	for i, h := range g.RouteHashes {
		routes[i] = h
	}
	data := pack(t, "GrantCreated", g.TokenIn, g.TokenOut, big.NewInt(g.MaxAmountPerTrade), big.NewInt(g.TotalBudget),
		g.Expiry, routes)
	created := raw(v, at, []common.Hash{topic0("GrantCreated"), idTopic(id), addrTopic(operator), addrTopic(g.Adapter)}, data)
	at.Index++
	return []store.RawLog{created, GrantRateLimitSet(t, v, id, g.MaxExecutionsPerWindow, g.WindowSeconds, at)}
}

func (g GrantSpec) payload() map[string]any {
	routes := make([]string, len(g.RouteHashes))
	for i, h := range g.RouteHashes {
		routes[i] = h.Hex()
	}
	return map[string]any{
		"adapter": g.Adapter.Hex(), "tokenIn": g.TokenIn.Hex(), "tokenOut": g.TokenOut.Hex(),
		"maxAmountPerTrade": big.NewInt(g.MaxAmountPerTrade).String(), "totalBudget": big.NewInt(g.TotalBudget).String(),
		"expiry": new(big.Int).SetUint64(g.Expiry).String(), "maxExecutionsPerWindow": g.MaxExecutionsPerWindow,
		"windowSeconds": g.WindowSeconds, "routeHashes": routes,
	}
}

func ids(grantIDs []int64) []string {
	out := make([]string, len(grantIDs))
	for i, id := range grantIDs {
		out[i] = big.NewInt(id).String()
	}
	return out
}

func mustMarshal(t testing.TB, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// GrantPayload is a permit.grant payload.
func GrantPayload(t testing.TB, g GrantSpec) []byte {
	return mustMarshal(t, map[string]any{"schemaVersion": "1", "kind": byo.KindPermitGrant, "grant": g.payload()})
}

// ChangePayload is a permit.change payload.
func ChangePayload(t testing.TB, replace []int64, g GrantSpec) []byte {
	return mustMarshal(t, map[string]any{"schemaVersion": "1", "kind": byo.KindPermitChange,
		"replaceGrantIds": ids(replace), "grant": g.payload()})
}

// RevokePayload is a permit.revoke payload.
func RevokePayload(t testing.TB, grantIDs ...int64) []byte {
	return mustMarshal(t, map[string]any{"schemaVersion": "1", "kind": byo.KindPermitRevoke, "grantIds": ids(grantIDs)})
}

// ProposalSpec describes a proposal for SignProposal. Kind is read from the payload.
type ProposalSpec struct {
	Vault        common.Address
	Operator     common.Address
	Nonce        uint64
	IssuedAt     uint64
	ExpiresAt    uint64
	BasedOnBlock uint64
	Payload      []byte
}

// SignProposal signs spec with anvil account proposer. When the proposer is not the operator, operatorKey signs a
// ReporterAuthorization for grant authGrant naming the proposer, valid for a day after spec.IssuedAt.
func SignProposal(t testing.TB, chainID uint64, spec ProposalSpec, proposer int, operator int, authGrant int64) byo.ProposalRequest {
	t.Helper()
	return SignProposalWith(t, chainID, spec, DevKey(t, proposer), DevKey(t, operator), authGrant)
}

// SignProposalWith is SignProposal with explicit keys. operatorKey is used only for a reporter proposer.
func SignProposalWith(t testing.TB, chainID uint64, spec ProposalSpec, proposerKey, operatorKey *ecdsa.PrivateKey, authGrant int64) byo.ProposalRequest {
	t.Helper()
	var kind struct {
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal(spec.Payload, &kind); err != nil {
		t.Fatal(err)
	}
	proposer := crypto.PubkeyToAddress(proposerKey.PublicKey)
	p := byo.Proposal{
		Vault: spec.Vault, Operator: spec.Operator, Proposer: proposer, Nonce: spec.Nonce,
		IssuedAt: spec.IssuedAt, ExpiresAt: spec.ExpiresAt, Kind: kind.Kind, BasedOnBlock: spec.BasedOnBlock,
	}
	var auth *report.AuthorizationRequest
	if proposer != spec.Operator {
		a, err := report.SignAuthorization(chainID, report.Authorization{
			Vault: spec.Vault, GrantID: big.NewInt(authGrant), Operator: spec.Operator, Reporter: proposer,
			Nonce: 1, ExpiresAt: spec.IssuedAt + 86400,
		}, operatorKey)
		if err != nil {
			t.Fatal(err)
		}
		auth = &a
	}
	req, err := byo.SignProposal(chainID, p, spec.Payload, proposerKey, auth)
	if err != nil {
		t.Fatal(err)
	}
	return req
}
