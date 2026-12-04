package sources

import (
	"context"
	"fmt"
	"math/big"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// Caller is the RPC surface a Chainlink source needs. *ethclient.Client satisfies it.
type Caller interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
}

// AggregatorV3 selectors.
var (
	selDecimals        = []byte{0x31, 0x3c, 0xe5, 0x67} // decimals()
	selLatestRoundData = []byte{0xfe, 0xaf, 0x96, 0x8c} // latestRoundData()
)

// ChainlinkRound reads a Chainlink AggregatorV3 feed's latest round over any RPC. It checks the round the way the
// vault does: a positive answer, a round id, answeredInRound at or after the round, and an update time that is set
// and not in the future. The answer is normalised to 8 decimals. Freshness is the reading's MaxAge, which should be
// the feed's heartbeat plus a margin.
type ChainlinkRound struct {
	Caller Caller
	Feed   common.Address
	// Market names the reading, such as "BTC-USD".
	Market string
	// MaxAge defaults to 25 hours, the 24-hour heartbeat of most testnet feeds plus one hour.
	MaxAge time.Duration
	// ClockSkew is how far after now the round's update time may be: zero means DefaultClockSkew, negative none.
	ClockSkew time.Duration
	// Timeout bounds one call; Retries and Backoff retry failed calls.
	Timeout time.Duration
	Retries int
	Backoff time.Duration
	Now     func() time.Time
	Sleep   func(ctx context.Context, d time.Duration) error

	mu       sync.Mutex
	decimals *uint8
}

// NewChainlinkRound returns a source with default timeouts and retries.
func NewChainlinkRound(c Caller, feed common.Address, market string, maxAge time.Duration) *ChainlinkRound {
	return &ChainlinkRound{Caller: c, Feed: feed, Market: market, MaxAge: maxAge, Timeout: DefaultTimeout, Retries: DefaultRetries, Backoff: DefaultBackoff}
}

// Name is the signal key, such as "chainlink.round/BTC-USD".
func (s *ChainlinkRound) Name() string { return sdk.SignalKey(sdk.RoleChainlinkRound, s.Market) }

// Fetch reads the latest round.
func (s *ChainlinkRound) Fetch(ctx context.Context) (sdk.Reading[sdk.Round], error) {
	var zero sdk.Reading[sdk.Round]
	if s.Caller == nil || s.Feed == (common.Address{}) || !productPattern.MatchString(s.Market) {
		return zero, fmt.Errorf("%w: chainlink source not configured", ErrFetch)
	}
	now := clock(s.Now)
	dec, err := s.feedDecimals(ctx)
	if err != nil {
		return zero, err
	}
	out, err := s.call(ctx, selLatestRoundData)
	if err != nil {
		return zero, err
	}
	r, err := ParseLatestRoundDataSkew(out, dec, now, skewOr(s.ClockSkew))
	if err != nil {
		return zero, err
	}
	r.Feed = s.Feed.Hex()
	return sdk.Reading[sdk.Round]{Source: s.Name(), At: r.UpdatedAt, FetchedAt: now, MaxAge: orDefault(s.MaxAge, 25*time.Hour), Value: r}, nil
}

func (s *ChainlinkRound) feedDecimals(ctx context.Context) (uint8, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.decimals != nil {
		return *s.decimals, nil
	}
	out, err := s.call(ctx, selDecimals)
	if err != nil {
		return 0, err
	}
	d, err := ParseDecimals(out)
	if err != nil {
		return 0, err
	}
	s.decimals = &d
	return d, nil
}

