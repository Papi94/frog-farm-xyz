package agent

import (
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

// Hold codes of the execute_trade fee guard.
const (
	// HoldFeeCapNotPinned: the binary pins no fee cap for this chain, so it never signs there.
	HoldFeeCapNotPinned = "fee-cap-not-pinned"
	// HoldGasPriceAboveCap: the legacy gas price, or the EIP-1559 base fee, is above the fee cap. The agent does not
	// underpay a legacy relay and does not sign a transaction that cannot be included.
	HoldGasPriceAboveCap = "gas-price-above-cap"
	// HoldGasCostAboveBudget: gas limit × signed fee cap, plus the L1 data fee estimate on an OP-stack chain, is above
	// the per-trade fee budget.
	HoldGasCostAboveBudget = "gas-cost-above-budget"
)

// FeeCap is the most execute_trade pays for gas on one chain. MaxFeePerGasWei bounds the signed legacy gas price or
// EIP-1559 maxFeePerGas; MaxTradeFeeWei bounds ExecuteGasLimit × that price plus, on an OP-stack chain such as Base,
// the L1 data fee the sequencer charges on top of the execution gas (l1fee.go).
type FeeCap struct {
	MaxFeePerGasWei *big.Int
	MaxTradeFeeWei  *big.Int
	// L1DataFee marks an OP-stack chain: every execute pays an L1 data fee, estimated from L1FeeOracle's getL1Fee
	// before signing. With L1DataFee set and no oracle, every execute_trade holds with l1-fee-unavailable.
	L1DataFee   bool
	L1FeeOracle common.Address
}

// pinnedFeeCaps are the hard ceilings compiled into this binary, by chain ID. The per-gas caps match the house
// executor's execution.maxFeePerGasWei for the same chain (backend/config/hedera-testnet.json, base-sepolia.json),
// and each budget is the pinned ExecuteGasLimit at that cap. An operator can only lower them (GuardOptions). They are
// kept out of Chain so the published manifest does not change.
var pinnedFeeCaps = map[uint64]FeeCap{
	// Hedera testnet: eth_gasPrice is in weibars; hashio quotes about 1.8e12. 320,000 gas × 4e12 = 1.28 HBAR.
	296: {MaxFeePerGasWei: big.NewInt(4_000_000_000_000), MaxTradeFeeWei: big.NewInt(1_280_000_000_000_000_000)},
	// Base Sepolia: 1 gwei, far above the usual base fee. 600,000 gas × 1 gwei = 0.0006 ETH, and the L1 data fee
	// estimate shares that budget, so a quote at the full cap holds once any L1 fee is added.
	84532: {MaxFeePerGasWei: big.NewInt(1_000_000_000), MaxTradeFeeWei: big.NewInt(600_000_000_000_000),
		L1DataFee: true, L1FeeOracle: OPStackGasPriceOracle},
}

// PinnedFeeCap returns the hard fee ceiling for a chain, or false when the binary pins none.
func PinnedFeeCap(chainID uint64) (FeeCap, bool) {
	c, ok := pinnedFeeCaps[chainID]
	if !ok {
		return FeeCap{}, false
	}
	return FeeCap{MaxFeePerGasWei: new(big.Int).Set(c.MaxFeePerGasWei), MaxTradeFeeWei: new(big.Int).Set(c.MaxTradeFeeWei),
		L1DataFee: c.L1DataFee, L1FeeOracle: c.L1FeeOracle}, true
}

// resolveFeeCap returns the effective fee cap: the pinned one, lowered by the operator's overrides. An override must
// be positive and at most the pinned value. A chain with no pinned cap resolves to an empty FeeCap, and every
// execute_trade there holds with fee-cap-not-pinned.
func resolveFeeCap(chainID uint64, maxFee, maxTradeFee *big.Int) (FeeCap, error) {
	pinned, ok := PinnedFeeCap(chainID)
	if !ok {
		if maxFee != nil || maxTradeFee != nil {
			return FeeCap{}, fmt.Errorf("agent: chain %d has no pinned fee cap to lower", chainID)
		}
		return FeeCap{}, nil
	}
	for _, o := range []struct {
		name     string
		v, limit *big.Int
		dst      **big.Int
	}{
		{"max fee per gas", maxFee, pinned.MaxFeePerGasWei, &pinned.MaxFeePerGasWei},
		{"max trade fee", maxTradeFee, pinned.MaxTradeFeeWei, &pinned.MaxTradeFeeWei},
	} {
		if o.v == nil {
			continue
		}
		if o.v.Sign() <= 0 {
			return FeeCap{}, fmt.Errorf("agent: %s must be a positive wei amount", o.name)
		}
		if o.v.Cmp(o.limit) > 0 {
			return FeeCap{}, fmt.Errorf("agent: %s %s wei is above the pinned ceiling %s wei for chain %d", o.name, o.v, o.limit, chainID)
		}
		*o.dst = new(big.Int).Set(o.v)
	}
	return pinned, nil
}

// capFee applies the fee cap to a quote, like the house executor (internal/exec Executor.GasPrice). A legacy quote
// above the cap holds: a legacy relay rejects an underpriced transaction, so the agent never lowers it.
// An EIP-1559 quote is clipped to the cap and its tip, when there is one (practice
// mode prices without a tip), to the clipped fee cap; it holds only when the base fee is already above the cap. Then
// gasLimit × the signed fee cap must be within the trade budget; on an OP-stack chain execute_trade checks the budget
// again with the L1 data fee added (withinBudget). The returned price and tip are what the transaction is signed with.
func capFee(c FeeCap, legacy bool, gasLimit uint64, price, tip *big.Int, head *types.Header) (outPrice, outTip *big.Int, hold string) {
	if c.MaxFeePerGasWei == nil || c.MaxTradeFeeWei == nil {
		return nil, nil, HoldFeeCapNotPinned
	}
	outPrice = new(big.Int).Set(price)
	if legacy {
		if outPrice.Cmp(c.MaxFeePerGasWei) > 0 {
			return nil, nil, HoldGasPriceAboveCap
		}
	} else {
		if head != nil && head.BaseFee != nil && head.BaseFee.Cmp(c.MaxFeePerGasWei) > 0 {
			return nil, nil, HoldGasPriceAboveCap
		}
		if outPrice.Cmp(c.MaxFeePerGasWei) > 0 {
			outPrice.Set(c.MaxFeePerGasWei)
		}
		if tip != nil {
			outTip = new(big.Int).Set(tip)
			if outTip.Cmp(outPrice) > 0 {
				outTip.Set(outPrice)
			}
		}
	}
	if !withinBudget(c, gasLimit, outPrice, nil) {
		return nil, nil, HoldGasCostAboveBudget
	}
	return outPrice, outTip, ""
}

// withinBudget reports whether gasLimit × price + l1Fee is at most the per-trade fee budget. A nil l1Fee is zero.
func withinBudget(c FeeCap, gasLimit uint64, price, l1Fee *big.Int) bool {
	cost := new(big.Int).Mul(price, new(big.Int).SetUint64(gasLimit))
	if l1Fee != nil {
		cost.Add(cost, l1Fee)
	}
	return cost.Cmp(c.MaxTradeFeeWei) <= 0
}

// CheckFeeCap reports whether operator overrides are valid for a chain: positive and at most the pinned ceiling.
// frogfarm-agent calls it to refuse a bad flag before any network access.
func CheckFeeCap(chainID uint64, maxFeePerGasWei, maxTradeFeeWei *big.Int) error {
	_, err := resolveFeeCap(chainID, maxFeePerGasWei, maxTradeFeeWei)
	return err
}
