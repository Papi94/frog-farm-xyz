package schemas

import (
	"encoding/json"
	"reflect"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/byo"
)

// TestIndexerProposalFixtures: every valid proposals.v1 fixture carries requests that pass byo verification for its
// chain, and each item's summary fields restate its signed request: id is the EIP-712 digest, and kind, operator,
// proposer, proposerRole, nonce, times, and grantIds come from the proposal and its payload.
func TestIndexerProposalFixtures(t *testing.T) {
	for name, b := range fixtures(t, "indexer/proposals.v1/valid") {
		t.Run(name, func(t *testing.T) {
			var page struct {
				ChainID uint64 `json:"chainId"`
				Vault   string `json:"vault"`
				Items   []struct {
					ID           string          `json:"id"`
					Kind         string          `json:"kind"`
					Operator     string          `json:"operator"`
					Proposer     string          `json:"proposer"`
					ProposerRole string          `json:"proposerRole"`
					Nonce        string          `json:"nonce"`
					IssuedAt     string          `json:"issuedAt"`
					ExpiresAt    string          `json:"expiresAt"`
					GrantIDs     []string        `json:"grantIds"`
					Request      json.RawMessage `json:"request"`
				} `json:"items"`
			}
			if err := json.Unmarshal(b, &page); err != nil {
				t.Fatal(err)
			}
			for _, it := range page.Items {
				v, err := byo.VerifyProposalRequest(it.Request, page.ChainID)
				if err != nil {
					t.Fatalf("item %s: %v", it.ID, err)
				}
				p, msg := v.Proposal, v.Proposal.Message()
				role := "operator"
				if p.Proposer != p.Operator {
					role = "reporter"
				}
				ids := []string{}
				for _, id := range append(v.Parsed.ReplaceGrantIDs, v.Parsed.GrantIDs...) {
					ids = append(ids, id.String())
				}
				got := []any{it.ID, it.Kind, it.Operator, it.Proposer, it.ProposerRole, it.Nonce, it.IssuedAt, it.ExpiresAt, it.GrantIDs, page.Vault}
				want := []any{p.Digest(page.ChainID).Hex(), p.Kind, msg.Operator, msg.Proposer, role, msg.Nonce, msg.IssuedAt, msg.ExpiresAt, ids, msg.Vault}
				if !reflect.DeepEqual(got, want) {
					t.Errorf("item %s restates %v, want %v", it.ID, got, want)
				}
			}
		})
	}
}