func (s *ChainlinkRound) call(ctx context.Context, data []byte) ([]byte, error) {
	backoff := orDefault(s.Backoff, DefaultBackoff)
	var lastErr error
	for attempt := 0; ; attempt++ {
		cctx, cancel := context.WithTimeout(ctx, orDefault(s.Timeout, DefaultTimeout))
		to := s.Feed
		out, err := s.Caller.CallContract(cctx, ethereum.CallMsg{To: &to, Data: data}, nil)
		cancel()
		if err == nil {
			return out, nil
		}
		// RPC errors can quote the RPC URL, which may embed a key; keep only the category.
		lastErr = fmt.Errorf("%w: rpc call failed", ErrFetch)
		if attempt >= s.Retries || ctx.Err() != nil {
			return nil, lastErr
		}
		wait := backoff << attempt
		if wait > MaxBackoff {
			wait = MaxBackoff
		}
		sleep := s.Sleep
		if sleep == nil {
			sleep = (&HTTP{}).sleep
		}
		if sleep(ctx, wait) != nil {
			return nil, lastErr
		}
	}
}

// ParseDecimals decodes a decimals() return: one 32-byte word holding at most 36.
func ParseDecimals(out []byte) (uint8, error) {
	if len(out) != 32 {
		return 0, fmt.Errorf("%w: decimals() returned %d bytes", ErrFetch, len(out))
	}
	v := new(big.Int).SetBytes(out)
	if !v.IsUint64() || v.Uint64() > 36 {
		return 0, fmt.Errorf("%w: decimals out of range", ErrFetch)
	}
	return uint8(v.Uint64()), nil
}

// ParseLatestRoundData decodes and checks a latestRoundData() return: five 32-byte words (roundId uint80, answer
// int256, startedAt, updatedAt, answeredInRound uint80). An update time more than DefaultClockSkew after now is an
// error.
func ParseLatestRoundData(out []byte, decimals uint8, now time.Time) (sdk.Round, error) {
	return ParseLatestRoundDataSkew(out, decimals, now, DefaultClockSkew)
}

// ParseLatestRoundDataSkew is ParseLatestRoundData with a given clock skew.
func ParseLatestRoundDataSkew(out []byte, decimals uint8, now time.Time, skew time.Duration) (sdk.Round, error) {
	if len(out) != 160 {
		return sdk.Round{}, fmt.Errorf("%w: latestRoundData() returned %d bytes", ErrFetch, len(out))
	}
	word := func(i int) []byte { return out[i*32 : (i+1)*32] }
	uint80 := func(i int) (*big.Int, bool) {
		w := word(i)
		for _, b := range w[:22] {
			if b != 0 {
				return nil, false
			}
		}
		return new(big.Int).SetBytes(w), true
	}
	roundID, ok1 := uint80(0)
	answeredIn, ok2 := uint80(4)
	if !ok1 || !ok2 {
		return sdk.Round{}, fmt.Errorf("%w: round id out of range", ErrFetch)
	}
	if word(1)[0]&0x80 != 0 {
		return sdk.Round{}, fmt.Errorf("%w: negative answer", ErrFetch)
	}
	answer := new(big.Int).SetBytes(word(1))
	updated := new(big.Int).SetBytes(word(3))
	switch {
	case roundID.Sign() == 0:
		return sdk.Round{}, fmt.Errorf("%w: round id is zero", ErrFetch)
	case answer.Sign() <= 0:
		return sdk.Round{}, fmt.Errorf("%w: answer is not positive", ErrFetch)
	case answeredIn.Cmp(roundID) < 0:
		return sdk.Round{}, fmt.Errorf("%w: round answered in an earlier round", ErrFetch)
	case !updated.IsInt64() || updated.Sign() == 0:
		return sdk.Round{}, fmt.Errorf("%w: round has no update time", ErrFetch)
	}
	at := time.Unix(updated.Int64(), 0).UTC()
	if at.After(now.Add(max(skew, 0))) {
		return sdk.Round{}, fmt.Errorf("%w: round update time is in the future", ErrFetch)
	}
	e8, err := sdk.ScaleToE8(answer, decimals)
	if err != nil || e8 <= 0 {
		return sdk.Round{}, fmt.Errorf("%w: answer out of range", ErrFetch)
	}
	return sdk.Round{RoundID: roundID.String(), AnswerE8: e8, Decimals: decimals, UpdatedAt: at}, nil
}
