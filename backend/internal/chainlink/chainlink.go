// Package chainlink reads Chainlink AggregatorV3 rounds through read-only eth_call: the latest round, a round by id,
// and the round that was current at a given time. It never needs an archive node: the round current at time t is the
// latest round with updatedAt <= t, found by binary search over the current phase's round ids, which is what a browser
// can re-check with getRoundData alone.
package chainlink

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
)

const aggregatorABI = `[
 {"type":"function","name":"decimals","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"uint8"}]},
 {"type":"function","name":"latestRoundData","stateMutability":"view","inputs":[],"outputs":[
  {"name":"roundId","type":"uint80"},{"name":"answer","type":"int256"},{"name":"startedAt","type":"uint256"},
  {"name":"updatedAt","type":"uint256"},{"name":"answeredInRound","type":"uint80"}]},
 {"type":"function","name":"getRoundData","stateMutability":"view","inputs":[{"name":"_roundId","type":"uint80"}],"outputs":[
  {"name":"roundId","type":"uint80"},{"name":"answer","type":"int256"},{"name":"startedAt","type":"uint256"},
  {"name":"updatedAt","type":"uint256"},{"name":"answeredInRound","type":"uint80"}]}
]`

var aggregator = func() abi.ABI {
	a, err := abi.JSON(strings.NewReader(aggregatorABI))
	if err != nil {
		panic(err)
	}
	return a
}()

// Caller performs read-only calls. *ethclient.Client satisfies it.
type Caller interface {
	CallContract(ctx context.Context, msg ethereum.CallMsg, blockNumber *big.Int) ([]byte, error)
}

// Round is one complete Chainlink round.
type Round struct {
	Feed      common.Address `json:"feed"`
	ID        *big.Int       `json:"roundId"`
	Answer    *big.Int       `json:"answer"`
	Decimals  uint8          `json:"decimals"`
	UpdatedAt time.Time      `json:"updatedAt"`
}

// AnswerE8 is the answer scaled to 8 decimals, or 0 if it does not fit.
func (r Round) AnswerE8() int64 {
	if r.Answer == nil || r.Answer.Sign() <= 0 {
		return 0
	}
	v := new(big.Int).Set(r.Answer)
	switch {
	case r.Decimals > 8:
		v.Quo(v, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(r.Decimals-8)), nil))
	case r.Decimals < 8:
		v.Mul(v, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(8-r.Decimals)), nil))
	}
	if !v.IsInt64() {
		return 0
	}
	return v.Int64()
}

// Errors callers can match. Every read failure leaves the price unknown.
var (
	ErrIncomplete = errors.New("chainlink round is incomplete or non-positive")
	ErrNoRound    = errors.New("no chainlink round was current at that time")
)

// MaxSearchCalls bounds the getRoundData calls of one RoundAt search.
const MaxSearchCalls = 64

// Reader reads rounds. It caches decimals and rounds by id; rounds are immutable once complete.
type Reader struct {
	c      Caller
	mu     sync.Mutex
	dec    map[common.Address]uint8
	rounds map[string]Round
}

// NewReader returns a round reader.
func NewReader(c Caller) *Reader {
	return &Reader{c: c, dec: map[common.Address]uint8{}, rounds: map[string]Round{}}
}

func (r *Reader) call(ctx context.Context, feed common.Address, method string, args ...any) ([]any, error) {
	data, err := aggregator.Pack(method, args...)
	if err != nil {
		return nil, err
	}
	out, err := r.c.CallContract(ctx, ethereum.CallMsg{To: &feed, Data: data}, nil)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", method, err)
	}
	vals, err := aggregator.Unpack(method, out)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", method, err)
	}
	return vals, nil
}

