package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/auth"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

const authTestOrigin = "https://frogfarm.xyz"

// ownerChain stands in for the RPC: FrogVault.owner() answers the current on-chain owner and counts calls.
type ownerChain struct {
	mu    sync.Mutex
	owner common.Address
	calls int
}

func (c *ownerChain) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !bytes.Equal(msg.Data[:4], vault.ABI.Methods["owner"].ID) {
		return nil, nil // anything else, such as an ERC-1271 probe, answers like an EOA
	}
	c.calls++
	return vault.ABI.Methods["owner"].Outputs.Pack(c.owner)
}

func (c *ownerChain) set(a common.Address) {
	c.mu.Lock()
	c.owner = a
	c.mu.Unlock()
}

func key(t *testing.T, phrase string) (*ecdsa.PrivateKey, common.Address) {
	k, err := crypto.ToECDSA(crypto.Keccak256([]byte(phrase)))
	if err != nil {
		t.Fatal(err)
	}
	return k, crypto.PubkeyToAddress(k.PublicKey)
}

func request(h http.Handler, method, path string, body []byte, hdr ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func signIn(t *testing.T, h http.Handler, k *ecdsa.PrivateKey) string {
	t.Helper()
	var n auth.NonceResponse
	json.Unmarshal(request(h, http.MethodGet, auth.PathNonce, nil, "Origin", authTestOrigin).Body.Bytes(), &n)
	m := auth.Message{Domain: "frogfarm.xyz", Address: crypto.PubkeyToAddress(k.PublicKey), Statement: n.Statement,
		URI: authTestOrigin + "/", Version: "1", ChainID: n.ChainID, Nonce: n.Nonce, IssuedAt: n.IssuedAt, ExpirationTime: n.ExpirationTime}
	sig, _ := crypto.Sign(accounts.TextHash([]byte(m.String())), k)
	sig[64] += 27
	body, _ := json.Marshal(map[string]string{"message": m.String(), "signature": hexutil.Encode(sig)})
	rec := request(h, http.MethodPost, auth.PathVerify, body, "Origin", authTestOrigin, "Content-Type", "application/json", auth.HeaderAuth, "1")
	if rec.Code != http.StatusOK {
		t.Fatalf("verify: %d %s", rec.Code, rec.Body)
	}
	c := rec.Result().Cookies()[0]
	return c.Name + "=" + c.Value
}

// TestOwnershipTransferEndsOwnerAccess runs the production wiring (setupAuth over the real store and its indexed
// owner callback) and checks that once the follower commits OwnershipTransferred, the old owner loses owner-only
// data on the very next request, well inside the owner cache TTL, and the new owner gains it.
func TestOwnershipTransferEndsOwnerAccess(t *testing.T) {
	aliceKey, alice := key(t, "transfer test alice")
	bobKey, bob := key(t, "transfer test bob")
	v := indexertest.VectorVault
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: 296, Factory: indexertest.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 1, ToHash: indexertest.BlockHash(1), Logs: []store.RawLog{
		indexertest.VaultCreated(indexertest.Factory, alice, v, indexertest.At{Block: 1, Time: 1798760000}),
	}}, true); err != nil {
		t.Fatal(err)
	}

	f, err := config.Parse([]byte(`{"chainId": 296, "factory": "` + indexertest.Factory.Hex() + `", "dataDir": "./d",
	  "ingest": {"listen": "127.0.0.1:8081"},
	  "readApi": {"listen": "127.0.0.1:8080", "corsOrigins": ["` + authTestOrigin + `"]},
	  "auth": {"origins": ["` + authTestOrigin + `"], "gate": ["proposals"], "ownerCacheSeconds": 300}}`))
	if err != nil {
		t.Fatal(err)
	}
	read, err := api.New(st, f.ReadAPI.CORSOrigins)
	if err != nil {
		t.Fatal(err)
	}
	chain := &ownerChain{owner: alice}
	if err := setupAuth(config.Config{File: f}, read, st, chain, slog.New(slog.NewTextHandler(io.Discard, nil))); err != nil {
		t.Fatal(err)
	}
	aliceCookie, bobCookie := signIn(t, read, aliceKey), signIn(t, read, bobKey)
	inbox := "/v1/vaults/" + v.Hex() + "/proposals"
	status := func(cookie string) int { return request(read, http.MethodGet, inbox, nil, "Cookie", cookie).Code }

	if status(aliceCookie) != http.StatusOK || status(bobCookie) != http.StatusForbidden || chain.calls != 1 {
		t.Fatalf("before: alice %d, bob %d, %d owner() calls", status(aliceCookie), status(bobCookie), chain.calls)
	}
	// The transfer lands on-chain. Until the follower indexes it, the cached answer stands (bounded by the TTL).
	chain.set(bob)
	if status(aliceCookie) != http.StatusOK || chain.calls != 1 {
		t.Fatal("the cache was not used before the transfer was indexed")
	}
	// The follower commits OwnershipTransferred: the store's owner changes, and the next request reads owner() again.
	if err := st.CommitChain(store.ChainBatch{From: 2, To: 2, ToHash: indexertest.BlockHash(2), Logs: []store.RawLog{
		indexertest.OwnershipTransferred(v, alice, bob, indexertest.At{Block: 2, Time: 1798760100}),
	}}, true); err != nil {
		t.Fatal(err)
	}
	if info, _ := st.Vault(v); info.Owner != bob {
		t.Fatalf("store owner %s after OwnershipTransferred", info.Owner.Hex())
	}
	if got := status(aliceCookie); got != http.StatusForbidden {
		t.Fatalf("old owner after the indexed transfer: %d", got)
	}
	if got := status(bobCookie); got != http.StatusOK {
		t.Fatalf("new owner after the indexed transfer: %d", got)
	}
	if chain.calls != 2 {
		t.Fatalf("%d owner() calls; the indexed transfer should cost exactly one", chain.calls)
	}
	// Owner reads are cached again afterwards.
	status(bobCookie)
	if chain.calls != 2 {
		t.Fatal("cache not refilled")
	}
}

// TestSetupAuthOff: without an auth section the read API has no sign-in routes and no gates.
func TestSetupAuthOff(t *testing.T) {
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: 296, Factory: indexertest.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	read, _ := api.New(st, nil)
	chain := &ownerChain{}
	if err := setupAuth(config.Config{}, read, st, chain, nil); err != nil {
		t.Fatal(err)
	}
	if rec := request(read, http.MethodGet, auth.PathNonce, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("nonce without auth: %d", rec.Code)
	}
}
