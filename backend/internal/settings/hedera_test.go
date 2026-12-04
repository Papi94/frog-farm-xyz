package settings

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// The real case from Hedera testnet: account 0.0.11717801 is reported by hashio and the mirror node as its long-zero
// address, and the mirror node gives its EVM alias, the vault owner, as evm_address.
var (
	hederaLongZero = common.HexToAddress("0x0000000000000000000000000000000000b2cca9")
	hederaAlias    = common.HexToAddress("0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9")
)

func TestLongZeroAccount(t *testing.T) {
	for _, c := range []struct {
		a    common.Address
		num  uint64
		long bool
	}{
		{hederaLongZero, 11717801, true},
		{common.HexToAddress("0x0000000000000000000000000000000000000002"), 2, true},
		{common.Address{}, 0, false},
		{hederaAlias, 0, false},
		{common.HexToAddress("0x0000000000000000000000010000000000000002"), 0, false}, // realm 1
	} {
		n, ok := LongZeroAccount(c.a)
		if ok != c.long || (ok && n != c.num) {
			t.Errorf("%s: %d %v", c.a, n, ok)
		}
	}
}

// mirror serves GET /api/v1/accounts/0.0.{num} like the Hedera mirror node.
func mirror(t *testing.T, handle func(w http.ResponseWriter, id string)) (*MirrorClient, *atomic.Int32) {
	t.Helper()
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		id, ok := strings.CutPrefix(r.URL.Path, "/api/v1/accounts/")
		if !ok || r.Method != http.MethodGet {
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
		handle(w, id)
	}))
	t.Cleanup(srv.Close)
	return NewMirrorClient(ChainHederaTestnet, srv.URL), &calls
}

