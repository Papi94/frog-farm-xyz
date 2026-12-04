// Package preflight runs operational checks on a swap the policy would make, before it is simulated or signed:
//
//   - gas-price: the executor can price the transaction within the configured fee cap;
//   - operator-gas-low: the operator holds enough native gas for N trades at maxGas and the current price;
//   - adapter-inventory: an adapter that fills from its own inventory, such as the demo OracleSwapAdapter, holds at
//     least the trade's expected output of tokenOut.
//
// A failing check turns the swap into a hold whose reason code is the check name, so the audit log and signed
// reports say why the Farmhand did not trade. Every read is a read-only call.
package preflight

import (
	"context"
	"errors"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
)

// Check names. They double as hold reason codes.
const (
	CheckGasPrice         = "gas-price"
	CheckOperatorGas      = "operator-gas-low"
	CheckAdapterInventory = "adapter-inventory"
)

// Chain is the read access the checks need. *ethclient.Client satisfies it.
type Chain interface {
	BalanceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (*big.Int, error)
	CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
}

// Pricer returns the most the executor would pay per gas now. *exec.Executor satisfies it.
type Pricer interface {
	GasPrice(ctx context.Context) (price, tip *big.Int, err error)
}

// Config configures the checks.
type Config struct {
	// Operator is the address that pays gas.
	Operator common.Address
	// MaxGas is the gas cap per transaction, the most one trade can use.
	MaxGas uint64
	// GasTrades is how many trades' worth of gas the operator must hold. It must be at least 1.
	GasTrades uint64
	// SellGasTrades, when set, is the reserve for sells instead: at least 1 and at most GasTrades. The hosted runner
	// sets it to 1, so a gas balance too low for buys still pays for a protective sell. Zero uses GasTrades.
	SellGasTrades uint64
	// InventoryAdapters are adapters that pay out from their own token balance.
	InventoryAdapters []common.Address
}

// Checker runs the checks. It satisfies policy.Preflight.
type Checker struct {
	cfg       Config
	chain     Chain
	pricer    Pricer
	inventory map[common.Address]bool
}

// New validates the configuration.
func New(cfg Config, chain Chain, pricer Pricer) (*Checker, error) {
	if chain == nil || pricer == nil {
		return nil, errors.New("preflight needs a chain and a gas pricer")
	}
	if cfg.Operator == (common.Address{}) || cfg.MaxGas == 0 || cfg.GasTrades == 0 {
		return nil, errors.New("preflight needs an operator, maxGas, and at least one trade of gas")
	}
	if cfg.SellGasTrades > cfg.GasTrades {
		return nil, errors.New("preflight sell gas reserve is above the buy reserve")
	}
	inv := map[common.Address]bool{}
	for _, a := range cfg.InventoryAdapters {
		inv[a] = true
	}
	return &Checker{cfg: cfg, chain: chain, pricer: pricer, inventory: inv}, nil
}

// Check runs the checks in order and stops at the first failure. Errors are chain read failures.
func (c *Checker) Check(ctx context.Context, r policy.PreflightRequest) ([]policy.Check, error) {
	var out []policy.Check
	price, _, err := c.pricer.GasPrice(ctx)
	if err != nil {
		return append(out, policy.Check{Name: CheckGasPrice, OK: false, Detail: err.Error()}), nil
	}
	out = append(out, policy.Check{Name: CheckGasPrice, OK: true})

	trades := c.cfg.GasTrades
	if r.Side == "sell" && c.cfg.SellGasTrades > 0 {
		trades = c.cfg.SellGasTrades
	}
	need := Reserve(price, c.cfg.MaxGas, trades)
	bal, err := c.chain.BalanceAt(ctx, c.cfg.Operator, nil)
	if err != nil {
		return nil, fmt.Errorf("read operator balance: %w", err)
	}
	ok := bal.Cmp(need) >= 0
	out = append(out, policy.Check{Name: CheckOperatorGas, OK: ok, Detail: fmt.Sprintf(
		"operator holds %s wei, needs %s wei for %d trades at maxGas %d and %s wei per gas",
		bal, need, trades, c.cfg.MaxGas, price)})
	if !ok {
		return out, nil
	}

	if c.inventory[r.Adapter] {
		if r.ExpectedOut == nil || r.ExpectedOut.Sign() <= 0 {
			return append(out, policy.Check{Name: CheckAdapterInventory, OK: false, Detail: "expected output unknown"}), nil
		}
		inv, err := c.balanceOf(ctx, r.TokenOut, r.Adapter)
		if err != nil {
			return nil, fmt.Errorf("read adapter inventory: %w", err)
		}
		out = append(out, policy.Check{Name: CheckAdapterInventory, OK: inv.Cmp(r.ExpectedOut) >= 0, Detail: fmt.Sprintf(
			"adapter holds %s of token %s, expected output %s", inv, r.TokenOut.Hex(), r.ExpectedOut)})
	}
	return out, nil
}

// Reserve is the operator gas reserve: trades transactions at maxGas each, priced at price wei per gas.
func Reserve(price *big.Int, maxGas, trades uint64) *big.Int {
	need := new(big.Int).Mul(price, new(big.Int).SetUint64(maxGas))
	return need.Mul(need, new(big.Int).SetUint64(trades))
}

func (c *Checker) balanceOf(ctx context.Context, token, owner common.Address) (*big.Int, error) {
	data, err := market.ERC20.Pack("balanceOf", owner)
	if err != nil {
		return nil, err
	}
	raw, err := c.chain.CallContract(ctx, ethereum.CallMsg{To: &token, Data: data}, nil)
	if err != nil {
		return nil, err
	}
	vals, err := market.ERC20.Unpack("balanceOf", raw)
	if err != nil {
		return nil, err
	}
	return vals[0].(*big.Int), nil
}
