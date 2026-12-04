package rangeorder

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// Duration is a time.Duration that reads and writes JSON as a Go duration string such as "30s".
type Duration time.Duration

// D returns the time.Duration.
func (d Duration) D() time.Duration { return time.Duration(d) }

// MarshalJSON writes the duration string.
func (d Duration) MarshalJSON() ([]byte, error) { return json.Marshal(time.Duration(d).String()) }

// UnmarshalJSON reads a duration string.
func (d *Duration) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return errors.New("duration must be a string such as \"30s\"")
	}
	v, err := time.ParseDuration(s)
	if err != nil {
		return err
	}
	*d = Duration(v)
	return nil
}

// Params are the runner's operating numbers. Every value marked "pending study" is a placeholder until the
// range-order quant study (Q1–Q11) lands; the vault's grant bounds always apply on top, and the runner only ever
// tightens them.
type Params struct {
	// NearOffsetBps is d_near (Q1, pending study): how far the band's near edge sits from the anchor price.
	NearOffsetBps int32 `json:"nearOffsetBps"`
	// WidthBps is w (Q2, pending study): the band width, snapped away from the price to the pool's tick spacing.
	WidthBps int32 `json:"widthBps"`
	// TTL is the order time limit (Q3, pending study). R33 cancels an order this old. It is capped by the grant's
	// maxPositionAge.
	TTL Duration `json:"ttl"`
	// MaxPoolGapBps is Y_runner (Q4, pending study): R31 holds when the pool is further than this from Chainlink or
	// REF. It must be below the grant's on-chain maxPoolDeviationBps.
	MaxPoolGapBps int64 `json:"maxPoolGapBps"`
	// CollectWithin is N (Q6, pending study): the target time from a full cross to collection. Breaches are counted
	// and reported.
	CollectWithin Duration `json:"collectWithin"`
	// PreferredFeePips is the preferred fee tier (Q7, pending study) when several grants cover one side.
	PreferredFeePips uint32 `json:"preferredFeePips"`
	// GasCapBps is G (Q8, pending study): R32 holds when estimated gas for open plus close exceeds this share of the
	// order's notional.
	GasCapBps int64 `json:"gasCapBps"`
	// MinOrderUsdE6 is the minimum order notional (Q8, pending study).
	MinOrderUsdE6 int64 `json:"minOrderUsdE6"`
	// MaxRepostsPerEpisode bounds re-posts within one lean episode (derived from Q10, pending study).
	MaxRepostsPerEpisode int `json:"maxRepostsPerEpisode"`

	// KeeperInterval is K, the keeper's pass interval. R36 holds when its heartbeat is older than
	// KeeperStaleMultiple × K.
	KeeperInterval      Duration `json:"keeperInterval"`
	KeeperStaleMultiple int      `json:"keeperStaleMultiple"`
	// MonitorStaleAfter is H: an order is unwatched when the runner's last successful poll is older than this.
	// Placement waits until the monitor is current.
	MonitorStaleAfter Duration `json:"monitorStaleAfter"`
	// MaxUnwatchedUsdE6 bounds the total mint-time notional of this Farmhand's open orders, the most that can be left
	// unwatched if the runner stops right after a placement.
	MaxUnwatchedUsdE6 int64 `json:"maxUnwatchedUsdE6"`
	// DailyGasBudgetUsdE6 is the per-Farmhand daily gas budget (UTC days). Closing every open order is always
	// reserved before a new open.
	DailyGasBudgetUsdE6 int64 `json:"dailyGasBudgetUsdE6"`
	// OpenGasUnits and CloseGasUnits estimate L2 gas for one open and one close.
	OpenGasUnits  uint64 `json:"openGasUnits"`
	CloseGasUnits uint64 `json:"closeGasUnits"`
	// FeeCollectDustUsdE6: a separate collectFees runs only for an order resting longer than TTL/2 with uncollected
	// fees above this value.
	FeeCollectDustUsdE6 int64 `json:"feeCollectDustUsdE6"`
	// MaxOracleAge and MaxRefAge bound the age of the Chainlink round and the REF price at placement.
	MaxOracleAge Duration `json:"maxOracleAge"`
	MaxRefAge    Duration `json:"maxRefAge"`
	// DeadlineSeconds is the deadline passed to openPosition and closePosition.
	DeadlineSeconds int64 `json:"deadlineSeconds"`
}

// DefaultParams returns the documented defaults. Values from the quant study are pending study.
func DefaultParams() Params {
	return Params{
		NearOffsetBps:        30,                           // Q1, pending study
		WidthBps:             50,                           // Q2, pending study
		TTL:                  Duration(24 * time.Hour),     // Q3, pending study
		MaxPoolGapBps:        30,                           // Q4, pending study
		CollectWithin:        Duration(10 * time.Minute),   // Q6, pending study
		PreferredFeePips:     500,                          // Q7, pending study
		GasCapBps:            100,                          // Q8, pending study
		MinOrderUsdE6:        10_000_000,                   // Q8, pending study: $10
		MaxRepostsPerEpisode: 2,                            // Q10-derived, pending study
		KeeperInterval:       Duration(30 * time.Second),   // spec default K
		KeeperStaleMultiple:  2,                            // R36: 2K
		MonitorStaleAfter:    Duration(60 * time.Second),   // H: 2 × the block poll, at least 60 s
		MaxUnwatchedUsdE6:    100_000_000,                  // $100
		DailyGasBudgetUsdE6:  2_000_000,                    // $2 per Farmhand per day
		OpenGasUnits:         500_000,                      // until gas snapshots exist
		CloseGasUnits:        350_000,                      // until gas snapshots exist
		FeeCollectDustUsdE6:  250_000,                      // $0.25
		MaxOracleAge:         Duration(3900 * time.Second), // heartbeat plus a margin
		MaxRefAge:            Duration(900 * time.Second),
		DeadlineSeconds:      120,
	}
}