func TestMirrorClient(t *testing.T) {
	ctx := context.Background()
	c, calls := mirror(t, func(w http.ResponseWriter, id string) {
		switch id {
		case "0.0.11717801":
			// The fields the resolver relies on, as the testnet mirror node answered on 2026-12-04, plus others it ignores.
			w.Write([]byte(`{"account":"0.0.11717801","alias":"KOVGIJH33QVLRGQAUOP33PW2ZNW4XEWJ","deleted":false,` +
				`"evm_address":"0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9","ethereum_nonce":3}`))
		case "0.0.2":
			w.Write([]byte(`{"account":"0.0.2"}`))
		case "0.0.3":
			w.Write([]byte(`{"account":"0.0.4","evm_address":"0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9"}`))
		case "0.0.5":
			w.WriteHeader(http.StatusServiceUnavailable)
		case "0.0.6":
			w.Write([]byte(`{"account":"0.0.6","evm_address":"0x` + strings.Repeat("a", 40) + `","pad":"` + strings.Repeat("x", maxMirrorBytes) + `"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			w.Write([]byte(`{"_status":{"messages":[{"message":"Not found"}]}}`))
		}
	})
	for i := 0; i < 2; i++ {
		a, err := c.AccountEVMAddress(ctx, 11717801)
		if err != nil || a != hederaAlias {
			t.Fatalf("resolve: %s %v", a, err)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("a resolved account is cached; %d calls", calls.Load())
	}
	for _, num := range []uint64{2, 3, 6, 99} {
		if _, err := c.AccountEVMAddress(ctx, num); !errors.Is(err, ErrAccountUnresolved) {
			t.Errorf("0.0.%d: %v, want unresolved", num, err)
		}
	}
	if _, err := c.AccountEVMAddress(ctx, 5); err == nil || errors.Is(err, ErrAccountUnresolved) {
		t.Errorf("a 503 must be a retryable error, got %v", err)
	}
	if NewMirrorClient(8453, "") != nil || NewMirrorClient(ChainHederaMainnet, "").BaseURL != "https://mainnet-public.mirrornode.hedera.com" ||
		NewMirrorClient(ChainHederaTestnet, "").BaseURL != "https://testnet.mirrornode.hedera.com" {
		t.Fatal("default mirror URLs")
	}
	for _, bad := range []string{"http://mirror.example", "https://mirror.example/api", "https://u:p@mirror.example", "ftp://x"} {
		if CheckMirrorURL(ChainHederaTestnet, bad) == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	if CheckMirrorURL(8453, "https://testnet.mirrornode.hedera.com") == nil || CheckMirrorURL(ChainHederaTestnet, "https://testnet.mirrornode.hedera.com") != nil {
		t.Fatal("mirrorUrl chain rule")
	}
}

// The binding accepts a mirror-resolved sender only in place of a long-zero From, and only when it is the owner.
func TestBindLongZeroSender(t *testing.T) {
	v := vVault
	tx := Tx{From: hederaLongZero, To: &v, Status: 1, Logs: ownerLogs()}
	if CodeOf(Bind(tx, v, hederaAlias)) != CodeNotOwner {
		t.Fatal("an unresolved long-zero sender passed")
	}
	tx.FromEVM = &hederaAlias
	if err := Bind(tx, v, hederaAlias); err != nil {
		t.Fatalf("resolved to the owner: %v", err)
	}
	if CodeOf(Bind(tx, v, vOwner)) != CodeNotOwner {
		t.Fatal("resolved to someone else passed")
	}
	// FromEVM never stands in for a sender that is not a long-zero address.
	tx.From = vStable
	if CodeOf(Bind(tx, v, hederaAlias)) != CodeNotOwner {
		t.Fatal("FromEVM accepted for a non-long-zero sender")
	}
}

type fakeResolver struct {
	addr  map[uint64]common.Address
	err   error
	calls int
}

func (r *fakeResolver) AccountEVMAddress(_ context.Context, num uint64) (common.Address, error) {
	r.calls++
	if r.err != nil {
		return common.Address{}, r.err
	}
	a, ok := r.addr[num]
	if !ok {
		return common.Address{}, ErrAccountUnresolved
	}
	return a, nil
}

func TestResolveSenderOnlyOnHedera(t *testing.T) {
	r := &fakeResolver{addr: map[uint64]common.Address{11717801: hederaAlias}}
	tx := Tx{From: hederaLongZero}
	if err := ResolveSender(context.Background(), 8453, &tx, hederaAlias, r); err != nil || tx.FromEVM != nil || r.calls != 0 {
		t.Fatalf("non-Hedera chain resolved: %v %v %d", err, tx.FromEVM, r.calls)
	}
	if err := ResolveSender(context.Background(), ChainHederaTestnet, &tx, hederaAlias, r); err != nil || tx.FromEVM == nil || *tx.FromEVM != hederaAlias {
		t.Fatalf("Hedera: %v %v", err, tx.FromEVM)
	}
	tx = Tx{From: hederaAlias}
	if err := ResolveSender(context.Background(), ChainHederaTestnet, &tx, common.Address{}, r); err != nil || tx.FromEVM != nil || r.calls != 1 {
		t.Fatal("an EVM sender is never looked up")
	}
}

// hederaWorld is the verify world on Hedera testnet with the settings sent from the owner's long-zero address.
func hederaWorld(t *testing.T, chainID uint64, r *fakeResolver) (*resolvingChain, *fakeIndexer) {
	chain, idx := world(t)
	chain.id, idx.vs.ChainID = chainID, chainID
	chain.owner = hederaAlias
	chain.tx.From = hederaLongZero
	return &resolvingChain{fakeChain: chain, r: r}, idx
}

type resolvingChain struct {
	*fakeChain
	r *fakeResolver
}

func (c *resolvingChain) AccountEVMAddress(ctx context.Context, num uint64) (common.Address, error) {
	return c.r.AccountEVMAddress(ctx, num)
}

func TestVerifyLongZeroSender(t *testing.T) {
	ctx := context.Background()
	unverifiedReason := func(err error) (string, bool) {
		var ue *UnverifiedError
		if !errors.As(err, &ue) {
			t.Fatalf("not unverified: %v", err)
		}
		return ue.Reason, ue.Transient
	}

	// Resolves to the owner: verified.
	r := &fakeResolver{addr: map[uint64]common.Address{11717801: hederaAlias}}
	chain, idx := hederaWorld(t, ChainHederaTestnet, r)
	if _, _, err := LoadAndVerify(ctx, chain, idx, vVault, FarmhandTrenchDigger); err != nil {
		t.Fatalf("long-zero owner: %v", err)
	}

	// Resolves to someone else, or not at all: not-owner, a verdict.
	for _, r := range []*fakeResolver{{addr: map[uint64]common.Address{11717801: vOwner}}, {addr: map[uint64]common.Address{}}} {
		chain, idx := hederaWorld(t, ChainHederaTestnet, r)
		_, _, err := LoadAndVerify(ctx, chain, idx, vVault, FarmhandTrenchDigger)
		if reason, transient := unverifiedReason(err); reason != CodeNotOwner || transient {
			t.Fatalf("resolved elsewhere: %s transient %v", reason, transient)
		}
	}

	// The mirror node is unreachable: not-owner, but transient, so the runner holds and retries.
	chain, idx = hederaWorld(t, ChainHederaTestnet, &fakeResolver{err: errors.New("mirror node unreachable")})
	_, _, err := LoadAndVerify(ctx, chain, idx, vVault, FarmhandTrenchDigger)
	if reason, transient := unverifiedReason(err); reason != CodeNotOwner || !transient {
		t.Fatalf("mirror error: %s transient %v", reason, transient)
	}

	// The same transaction on a chain that is not Hedera: never resolved, not-owner.
	r = &fakeResolver{addr: map[uint64]common.Address{11717801: hederaAlias}}
	chain, idx = hederaWorld(t, 8453, r)
	_, _, err = LoadAndVerify(ctx, chain, idx, vVault, FarmhandTrenchDigger)
	if reason, transient := unverifiedReason(err); reason != CodeNotOwner || transient || r.calls != 0 {
		t.Fatalf("non-Hedera: %s transient %v calls %d", reason, transient, r.calls)
	}
}

func ownerLogs() []*types.Log {
	return []*types.Log{{Address: vVault, Topics: []common.Hash{vault.ABI.Events["AdapterSet"].ID, {}}}}
}

// schemas/farmhands/sender-vectors.json, shared with the TypeScript validator: each case through the real mirror
// client against a server that gives the case's answer, then ResolveSender and Bind.
func TestSenderVectors(t *testing.T) {
	b, err := os.ReadFile("../../../schemas/farmhands/sender-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []struct {
			Name    string         `json:"name"`
			ChainID uint64         `json:"chainId"`
			From    common.Address `json:"from"`
			Owner   common.Address `json:"owner"`
			Mirror  *struct {
				Status int             `json:"status"`
				Body   json.RawMessage `json:"body"`
			} `json:"mirror"`
			Expect string `json:"expect"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		t.Run(c.Name, func(t *testing.T) {
			asked := 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				asked++
				if c.Mirror == nil {
					t.Errorf("mirror asked: %s", r.URL)
					return
				}
				w.WriteHeader(c.Mirror.Status)
				w.Write(c.Mirror.Body)
			}))
			defer srv.Close()
			v := vVault
			tx := Tx{From: c.From, To: &v, Status: 1, Logs: ownerLogs()}
			err := ResolveSender(context.Background(), c.ChainID, &tx, c.Owner, &MirrorClient{BaseURL: srv.URL})
			got := "owner"
			switch {
			case err != nil:
				got = "retry"
			case Bind(tx, v, c.Owner) != nil:
				got = "not-owner"
			}
			if got != c.Expect || (c.Mirror != nil) != (asked > 0) {
				t.Fatalf("got %s (mirror asked %d times), want %s", got, asked, c.Expect)
			}
		})
	}
}
