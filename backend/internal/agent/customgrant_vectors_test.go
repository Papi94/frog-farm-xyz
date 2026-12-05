package agent_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
)

// TestCustomGrantVectors: schemas/byo/custom-grant-vectors.json, which the browser's grant review also runs
// (apps/web/src/lib/byo/customGrantVectors.test.ts), verifies here, and frogfarm-agent's own encoders produce its
// payloads byte for byte: byo.MarshalAdapterEnable (propose_adapter) and agent.ProposalPayload (propose_permission
// permit.grant). Each grant is the operator's own, names the request's adapter and one of its pairs, and its route
// hash is keccak256 of one of the request's route vectors, which is what the review matches.
func TestCustomGrantVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(agenttest.RepoPath("schemas"), "byo", "custom-grant-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		ChainID     uint64 `json:"chainId"`
		Operator    string `json:"operator"`
		OperatorKey string `json:"operatorKeyDerivation"`
		Code        string `json:"code"`
		Codehash    string `json:"codehash"`
		Cases       []struct {
			Name, Kind, Digest, Payload, BundleJSON string
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	key, err := crypto.ToECDSA(crypto.Keccak256([]byte(doc.OperatorKey)))
	if err != nil || crypto.PubkeyToAddress(key.PublicKey) != common.HexToAddress(doc.Operator) {
		t.Fatalf("operator key derivation: %v", err)
	}
	if crypto.Keccak256Hash(common.FromHex(doc.Code)).Hex() != doc.Codehash {
		t.Fatal("codehash is not keccak256 of code")
	}
	var enable *byo.AdapterEnable
	grants := 0
	for _, c := range doc.Cases {
		v, err := byo.VerifyProposalRequest([]byte(c.BundleJSON), doc.ChainID)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		if v.Proposal.Digest(doc.ChainID).Hex() != c.Digest || string(v.Payload) != c.Payload || v.Proposal.Kind != c.Kind {
			t.Fatalf("%s: digest, payload or kind differs", c.Name)
		}
		if v.Proposal.Proposer != common.HexToAddress(doc.Operator) || v.Proposal.Operator != v.Proposal.Proposer {
			t.Fatalf("%s: not signed by the operator as operator", c.Name)
		}
		switch c.Kind {
		case byo.KindAdapterEnable:
			got, err := byo.MarshalAdapterEnable(*v.Parsed.Adapter)
			if err != nil || string(got) != c.Payload {
				t.Fatalf("propose_adapter's encoder gives %s (%v)", got, err)
			}
			enable = v.Parsed.Adapter
			if enable.Codehash.Hex() != doc.Codehash {
				t.Fatal("adapter.enable codehash differs")
			}
		case byo.KindPermitGrant:
			grants++
			got, err := agent.ProposalPayload(byo.KindPermitGrant, nil, v.Parsed.Grant, nil)
			if err != nil || string(got) != c.Payload {
				t.Fatalf("%s: propose_permission's encoder gives %s (%v)", c.Name, got, err)
			}
			g := v.Parsed.Grant
			if enable == nil || g.Adapter != enable.Adapter ||
				!slices.Contains(enable.Pairs, byo.AdapterPair{TokenIn: g.TokenIn, TokenOut: g.TokenOut}) || len(g.RouteHashes) != 1 {
				t.Fatalf("%s: grant does not match the adapter.enable request", c.Name)
			}
			if !slices.ContainsFunc(enable.RouteVectors, func(r []byte) bool { return crypto.Keccak256Hash(r) == g.RouteHashes[0] }) {
				t.Fatalf("%s: route hash is not keccak256 of a request vector", c.Name)
			}
			ids, tokens, adapters := byo.StateInputs(v.Parsed)
			if len(ids) != 0 || !slices.Equal(tokens, []common.Address{g.TokenIn, g.TokenOut}) ||
				!slices.Equal(adapters, []common.Address{g.Adapter}) {
				t.Fatalf("%s: state inputs %v %v %v", c.Name, ids, tokens, adapters)
			}
		default:
			t.Fatalf("%s: unexpected kind %s", c.Name, c.Kind)
		}
	}
	if enable == nil || grants != 2 {
		t.Fatalf("want one adapter.enable and two permit.grant, got %d grants", grants)
	}
}
