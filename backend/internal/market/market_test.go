package market

import (
	"context"
	"encoding/json"
	"math/big"
	"strings"
	"testing"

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
	Operator          common.Address
	Adapter           common.Address
	TokenIn           common.Address
	TokenOut          common.Address
	MaxAmountPerTrade *big.Int
	TotalBudget       *big.Int
	Spent             *big.Int
	Expiry            uint64
	Revoked           bool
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
	c.Return(vaultAddr, vault.ABI, "getGrant", grantTuple{Operator: operator, Adapter: adapter, TokenIn: usdc, TokenOut: nvdac,
		MaxAmountPerTrade: big.NewInt(100e6), TotalBudget: big.NewInt(300e6), Spent: big.NewInt(50e6), Expiry: blockTime + 86400})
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
}
