package book

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/chainlink"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Execution is one Executed event with its position on the chain.
type Execution struct {
	vault.Executed
	Block    uint64
	LogIndex uint
	Time     time.Time
	TxHash   common.Hash
}

// Source is the chain read access the book needs. The RPC implementation is RPCSource; tests use a fake.
type Source interface {
	// Head returns the latest block number and time.
	Head(ctx context.Context) (uint64, time.Time, error)
	// Executions returns the vault's Executed events for the grants in [from, to], in chain order.
	Executions(ctx context.Context, vaultAddr common.Address, grants []*big.Int, from, to uint64) ([]Execution, error)
	// RoundAt returns the feed's round that was current at t.
	RoundAt(ctx context.Context, feed common.Address, t time.Time) (chainlink.Round, error)
}

// Config names the field a book covers: one vault and pair, all of the Farmhand's grants across renewals, and the
// hire.
type Config struct {
	Vault  common.Address
	Grants []*big.Int
	Quote  common.Address
	Base   common.Address
	// Feed is the base asset's Chainlink USD feed (X1).
	Feed   common.Address
	Tokens Tokens
	// HireBlock and Hire are where the book starts.
	HireBlock uint64
	Hire      time.Time
}

// ErrUnreadable marks a book that could not be read from the chain. The caller waits (fail closed); it never trades
// on a partial book.
var ErrUnreadable = errors.New("chain book unreadable")

// Load reads the book from the chain: every Executed event on the grants since the hire block, each valued at the
// round current at its block time. Any failure, or an event that does not match the pair, is ErrUnreadable.
func Load(ctx context.Context, src Source, cfg Config) (Book, uint64, error) {
	fail := func(err error) (Book, uint64, error) { return Book{}, 0, fmt.Errorf("%w: %v", ErrUnreadable, err) }
	if len(cfg.Grants) == 0 || cfg.Hire.IsZero() {
		return fail(errors.New("book config needs grants and a hire time"))
	}
	head, _, err := src.Head(ctx)
	if err != nil {
		return fail(err)
	}
	if head < cfg.HireBlock {
		return fail(errors.New("head is before the hire block"))
	}
	hire, err := src.RoundAt(ctx, cfg.Feed, cfg.Hire)
	if err != nil {
		return fail(fmt.Errorf("hire price: %w", err))
	}
	execs, err := src.Executions(ctx, cfg.Vault, cfg.Grants, cfg.HireBlock, head)
	if err != nil {
		return fail(err)
	}
	b := Book{Tokens: cfg.Tokens, Hire: cfg.Hire, HirePriceE8: hire.AnswerE8()}
	for _, e := range execs {
		var side Side
		switch {
		case e.TokenIn == cfg.Quote && e.TokenOut == cfg.Base:
			side = SideBuy
		case e.TokenIn == cfg.Base && e.TokenOut == cfg.Quote:
			side = SideSell
		default:
			return fail(fmt.Errorf("Executed in block %d is not on the pair", e.Block))
		}
		if e.Time.Before(cfg.Hire) {
			continue
		}
		rd, err := src.RoundAt(ctx, cfg.Feed, e.Time)
		if err != nil {
			return fail(fmt.Errorf("price at block %d: %w", e.Block, err))
		}
		b.Fills = append(b.Fills, Fill{
			Block: e.Block, LogIndex: e.LogIndex, Time: e.Time, TxHash: e.TxHash, GrantID: e.GrantID, Side: side,
			AmountIn: e.AmountIn, AmountOut: e.AmountOut, PriceE8: rd.AnswerE8(), RoundID: rd.ID,
		})
	}
	Sort(b.Fills)
	if err := b.Validate(); err != nil {
		return fail(err)
	}
	return b, head, nil
}

// Chain is the RPC access RPCSource needs. *ethclient.Client satisfies it.
type Chain interface {
	chainlink.Caller
	FilterLogs(ctx context.Context, q ethereum.FilterQuery) ([]types.Log, error)
	HeaderByNumber(ctx context.Context, number *big.Int) (*types.Header, error)
}

// DefaultMaxBlockSpan keeps each eth_getLogs under the Hedera relay's 7-day limit (blocks are about 2 s).
const DefaultMaxBlockSpan = 200_000

// MaxExecutions bounds how many events one load accepts.
const MaxExecutions = 10_000

// RPCSource reads the book over JSON-RPC.
type RPCSource struct {
	Chain  Chain
	Rounds *chainlink.Reader
	// MaxBlockSpan bounds each eth_getLogs range.
	MaxBlockSpan uint64
}

// NewRPCSource returns an RPC source with the default block span.
func NewRPCSource(c Chain) *RPCSource {
	return &RPCSource{Chain: c, Rounds: chainlink.NewReader(c), MaxBlockSpan: DefaultMaxBlockSpan}
}

func (s *RPCSource) Head(ctx context.Context) (uint64, time.Time, error) {
	h, err := s.Chain.HeaderByNumber(ctx, nil)
	if err != nil {
		return 0, time.Time{}, err
	}
	return h.Number.Uint64(), time.Unix(int64(h.Time), 0).UTC(), nil
}

func (s *RPCSource) RoundAt(ctx context.Context, feed common.Address, t time.Time) (chainlink.Round, error) {
	return s.Rounds.At(ctx, feed, t)
}

func (s *RPCSource) Executions(ctx context.Context, vaultAddr common.Address, grants []*big.Int, from, to uint64) ([]Execution, error) {
	span := s.MaxBlockSpan
	if span == 0 {
		span = DefaultMaxBlockSpan
	}
	topics := make([]common.Hash, len(grants))
	for i, g := range grants {
		topics[i] = common.BigToHash(g)
	}
	ev := vault.ABI.Events["Executed"].ID
	var out []Execution
	times := map[uint64]time.Time{}
	for start := from; start <= to; start += span {
		end := min(start+span-1, to)
		logs, err := s.Chain.FilterLogs(ctx, ethereum.FilterQuery{
			FromBlock: new(big.Int).SetUint64(start), ToBlock: new(big.Int).SetUint64(end),
			Addresses: []common.Address{vaultAddr}, Topics: [][]common.Hash{{ev}, topics},
		})
		if err != nil {
			return nil, fmt.Errorf("eth_getLogs %d-%d: %w", start, end, err)
		}
		for i := range logs {
			l := logs[i]
			if l.Removed {
				return nil, errors.New("removed log in the book range")
			}
			parsed, err := vault.ParseExecuted(vaultAddr, []*types.Log{&l})
			if err != nil {
				return nil, err
			}
			if len(parsed) != 1 {
				continue
			}
			t, ok := times[l.BlockNumber]
			if !ok {
				if l.BlockTimestamp > 0 {
					t = time.Unix(int64(l.BlockTimestamp), 0).UTC()
				} else {
					h, err := s.Chain.HeaderByNumber(ctx, new(big.Int).SetUint64(l.BlockNumber))
					if err != nil {
						return nil, err
					}
					t = time.Unix(int64(h.Time), 0).UTC()
				}
				times[l.BlockNumber] = t
			}
			out = append(out, Execution{Executed: parsed[0], Block: l.BlockNumber, LogIndex: l.Index, Time: t, TxHash: l.TxHash})
			if len(out) > MaxExecutions {
				return nil, errors.New("too many Executed events")
			}
		}
		if end == to {
			break
		}
	}
	return out, nil
}
