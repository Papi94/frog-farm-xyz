package main

import (
	"fmt"
	"math/big"
	"strings"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
)

// Environment fallbacks of --max-fee-per-gas-wei and --max-trade-fee-wei.
const (
	EnvMaxFeePerGasWei = "FROGFARM_AGENT_MAX_FEE_PER_GAS_WEI"
	EnvMaxTradeFeeWei  = "FROGFARM_AGENT_MAX_TRADE_FEE_WEI"
)

// feeGuards reads the execute_trade fee overrides: each flag, else its environment variable, else the chain's pinned
// value. An override can only lower the pinned ceiling (agent.PinnedFeeCap); anything else is a usage error.
func feeGuards(chainID uint64, maxFeeFlag, maxTradeFeeFlag string, getenv func(string) string) (agent.GuardOptions, error) {
	var g agent.GuardOptions
	for _, f := range []struct {
		flag, env, value string
		set              func(n *big.Int) error
	}{
		{"--max-fee-per-gas-wei", EnvMaxFeePerGasWei, maxFeeFlag, func(n *big.Int) error {
			g.MaxFeePerGasWei = n
			return agent.CheckFeeCap(chainID, n, nil)
		}},
		{"--max-trade-fee-wei", EnvMaxTradeFeeWei, maxTradeFeeFlag, func(n *big.Int) error {
			g.MaxTradeFeeWei = n
			return agent.CheckFeeCap(chainID, nil, n)
		}},
	} {
		v, name := strings.TrimSpace(f.value), f.flag
		if v == "" {
			v, name = strings.TrimSpace(getenv(f.env)), "$"+f.env
		}
		if v == "" {
			continue
		}
		n, ok := new(big.Int).SetString(v, 10)
		if !ok || n.Sign() <= 0 {
			return g, fmt.Errorf("%s must be a positive decimal wei amount", name)
		}
		if err := f.set(n); err != nil {
			return g, fmt.Errorf("%s: %w", name, err)
		}
	}
	return g, nil
}
