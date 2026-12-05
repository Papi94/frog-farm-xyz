// Package indexertest holds test helpers for the indexer packages: anvil's public development keys, the shared
// report vectors, raw log builders, and a fake on-chain grant reader.
package indexertest

import (
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"math"
	"math/big"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Anvil development accounts (anvil's published test mnemonic, m/44'/60'/0'/0/i). Public test values only; never
// fund them on a live network.
var anvilDevAccounts = map[int]string{
	1: "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
	2: "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
	3: "7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
}

// DevKey returns anvil development account i (1 to 3).
func DevKey(t testing.TB, i int) *ecdsa.PrivateKey {
	t.Helper()
	k, err := crypto.HexToECDSA(anvilDevAccounts[i])
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// DevAddress returns the address of anvil development account i.
func DevAddress(t testing.TB, i int) common.Address {
	t.Helper()
	return crypto.PubkeyToAddress(DevKey(t, i).PublicKey)
}

// Fixed values shared with schemas/reports/vectors.json.
var (
	VectorVault = common.HexToAddress("0x5FbDB2315678afecb367f032d93F642f64180aa3")
	// Factory and Owner are arbitrary test addresses.
	Factory = common.HexToAddress("0x000000000000000000000000000000000000fAc7")
	Owner   = common.HexToAddress("0x00000000000000000000000000000000000000Aa")
)

// VectorChainID is the chain of the report vectors.
const VectorChainID = 8453

// SchemasDir is the repository's schemas directory relative to a package under internal/indexer.
const SchemasDir = "../../../../schemas"

// ReportVector is one signed report of schemas/reports/vectors.json.
type ReportVector struct {
	Name          string          `json:"name"`
	Payload       string          `json:"payload"`
	PayloadBase64 string          `json:"payloadBase64"`
	Request       json.RawMessage `json:"request"`
}

// Vectors is the part of schemas/reports/vectors.json the indexer tests use.
type Vectors struct {
	Authorizations []struct {
		Name    string          `json:"name"`
		Request json.RawMessage `json:"request"`
	} `json:"authorizations"`
	Reports []ReportVector `json:"reports"`
	// ReportsV2 are payload v2 reports with sequences after Reports.
	ReportsV2 []ReportVector `json:"reportsV2"`
	// NegativeV2 are signed v2 reports whose payloads ingest must reject with ExpectedError.
	NegativeV2 []struct {
		ReportVector
		ExpectedError string `json:"expectedError"`
	} `json:"negativeV2"`
	Negative []struct {
		Name                 string          `json:"name"`
		AuthorizationRequest json.RawMessage `json:"authorizationRequest"`
		ReportRequest        json.RawMessage `json:"reportRequest"`
		ExpectedError        string          `json:"expectedError"`
	} `json:"negative"`
}

// LoadVectors reads schemas/reports/vectors.json.
func LoadVectors(t testing.TB) Vectors {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(SchemasDir, "reports", "vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v Vectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func addrTopic(a common.Address) common.Hash { return common.BytesToHash(a.Bytes()) }

func idTopic(id int64) common.Hash { return common.BigToHash(big.NewInt(id)) }

func pack(t testing.TB, event string, args ...any) []byte {
	t.Helper()
	b, err := vault.ABI.Events[event].Inputs.NonIndexed().Pack(args...)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func topic0(event string) common.Hash { return vault.ABI.Events[event].ID }

// At sets a log's position. Logs in one batch must be in chain order.
type At struct {
	Block uint64
	Time  uint64
	Index uint
	Tx    common.Hash
}

func raw(addr common.Address, at At, topics []common.Hash, data []byte) store.RawLog {
	return store.RawLog{
		Address: addr, Topics: topics, Data: data,
		Block: at.Block, BlockHash: BlockHash(at.Block), BlockTime: at.Time, TxHash: at.Tx, Index: at.Index,
	}
}

// BlockHash is a deterministic fake hash for block n.
func BlockHash(n uint64) common.Hash { return crypto.Keccak256Hash(new(big.Int).SetUint64(n).Bytes()) }

// VaultCreated builds a FrogVaultFactory.VaultCreated log.
func VaultCreated(factory, owner, v common.Address, at At) store.RawLog {
	return raw(factory, at, []common.Hash{store.VaultCreatedTopic, addrTopic(owner), addrTopic(v)}, nil)
}

// GrantCreated builds a GrantCreated log with fixed limits and one route.
func GrantCreated(t testing.TB, v common.Address, id int64, operator, tokenIn, tokenOut common.Address, at At) store.RawLog {
	adapter := common.HexToAddress("0x00000000000000000000000000000000000ada97")
	data := pack(t, "GrantCreated", tokenIn, tokenOut, big.NewInt(100), big.NewInt(300), uint64(at.Time+86400),
		[][32]byte{crypto.Keccak256Hash([]byte("route"))})
	return raw(v, at, []common.Hash{topic0("GrantCreated"), idTopic(id), addrTopic(operator), addrTopic(adapter)}, data)
}

// GrantRateLimitSet builds a GrantRateLimitSet log.
func GrantRateLimitSet(t testing.TB, v common.Address, id int64, maxExec, window uint32, at At) store.RawLog {
	return raw(v, at, []common.Hash{topic0("GrantRateLimitSet"), idTopic(id)}, pack(t, "GrantRateLimitSet", maxExec, window))
}

// GrantRevoked builds a GrantRevoked log.
func GrantRevoked(v common.Address, id int64, at At) store.RawLog {
	return raw(v, at, []common.Hash{topic0("GrantRevoked"), idTopic(id)}, nil)
}

// TokenProtectionWeakened builds the on-chain cutoff for the token.
func TokenProtectionWeakened(t testing.TB, v, token common.Address, firstValid int64, at At) store.RawLog {
	return raw(v, at, []common.Hash{topic0("TokenProtectionWeakened"), addrTopic(token)},
		pack(t, "TokenProtectionWeakened", big.NewInt(firstValid)))
}

// TokenSet builds a TokenSet log.
func TokenSet(t testing.TB, v, token, feed common.Address, at At) store.RawLog {
	return raw(v, at, []common.Hash{topic0("TokenSet"), addrTopic(token)},
		pack(t, "TokenSet", true, false, feed, uint16(100), uint32(90000)))
}

// Executed builds an Executed log with amountOut 7.
func Executed(t testing.TB, v common.Address, id int64, operator, tokenIn, tokenOut common.Address, amountIn int64, at At) store.RawLog {
	return ExecutedFill(t, v, id, operator, tokenIn, tokenOut, big.NewInt(amountIn), big.NewInt(7), at)
}

// ExecutedFill builds an Executed log with explicit amountIn and amountOut, and minAmountOut 5. The transaction hash
// is at.Tx.
func ExecutedFill(t testing.TB, v common.Address, id int64, operator, tokenIn, tokenOut common.Address, amountIn, amountOut *big.Int, at At) store.RawLog {
	data := pack(t, "Executed", tokenIn, tokenOut, amountIn, amountOut, big.NewInt(5),
		[32]byte(crypto.Keccak256Hash([]byte("route"))))
	return raw(v, at, []common.Hash{topic0("Executed"), idTopic(id), addrTopic(operator)}, data)
}

// OwnerCallExecuted builds an OwnerCallExecuted log.
func OwnerCallExecuted(t testing.TB, v, target common.Address, value int64, sel [4]byte, at At) store.RawLog {
	return raw(v, at, []common.Hash{topic0("OwnerCallExecuted"), addrTopic(target)},
		pack(t, "OwnerCallExecuted", big.NewInt(value), sel))
}

// OwnershipTransferred builds an OwnershipTransferred log.
func OwnershipTransferred(v, from, to common.Address, at At) store.RawLog {
	return raw(v, at, []common.Hash{topic0("OwnershipTransferred"), addrTopic(from), addrTopic(to)}, nil)
}

// FakeGrants is an on-chain grant reader backed by a map.
type FakeGrants struct {
	mu     sync.Mutex
	grants map[string]vault.Grant
	Err    error
}

// NewFakeGrants returns an empty reader.
func NewFakeGrants() *FakeGrants { return &FakeGrants{grants: map[string]vault.Grant{}} }

// Set stores the on-chain state of a grant. A grant with a nonzero operator and no expiry gets the latest possible
// one: every real grant has an expiry, and the ingest refuses a grant that has expired at receipt.
func (f *FakeGrants) Set(v common.Address, id int64, g vault.Grant) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if g.Expiry == 0 && g.Operator != (common.Address{}) {
		g.Expiry = math.MaxUint64
	}
	f.grants[v.Hex()+"/"+big.NewInt(id).String()] = g
}

// SetErr makes every read fail.
func (f *FakeGrants) SetErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Err = err
}

// GetGrant implements ingest.GrantReader. Unknown grants have a zero operator, as on-chain.
func (f *FakeGrants) GetGrant(_ context.Context, v common.Address, id *big.Int) (vault.Grant, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Err != nil {
		return vault.Grant{}, f.Err
	}
	return f.grants[v.Hex()+"/"+id.String()], nil
}

// AdapterSet builds an AdapterSet log.
func AdapterSet(t testing.TB, v, adapter common.Address, enabled bool, at At) store.RawLog {
	return raw(v, at, []common.Hash{topic0("AdapterSet"), addrTopic(adapter)}, pack(t, "AdapterSet", enabled))
}
