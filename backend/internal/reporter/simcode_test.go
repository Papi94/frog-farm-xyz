package reporter

import (
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

func TestSimulationErrorCodeNamesGuardRevert(t *testing.T) {
	cases := []struct {
		name string
		x    *exec.Result
		want string
	}{
		{"guard code", &exec.Result{Status: exec.StatusSimulationFailed,
			Simulation: &exec.Simulation{Error: "PoolSpotTwapDeviation(...)", ErrorCode: vault.CodePoolSpotTwapDeviation}},
			vault.CodePoolSpotTwapDeviation},
		{"no code", &exec.Result{Status: exec.StatusSimulationFailed, Simulation: &exec.Simulation{Error: "BudgetExceeded"}},
			exec.StatusSimulationFailed},
		{"invalid code falls back", &exec.Result{Status: exec.StatusSimulationFailed,
			Simulation: &exec.Simulation{ErrorCode: "Not A Code"}}, exec.StatusSimulationFailed},
		{"rate limit wins", &exec.Result{Status: exec.StatusSimulationFailed, RateLimitedUntil: 1_800_000_000,
			Simulation: &exec.Simulation{ErrorCode: vault.CodeOutputBelowFloor}}, "rate-limited"},
	}
	for _, c := range cases {
		var tk tick
		summarizeExecution(&tk, c.x)
		if tk.simulation.OK || tk.simulation.ErrorCode != c.want {
			t.Errorf("%s: errorCode %q, want %q", c.name, tk.simulation.ErrorCode, c.want)
		}
	}
}