func (r *Reader) decimals(ctx context.Context, feed common.Address) (uint8, error) {
	r.mu.Lock()
	d, ok := r.dec[feed]
	r.mu.Unlock()
	if ok {
		return d, nil
	}
	vals, err := r.call(ctx, feed, "decimals")
	if err != nil {
		return 0, err
	}
	d = vals[0].(uint8)
	if d > 36 {
		return 0, errors.New("feed decimals out of range")
	}
	r.mu.Lock()
	r.dec[feed] = d
	r.mu.Unlock()
	return d, nil
}

func (r *Reader) round(ctx context.Context, feed common.Address, method string, args ...any) (Round, error) {
	dec, err := r.decimals(ctx, feed)
	if err != nil {
		return Round{}, err
	}
	vals, err := r.call(ctx, feed, method, args...)
	if err != nil {
		return Round{}, err
	}
	id, answer, updatedAt, answeredIn := vals[0].(*big.Int), vals[1].(*big.Int), vals[3].(*big.Int), vals[4].(*big.Int)
	if id.Sign() <= 0 || answer.Sign() <= 0 || !updatedAt.IsInt64() || updatedAt.Sign() <= 0 || answeredIn.Cmp(id) < 0 {
		return Round{}, ErrIncomplete
	}
	return Round{Feed: feed, ID: id, Answer: answer, Decimals: dec, UpdatedAt: time.Unix(updatedAt.Int64(), 0).UTC()}, nil
}

// Latest reads latestRoundData.
func (r *Reader) Latest(ctx context.Context, feed common.Address) (Round, error) {
	return r.round(ctx, feed, "latestRoundData")
}

// ByID reads getRoundData, from the cache when possible.
func (r *Reader) ByID(ctx context.Context, feed common.Address, id *big.Int) (Round, error) {
	key := feed.Hex() + "/" + id.String()
	r.mu.Lock()
	rd, ok := r.rounds[key]
	r.mu.Unlock()
	if ok {
		return rd, nil
	}
	rd, err := r.round(ctx, feed, "getRoundData", id)
	if err != nil {
		return Round{}, err
	}
	if rd.ID.Cmp(id) != 0 {
		return Round{}, errors.New("getRoundData returned another round")
	}
	r.mu.Lock()
	r.rounds[key] = rd
	r.mu.Unlock()
	return rd, nil
}

// phaseShift splits a proxy round id into phase (high 16 bits) and aggregator round (low 64 bits).
const phaseShift = 64

// At returns the round that was current at time t: the latest round of the current phase with updatedAt <= t. The
// next round, when there is one, was updated after t. A time before the phase's first round is ErrNoRound.
func (r *Reader) At(ctx context.Context, feed common.Address, t time.Time) (Round, error) {
	latest, err := r.Latest(ctx, feed)
	if err != nil {
		return Round{}, err
	}
	if !latest.UpdatedAt.After(t) {
		return latest, nil
	}
	phase := new(big.Int).Rsh(latest.ID, phaseShift)
	base := new(big.Int).Lsh(phase, phaseShift)
	hiAgg := new(big.Int).Sub(latest.ID, base).Uint64()
	id := func(agg uint64) *big.Int { return new(big.Int).Add(base, new(big.Int).SetUint64(agg)) }
	calls := 0
	get := func(agg uint64) (Round, error) {
		calls++
		if calls > MaxSearchCalls {
			return Round{}, errors.New("round search exceeded its call budget")
		}
		return r.ByID(ctx, feed, id(agg))
	}
	if hiAgg <= 1 {
		return Round{}, ErrNoRound
	}
	first, err := get(1)
	if err != nil {
		return Round{}, err
	}
	if first.UpdatedAt.After(t) {
		return Round{}, ErrNoRound
	}
	// Invariant: round lo is at or before t; round hi is after t.
	lo, hi := uint64(1), hiAgg
	best := first
	for hi-lo > 1 {
		mid := lo + (hi-lo)/2
		m, err := get(mid)
		if err != nil {
			return Round{}, err
		}
		if m.UpdatedAt.After(t) {
			hi = mid
		} else {
			lo, best = mid, m
		}
	}
	return best, nil
}
