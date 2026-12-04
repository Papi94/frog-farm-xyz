package rangeorder

import (
	"math/big"
	"sort"
)

// HoldReason is a typed reason for not placing an order. Every refusal carries one, so the journal and the signed
// hold report never need free text.
type HoldReason string

// Range-order hold reasons. The first group is from the range-order rulebook; the rest reuse the shared hold codes
// with the same meaning.
const (
	HoldOrderResting     HoldReason = "order-resting"            // one resting order per side
	HoldPoolOffOracle    HoldReason = "pool-off-oracle"          // R31
	HoldOrderTooSmall    HoldReason = "order-too-small"          // R32; never a silent switch to a swap
	HoldKeeperDown       HoldReason = "keeper-down"              // R36
	HoldUnwatchedLimit   HoldReason = "unwatched-exposure-limit" // open notional would exceed the unwatched limit
	HoldRepostLimit      HoldReason = "order-repost-limit"       // re-posts in one lean episode used up, or same tick as a cancel
	HoldWaitingForChain  HoldReason = "waiting-for-chain"        // orders not rebuilt from chain, or the monitor is behind
	HoldSimulationFailed HoldReason = "simulation-failed"        // the final eth_call of openPosition reverted

	HoldMarketClosed      HoldReason = "market-closed" // R37
	HoldPriceStale        HoldReason = "price-stale"
	HoldPermitExpired     HoldReason = "permit-expired"
	HoldBudgetSpent       HoldReason = "budget-spent"
	HoldWindow            HoldReason = "window"
	HoldOperatorGasLow    HoldReason = "operator-gas-low"
	HoldConfigError       HoldReason = "config-error"
	HoldRuleBlock         HoldReason = "rule-block"
	HoldGuardPaused       HoldReason = "guard-paused"
	HoldGuardParked       HoldReason = "guard-parked"
	HoldBuysPaused        HoldReason = "buys-paused"
	HoldWaitingForIndexer HoldReason = "waiting-for-indexer"
)

var holdReasons = map[HoldReason]bool{
	HoldOrderResting: true, HoldPoolOffOracle: true, HoldOrderTooSmall: true, HoldKeeperDown: true,
	HoldUnwatchedLimit: true, HoldRepostLimit: true, HoldWaitingForChain: true, HoldSimulationFailed: true,
	HoldMarketClosed: true, HoldPriceStale: true, HoldPermitExpired: true, HoldBudgetSpent: true, HoldWindow: true,
	HoldOperatorGasLow: true, HoldConfigError: true, HoldRuleBlock: true, HoldGuardPaused: true, HoldGuardParked: true,
	HoldBuysPaused: true, HoldWaitingForIndexer: true,
}

// Valid reports whether r is a known hold reason.
func (r HoldReason) Valid() bool { return holdReasons[r] }

// HoldReasons lists every hold reason, sorted.
func HoldReasons() []HoldReason {
	out := make([]HoldReason, 0, len(holdReasons))
	for r := range holdReasons {
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// Rule ids of the range-order rulebook.
const (
	RulePlace       = "R30" // band placement
	RulePoolSanity  = "R31"
	RuleGas         = "R32"
	RuleTTL         = "R33"
	RuleSideBlocked = "R34"
	RuleShareFilled = "R35"
	RuleKeeper      = "R36"
	RuleSession     = "R37"
	// Stage ids for checks outside the R30–R37 rows.
	StageSafety = "S2"
	StageFinal  = "S10"
)

// Hold is a refusal to place an order, with the rule that decided it and the typed figures the journal shows.
type Hold struct {
	Reason    HoldReason
	DecidedBy string
	Side      Side

	GapBps        int64    // pool-off-oracle: the larger observed gap
	LimitBps      int64    // pool-off-oracle: the runner's limit
	NotionalE6    *big.Int // order-too-small, unwatched-exposure-limit
	MinimumE6     *big.Int // order-too-small: the minimum order, or the limit for unwatched exposure
	GasE6         *big.Int // order-too-small, operator-gas-low: estimated gas for open plus close
	HeartbeatAgeS int64    // keeper-down: -1 when no heartbeat was read
}

// Error lets a Hold travel as an error where convenient.
func (h *Hold) Error() string { return "hold " + string(h.Reason) + " by " + h.DecidedBy }

// RuleCheck is one row of the R30–R37 assessment, by id and outcome only.
type RuleCheck struct {
	ID string `json:"id"`
	OK bool   `json:"ok"`
}
