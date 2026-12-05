package market

import (
	"context"
	"encoding/json"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/testutil"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

const blockTime = 1_800_000_000

var (
	vaultAddr = common.HexToAddress("0x1000000000000000000000000000000000000001")
	usdc      = common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
	nvdac     = common.HexToAddress("0xb20000000000000000000078ee7ce2fE4908108C")
	usdcFeed  = common.HexToAddress("0x7e860098F58bBFC8648a4311b374B1D669a2bc6B")
	nvdaFeed  = common.HexToAddress("0x04689a41629776563E6822F76f2e57D148d28513")
	seqFeed   = common.HexToAddress("0xBCF85224fc0756B9Fa45aA7892530B47e10b6433")
	operator  = common.HexToAddress("0x2000000000000000000000000000000000000002")
	adapter   = common.HexToAddress("0x3000000000000000000000000000000000000003")
)

type tokenTuple struct {
	Allowed             bool
	OracleCheckDisabled bool
	Feed                common.Address
	MaxSpreadBps        uint16
	MaxStaleness        uint32
}

type grantTuple struct {
	Operator               common.Address
	Adapter                common.Address
	TokenIn                common.Address
	TokenOut               common.Address
	MaxAmountPerTrade      *big.Int
	TotalBudget            *big.Int
	Spent                  *big.Int
	Expiry                 uint64
	Revoked                bool
	MaxExecutionsPerWindow uint32
	WindowSeconds          uint32
	WindowStart            uint64
	ExecutionsInWindow     uint32
}

func feed(c *testutil.Chain, addr common.Address, answer int64, startedAt, updatedAt int64) {
	c.Return(addr, Aggregator, "latestRoundData", big.NewInt(5), big.NewInt(answer), big.NewInt(startedAt), big.NewInt(updatedAt), big.NewInt(5))
	c.Return(addr, Aggregator, "decimals", uint8(8))
}

func TestSnapshot(t *testing.T) {
	c := testutil.New(blockTime)
	c.Return(usdc, ERC20, "decimals", uint8(6))
	c.Return(usdc, ERC20, "balanceOf", big.NewInt(1_000e6))
	c.Return(nvdac, ERC20, "decimals", uint8(8))
	c.Return(nvdac, ERC20, "balanceOf", big.NewInt(0))
	getToken := vault.ABI.Methods["getToken"]
	cfg := map[common.Address]tokenTuple{
		usdc:  {Allowed: true, Feed: usdcFeed, MaxSpreadBps: 100, MaxStaleness: 90000},
		nvdac: {Allowed: true, Feed: nvdaFeed, MaxSpreadBps: 100, MaxStaleness: 3600},
	}
	c.Handle(vaultAddr, vault.ABI, "getToken", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		return getToken.Outputs.Pack(cfg[args[0].(common.Address)])
	})
	c.Return(vaultAddr, vault.ABI, "grantInvalidated", false)
	c.Return(vaultAddr, vault.ABI, "getGrant", grantTuple{Operator: operator, Adapter: adapter, TokenIn: usdc, TokenOut: nvdac,
		MaxAmountPerTrade: big.NewInt(100e6), TotalBudget: big.NewInt(300e6), Spent: big.NewInt(50e6), Expiry: blockTime + 86400,
		MaxExecutionsPerWindow: 4, WindowSeconds: 6 * 3600, WindowStart: blockTime - 600, ExecutionsInWindow: 1})
	resetsAt := int64(blockTime - 600 + 6*3600)
	remaining := int64(3)
	c.Handle(vaultAddr, vault.ABI, "executionsRemaining", func(ethereum.CallMsg, []any) ([]byte, error) {
		return vault.ABI.Methods["executionsRemaining"].Outputs.Pack(big.NewInt(remaining), big.NewInt(resetsAt))
	})
	c.Return(vaultAddr, vault.ABI, "isAdapterEnabled", true)
	feed(c, usdcFeed, 99_990_000, blockTime-100, blockTime-100)
	feed(c, nvdaFeed, 180_12000000, blockTime-7200, blockTime-7200) // older than the 1h limit
	feed(c, seqFeed, 0, blockTime-7200, blockTime-7200)

	s, err := NewReader(c).Read(context.Background(), Request{
		ChainID: 8453, Vault: vaultAddr, StockToken: nvdac, StockSymbol: "NVDAc", QuoteToken: usdc, QuoteSymbol: "USDC",
		SequencerFeed: seqFeed, BuyGrant: big.NewInt(1),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !s.Quote.Price.Usable || s.Stock.Price.Usable || s.Stock.Price.Age != 7200 {
		t.Fatalf("staleness: quote %+v stock %+v", s.Quote.Price, s.Stock.Price)
	}
	if !s.Sequencer.Ready || len(s.Grants) != 1 || s.Grants[0].Remaining.Int64() != 250e6 || !s.Grants[0].AdapterEnabled {
		t.Fatalf("snapshot %+v", s)
	}
	if h := s.Hash(); !strings.HasPrefix(h, "sha256:") || h != s.Hash() {
		t.Fatal("hash not stable")
	}

	v := s.ProviderView(true)
	if v.StockPriceUSD != "180.12" || v.QuoteBalance != "1000" || !v.CanBuy || v.CanSell {
		t.Fatalf("view %+v", v)
	}
	b, _ := json.Marshal(v)
	if strings.Contains(string(b), "0x") {
		t.Fatalf("provider view leaks addresses: %s", b)
	}

	// The snapshot carries the vault's executionsRemaining reading, which the audit log records.
	g := s.Grants[0]
	if g.RateLimit == nil || g.RateLimit.Remaining != 3 || g.RateLimit.WindowResetsAt != resetsAt || g.RateLimited() {
		t.Fatalf("rate limit %+v", g.RateLimit)
	}
	sj, _ := json.Marshal(s)
	if !strings.Contains(string(sj), `"rateLimit":{"remaining":3,"windowResetsAt":`) {
		t.Fatalf("snapshot JSON lacks the rate limit: %s", sj)
	}

	c.Return(vaultAddr, vault.ABI, "grantInvalidated", true)
	invalidated, err := NewReader(c).Read(context.Background(), Request{ChainID: 8453, Vault: vaultAddr, StockToken: nvdac,
		QuoteToken: usdc, BuyGrant: big.NewInt(1)})
	if err != nil || !invalidated.Grants[0].Grant.Invalidated || invalidated.ProviderView(true).CanBuy {
		t.Fatalf("invalidated grant still usable: %+v, err: %v", invalidated, err)
	}
	c.Return(vaultAddr, vault.ABI, "grantInvalidated", false)

	// With no executions left the grant is rate limited and the provider is told it cannot buy.
	remaining = 0
	if s, err = NewReader(c).Read(context.Background(), Request{ChainID: 8453, Vault: vaultAddr, StockToken: nvdac,
		StockSymbol: "NVDAc", QuoteToken: usdc, QuoteSymbol: "USDC", BuyGrant: big.NewInt(1)}); err != nil {
		t.Fatal(err)
	}
	if !s.Grants[0].RateLimited() || s.ProviderView(true).CanBuy {
		t.Fatalf("rate-limited grant still usable: %+v", s.Grants[0].RateLimit)
	}
}

func TestSnapshotSkipsRateLimitForMissingGrant(t *testing.T) {
	c := testutil.New(blockTime)
	for _, tok := range []common.Address{usdc, nvdac} {
		c.Return(tok, ERC20, "decimals", uint8(6))
		c.Return(tok, ERC20, "balanceOf", big.NewInt(0))
	}
	c.Return(vaultAddr, vault.ABI, "getToken", tokenTuple{})
	c.Return(vaultAddr, vault.ABI, "getGrant", grantTuple{MaxAmountPerTrade: new(big.Int), TotalBudget: new(big.Int), Spent: new(big.Int)})
	// No executionsRemaining handler: the vault reverts UnknownGrant for a grant that was never created.
	s, err := NewReader(c).Read(context.Background(), Request{ChainID: 8453, Vault: vaultAddr, StockToken: nvdac,
		QuoteToken: usdc, BuyGrant: big.NewInt(7)})
	if err != nil {
		t.Fatal(err)
	}
	if s.Grants[0].RateLimit != nil || s.Grants[0].RateLimited() {
		t.Fatalf("missing grant has a rate limit: %+v", s.Grants[0])
	}
}

func TestSnapshotRejectsHeaderWithoutNumber(t *testing.T) {
	c := testutil.New(blockTime)
	c.Head.Number = nil
	if _, err := NewReader(c).Read(context.Background(), Request{ChainID: 8453, Vault: vaultAddr}); err == nil {
		t.Fatal("expected an error for a header without a block number")
	}
	c.Head = nil
	if _, err := NewReader(c).Read(context.Background(), Request{ChainID: 8453, Vault: vaultAddr}); err == nil {
		t.Fatal("expected an error for a nil header")
	}
}

// A round stamped a little after the block time is clock skew and stays usable; one further ahead than the skew is
// from the future and is not. The skew is configurable, and zero restores the strict check.
func TestPriceToleratesSmallFutureSkew(t *testing.T) {
	read := func(r *Reader, updatedAt int64) Price {
		t.Helper()
		c := testutil.New(blockTime)
		feed(c, nvdaFeed, 180_12000000, updatedAt, updatedAt)
		r.chain = c
		p, err := r.price(context.Background(), nvdaFeed, 3600, blockTime)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	cases := []struct {
		name   string
		r      *Reader
		ahead  int64
		usable bool
		age    int64
	}{
		{"2s ahead, default skew", NewReader(nil), 2, true, 0},
		{"30s ahead, default skew", NewReader(nil), 30, true, 0},
		{"31s ahead, default skew", NewReader(nil), 31, false, -31},
		{"1h ahead, default skew", NewReader(nil), 3600, false, -3600},
		{"2s ahead, strict", NewReader(nil).WithFutureSkew(0), 2, false, -2},
		{"50s ahead, 60s skew", NewReader(nil).WithFutureSkew(time.Minute), 50, true, 0},
		{"skew is capped", NewReader(nil).WithFutureSkew(time.Hour), int64(MaxFutureSkew/time.Second) + 1, false, -int64(MaxFutureSkew/time.Second) - 1},
		{"on time", NewReader(nil), 0, true, 0},
		{"10s old", NewReader(nil), -10, true, 10},
	}
	for _, tc := range cases {
		p := read(tc.r, blockTime+tc.ahead)
		if p.Usable != tc.usable || p.Age != tc.age {
			t.Errorf("%s: usable %v age %d, want %v %d", tc.name, p.Usable, p.Age, tc.usable, tc.age)
		}
	}
}