// Validate checks the parameters on their own. Checks against a grant happen at planning time, where a mismatch is
// a config-error hold.
func (p Params) Validate() error {
	switch {
	case p.NearOffsetBps < 1 || p.NearOffsetBps > 2_500:
		return errors.New("nearOffsetBps must be within [1, 2500]")
	case p.WidthBps < 1 || p.WidthBps > 2_000:
		return errors.New("widthBps must be within [1, 2000]")
	case p.TTL.D() < time.Minute:
		return errors.New("ttl must be at least 1m")
	case p.MaxPoolGapBps < 1 || p.MaxPoolGapBps > 500:
		return errors.New("maxPoolGapBps must be within [1, 500]")
	case p.CollectWithin.D() <= 0:
		return errors.New("collectWithin must be positive")
	case p.GasCapBps < 1 || p.GasCapBps > 10_000:
		return errors.New("gasCapBps must be within [1, 10000]")
	case p.MinOrderUsdE6 < 1:
		return errors.New("minOrderUsdE6 must be positive")
	case p.MaxRepostsPerEpisode < 0:
		return errors.New("maxRepostsPerEpisode must not be negative")
	case p.KeeperInterval.D() < time.Second:
		return errors.New("keeperInterval must be at least 1s")
	case p.KeeperStaleMultiple < 1:
		return errors.New("keeperStaleMultiple must be at least 1")
	case p.MonitorStaleAfter.D() < time.Second:
		return errors.New("monitorStaleAfter must be at least 1s")
	case p.MaxUnwatchedUsdE6 < 1:
		return errors.New("maxUnwatchedUsdE6 must be positive")
	case p.DailyGasBudgetUsdE6 < 1:
		return errors.New("dailyGasBudgetUsdE6 must be positive")
	case p.OpenGasUnits == 0 || p.CloseGasUnits == 0:
		return errors.New("openGasUnits and closeGasUnits must be positive")
	case p.FeeCollectDustUsdE6 < 0:
		return errors.New("feeCollectDustUsdE6 must not be negative")
	case p.MaxOracleAge.D() <= 0 || p.MaxRefAge.D() <= 0:
		return errors.New("maxOracleAge and maxRefAge must be positive")
	case p.DeadlineSeconds < 30 || p.DeadlineSeconds > 3600:
		return errors.New("deadlineSeconds must be within [30, 3600]")
	}
	return nil
}

// KeeperStaleAfter is the heartbeat age at which R36 holds.
func (p Params) KeeperStaleAfter() time.Duration {
	return time.Duration(p.KeeperStaleMultiple) * p.KeeperInterval.D()
}

// GrantConfig is one position grant the runner may post through. The planner holds with config-error unless the
// venue and side match the grant and the configured pool is the grant's pool: the v3 pool address, or the v4 PoolId,
// must equal the vault's positionGrantPoolId. Token decimals come from this configuration and are not read from the
// tokens, so they must be set correctly.
type GrantConfig struct {
	GrantID       *big.Int       `json:"grantId"`
	Side          string         `json:"side"` // "buy" or "sell"
	Venue         string         `json:"venue"`
	Pool          common.Address `json:"pool"`             // v3: the pool; v4: the StateView
	PoolID        common.Hash    `json:"poolId,omitempty"` // v4 only
	AssetDecimals uint8          `json:"assetDecimals"`
	QuoteDecimals uint8          `json:"quoteDecimals"`
}

// SideValue parses Side.
func (g GrantConfig) SideValue() (Side, error) {
	switch g.Side {
	case "buy":
		return SideBuy, nil
	case "sell":
		return SideSell, nil
	}
	return 0, fmt.Errorf("grant %v: side must be buy or sell", g.GrantID)
}

// VenueValue parses Venue.
func (g GrantConfig) VenueValue() (Venue, error) {
	switch g.Venue {
	case "uniswap-v3":
		return VenueUniswapV3, nil
	case "uniswap-v4":
		return VenueUniswapV4, nil
	}
	return 0, fmt.Errorf("grant %v: venue must be uniswap-v3 or uniswap-v4", g.GrantID)
}

// PoolRead returns the pool reference for tick reads.
func (g GrantConfig) PoolRead() (Pool, error) {
	v, err := g.VenueValue()
	if err != nil {
		return Pool{}, err
	}
	return Pool{Venue: v, Address: g.Pool, PoolID: g.PoolID}, nil
}

// Validate checks one grant entry.
func (g GrantConfig) Validate() error {
	if g.GrantID == nil || g.GrantID.Sign() <= 0 {
		return errors.New("grantId must be positive")
	}
	if _, err := g.SideValue(); err != nil {
		return err
	}
	v, err := g.VenueValue()
	if err != nil {
		return err
	}
	if g.Pool == (common.Address{}) {
		return fmt.Errorf("grant %v: pool address is required", g.GrantID)
	}
	if v == VenueUniswapV4 && g.PoolID == (common.Hash{}) {
		return fmt.Errorf("grant %v: a v4 grant needs its poolId", g.GrantID)
	}
	if g.AssetDecimals > 36 || g.QuoteDecimals > 36 {
		return fmt.Errorf("grant %v: decimals out of range", g.GrantID)
	}
	return nil
}
