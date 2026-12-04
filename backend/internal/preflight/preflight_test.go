package preflight

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/testutil"
)

// Hedera testnet demo addresses and measured values.
var (
	operator   = common.HexToAddress("0x8959eCE1CC5B6B330598141D82258E96c45Fd05b")
	oracleSwap = common.HexToAddress("0xcfe85927E3A426608A8a69B5e907aF6349E172Ee")
	uniV3      = common.HexToAddress("0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1")
	tUSDC      = common.HexToAddress("0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb")
	tWBTC      = common.HexToAddress("0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1")
	// eth_gasPrice on hashio (weibar) and the operator's balance on 2026-12-04 (4.16 HBAR).
	hashioPrice = big.NewInt(1_820_000_000_000)
	opBalance   = new(big.Int).Mul(big.NewInt(416_085_179), big.NewInt(10_000_000_000))
)

type pricer struct {
	price *big.Int
	err   error
}

func (p pricer) GasPrice(context.Context) (*big.Int, *big.Int, error) { return p.price, nil, p.err }

func sell(expected int64) policy.PreflightRequest {
	return policy.PreflightRequest{Side: "sell", Adapter: oracleSwap, TokenIn: tWBTC, TokenOut: tUSDC,
		AmountIn: big.NewInt(9587), MinAmountOut: big.NewInt(9_000_000), ExpectedOut: big.NewInt(expected)}
}

func setup(t *testing.T, trades uint64, inventory int64) (*Checker, *testutil.Chain) {
	t.Helper()
	chain := testutil.New(1)
	chain.Balances[operator] = opBalance
	chain.Return(tUSDC, market.ERC20, "balanceOf", big.NewInt(inventory))
	c, err := New(Config{Operator: operator, MaxGas: 400_000, GasTrades: trades, InventoryAdapters: []common.Address{oracleSwap}},
		chain, pricer{price: hashioPrice})
	if err != nil {
		t.Fatal(err)
	}
	return c, chain
}

func names(cs []policy.Check) string {
	var s []string
	for _, c := range cs {
		v := "ok"
		if !c.OK {
			v = "fail"
		}
		s = append(s, c.Name+"="+v)
	}
	return strings.Join(s, ",")
}

func TestAllPass(t *testing.T) {
	// 5 trades x 400k gas x 182 tinybar = 3.64 HBAR, under 4.16 HBAR. The adapter holds 55 tUSDC.
	c, _ := setup(t, 5, 55_000_000)
	got, err := c.Check(context.Background(), sell(9_200_000))
	if err != nil {
		t.Fatal(err)
	}
	if n := names(got); n != "gas-price=ok,operator-gas-low=ok,adapter-inventory=ok" {
		t.Fatalf("checks %s", n)
	}
	if !strings.Contains(got[1].Detail, "needs 3640000000000000000 wei for 5 trades") {
		t.Fatalf("detail %q", got[1].Detail)
	}
}

func TestOperatorGasLow(t *testing.T) {
	// 6 trades need 4.368 HBAR, more than the 4.16 HBAR the operator holds.
	c, chain := setup(t, 6, 55_000_000)
	got, err := c.Check(context.Background(), sell(9_200_000))
	if err != nil {
		t.Fatal(err)
	}
	if n := names(got); n != "gas-price=ok,operator-gas-low=fail" {
		t.Fatalf("checks %s", n)
	}
	if chain.Calls != 0 {
		t.Fatal("inventory read after the gas check failed")
	}
}

func TestAdapterInventory(t *testing.T) {
	c, _ := setup(t, 5, 9_199_999)
	got, _ := c.Check(context.Background(), sell(9_200_000))
	if n := names(got); n != "gas-price=ok,operator-gas-low=ok,adapter-inventory=fail" {
		t.Fatalf("checks %s", n)
	}
	if !strings.Contains(got[2].Detail, "adapter holds 9199999") {
		t.Fatalf("detail %q", got[2].Detail)
	}
	// Exactly enough passes.
	if got, _ := c.Check(context.Background(), sell(9_199_999)); names(got) != "gas-price=ok,operator-gas-low=ok,adapter-inventory=ok" {
		t.Fatalf("exact inventory: %s", names(got))
	}
	// Unknown expected output fails closed.
	r := sell(0)
	r.ExpectedOut = nil
	if got, _ := c.Check(context.Background(), r); names(got) != "gas-price=ok,operator-gas-low=ok,adapter-inventory=fail" {
		t.Fatalf("unknown output: %s", names(got))
	}
}

func TestPoolAdaptersSkipInventory(t *testing.T) {
	c, chain := setup(t, 5, 0)
	r := sell(9_200_000)
	r.Adapter = uniV3
	got, err := c.Check(context.Background(), r)
	if err != nil || names(got) != "gas-price=ok,operator-gas-low=ok" || chain.Calls != 0 {
		t.Fatalf("checks %s err %v calls %d", names(got), err, chain.Calls)
	}
}

