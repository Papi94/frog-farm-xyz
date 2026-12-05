package settings

import (
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// The browser tests rebuild these exact transactions from their plan drafts. The Go side decodes the result
// independently and validates the signed settings against the grants created by its multicall.
func TestWebHirePlanVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(schemasDir, "farmhands", "hire-plan-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Cases []struct {
			Name, Calldata, SettingsHash string
			Calls                        []string
			ChainID, Now                 uint64
			StableDecimals               uint8
		}
	}
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	if len(vectors.Cases) != 2 {
		t.Fatalf("want Replace and Extend vectors, got %d", len(vectors.Cases))
	}
	type grantInput struct {
		Operator, Adapter, TokenIn, TokenOut  common.Address
		MaxAmountPerTrade, TotalBudget        *big.Int
		Expiry                                uint64
		MaxExecutionsPerWindow, WindowSeconds uint32
		RouteHashes                           [][32]byte
	}
	for _, v := range vectors.Cases {
		t.Run(v.Name, func(t *testing.T) {
			input := common.FromHex(v.Calldata)
			call, _, err := SplitCalldata(input)
			if err != nil {
				t.Fatal(err)
			}
			canonical, err := FromCalldata(input)
			if err != nil {
				t.Fatal(err)
			}
			method, err := vault.ABI.MethodById(call[:4])
			if err != nil || method.Name != "multicall" {
				t.Fatalf("expected vault multicall: %v", err)
			}
			args, err := method.Inputs.Unpack(call[4:])
			if err != nil {
				t.Fatal(err)
			}

			permit := &Permit{ChainID: v.ChainID, Now: v.Now, StableDecimals: &v.StableDecimals}
			var calls []string
			for _, data := range args[0].([][]byte) {
				inner, err := vault.ABI.MethodById(data)
				if err != nil {
					t.Fatal(err)
				}
				calls = append(calls, inner.Name)
				if inner.Name != "grant" {
					continue
				}
				inputs, err := inner.Inputs.Unpack(data[4:])
				if err != nil {
					t.Fatal(err)
				}
				grants := abi.ConvertType(inputs[0], new([]grantInput)).(*[]grantInput)
				for _, grant := range *grants {
					permit.Grants = append(permit.Grants, PermitGrant{
						GrantID: big.NewInt(int64(len(permit.Grants) + 1)), In: grant.TokenIn, Out: grant.TokenOut,
						MaxAmountPerTrade: grant.MaxAmountPerTrade, TotalBudget: grant.TotalBudget, Expiry: grant.Expiry,
						MaxExecutionsPerWindow: grant.MaxExecutionsPerWindow, WindowSeconds: grant.WindowSeconds,
					})
				}
			}
			if !slices.Equal(calls, v.Calls) || len(permit.Grants) != 2 {
				t.Fatalf("multicall had %v and %d grants", calls, len(permit.Grants))
			}
			owner, target := common.Address{1}, common.Address{2}
			tx := Tx{Status: types.ReceiptStatusSuccessful, From: owner, To: &target, Input: input,
				Logs: []*types.Log{{Address: target, Topics: []common.Hash{vault.ABI.Events["GrantCreated"].ID}}}}
			if err := Bind(tx, target, owner); err != nil {
				t.Fatal(err)
			}
			result, issues, err := Check(canonical, permit)
			if err != nil || len(issues) != 0 || result.Hash.Hex() != v.SettingsHash {
				t.Fatalf("check: error %v, issues %v, hash %v, want %s", err, issues, result.Hash, v.SettingsHash)
			}
		})
	}
}