func TestGasPriceFailureHolds(t *testing.T) {
	chain := testutil.New(1)
	c, _ := New(Config{Operator: operator, MaxGas: 400_000, GasTrades: 5}, chain,
		pricer{err: errors.New("network gas price 5 wei above the configured cap 4")})
	got, err := c.Check(context.Background(), sell(1))
	if err != nil || names(got) != "gas-price=fail" || !strings.Contains(got[0].Detail, "above the configured cap") {
		t.Fatalf("checks %s err %v", names(got), err)
	}
}

type failingChain struct{ *testutil.Chain }

func (failingChain) BalanceAt(context.Context, common.Address, *big.Int) (*big.Int, error) {
	return nil, errors.New("rpc down")
}

func TestReadErrorsAreErrors(t *testing.T) {
	c, _ := New(Config{Operator: operator, MaxGas: 400_000, GasTrades: 5}, failingChain{testutil.New(1)}, pricer{price: hashioPrice})
	if _, err := c.Check(context.Background(), sell(1)); err == nil {
		t.Fatal("balance read error swallowed")
	}
	chain := testutil.New(1)
	chain.Balances[operator] = opBalance
	chain.Handle(tUSDC, market.ERC20, "balanceOf", func(ethereum.CallMsg, []any) ([]byte, error) { return nil, errors.New("rpc down") })
	c, _ = New(Config{Operator: operator, MaxGas: 400_000, GasTrades: 5, InventoryAdapters: []common.Address{oracleSwap}}, chain, pricer{price: hashioPrice})
	if _, err := c.Check(context.Background(), sell(1)); err == nil {
		t.Fatal("inventory read error swallowed")
	}
}

func TestNewValidates(t *testing.T) {
	chain := testutil.New(1)
	for name, cfg := range map[string]Config{
		"no operator": {MaxGas: 1, GasTrades: 1},
		"no max gas":  {Operator: operator, GasTrades: 1},
		"no trades":   {Operator: operator, MaxGas: 1},
	} {
		if _, err := New(cfg, chain, pricer{}); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	if _, err := New(Config{Operator: operator, MaxGas: 1, GasTrades: 1}, nil, pricer{}); err == nil {
		t.Error("nil chain accepted")
	}
}

// With SellGasTrades, a sell needs gas for that many trades while a buy still needs GasTrades: a balance below the buy
// reserve never strands a protective sell.
func TestSellGasReserve(t *testing.T) {
	chain := testutil.New(1)
	chain.Return(tUSDC, market.ERC20, "balanceOf", big.NewInt(55_000_000))
	chain.Return(tWBTC, market.ERC20, "balanceOf", big.NewInt(1e8))
	one := Reserve(hashioPrice, 400_000, 1)
	chain.Balances[operator] = new(big.Int).Mul(one, big.NewInt(2)) // two trades of gas
	c, err := New(Config{Operator: operator, MaxGas: 400_000, GasTrades: 5, SellGasTrades: 1, InventoryAdapters: []common.Address{oracleSwap}},
		chain, pricer{price: hashioPrice})
	if err != nil {
		t.Fatal(err)
	}
	got, err := c.Check(context.Background(), sell(9_200_000))
	if err != nil || names(got) != "gas-price=ok,operator-gas-low=ok,adapter-inventory=ok" {
		t.Fatalf("sell: %s %v", names(got), err)
	}
	buy := policy.PreflightRequest{Side: "buy", Adapter: oracleSwap, TokenIn: tUSDC, TokenOut: tWBTC,
		AmountIn: big.NewInt(10_000_000), MinAmountOut: big.NewInt(9000), ExpectedOut: big.NewInt(9500)}
	got, err = c.Check(context.Background(), buy)
	if err != nil || names(got) != "gas-price=ok,operator-gas-low=fail" || !strings.Contains(got[1].Detail, "for 5 trades") {
		t.Fatalf("buy: %s %v", names(got), err)
	}
	// Without SellGasTrades, sells keep the full reserve, as before.
	c, _ = New(Config{Operator: operator, MaxGas: 400_000, GasTrades: 5}, chain, pricer{price: hashioPrice})
	if got, _ := c.Check(context.Background(), sell(9_200_000)); names(got) != "gas-price=ok,operator-gas-low=fail" {
		t.Fatalf("default sell: %s", names(got))
	}
	if _, err := New(Config{Operator: operator, MaxGas: 400_000, GasTrades: 2, SellGasTrades: 3}, chain, pricer{price: hashioPrice}); err == nil {
		t.Fatal("sell reserve above the buy reserve accepted")
	}
}
