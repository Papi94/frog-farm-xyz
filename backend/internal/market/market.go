// Package market reads a bounded, typed snapshot of oracle prices, vault balances, token settings, and grant state.
package market

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/internal/units"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// SchemaVersion versions the snapshot layout recorded in the audit log.
const SchemaVersion = "1"

// SequencerGracePeriod mirrors PriceFloor.SEQUENCER_GRACE_PERIOD.
const SequencerGracePeriod = time.Hour

const erc20ABI = `[
 {"type":"function","name":"balanceOf","stateMutability":"view","inputs":[{"name":"a","type":"address"}],"outputs":[{"name":"","type":"uint256"}]},
 {"type":"function","name":"decimals","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"uint8"}]}
]`

const aggregatorABI = `[
 {"type":"function","name":"decimals","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"uint8"}]},
 {"type":"function","name":"latestRoundData","stateMutability":"view","inputs":[],"outputs":[
  {"name":"roundId","type":"uint80"},{"name":"answer","type":"int256"},{"name":"startedAt","type":"uint256"},
  {"name":"updatedAt","type":"uint256"},{"name":"answeredInRound","type":"uint80"}]}
]`

var (
	// ERC20 is the minimal ERC-20 ABI used for balances and decimals.
	ERC20 = mustABI(erc20ABI)
	// Aggregator is the Chainlink AggregatorV3 subset used for prices.
	Aggregator = mustABI(aggregatorABI)
)

func mustABI(s string) abi.ABI {
	a, err := abi.JSON(strings.NewReader(s))
	if err != nil {
		panic(err)
	}
	return a
}

// Chain is the read access the snapshot needs. *ethclient.Client satisfies it.
type Chain interface {
	vault.Caller
	HeaderByNumber(ctx context.Context, number *big.Int) (*types.Header, error)
}

// Price is one Chainlink reading.
type Price struct {
	Feed      common.Address `json:"feed"`
	Answer    *big.Int       `json:"answer"`
	Decimals  uint8          `json:"decimals"`
	UpdatedAt int64          `json:"updatedAt"`
	// Age is how old the round is at the snapshot's block time. A round up to the reader's future skew ahead of that
	// time counts as age 0; one further ahead keeps its negative age and is unusable.
	Age int64 `json:"ageSeconds"`
	// Usable is true when the answer is positive, the round is complete, and the age is within the vault's limit.
	Usable bool `json:"usable"`
}

// Token is the state of one token.
type Token struct {
	Symbol       string            `json:"symbol"`
	Address      common.Address    `json:"address"`
	Decimals     uint8             `json:"decimals"`
	VaultBalance *big.Int          `json:"vaultBalance"`
	Config       vault.TokenConfig `json:"config"`
	Price        *Price            `json:"price,omitempty"`
}

// Grant is one grant's state.
type Grant struct {
	Side           string      `json:"side"`
	ID             *big.Int    `json:"id"`
	Grant          vault.Grant `json:"grant"`
	Remaining      *big.Int    `json:"remaining"`
	Expired        bool        `json:"expired"`
	AdapterEnabled bool        `json:"adapterEnabled"`
	// RateLimit is the vault's executionsRemaining reading. It is nil for a grant that was never created.
	RateLimit *vault.RateLimit `json:"rateLimit,omitempty"`
}

// RateLimited reports whether the vault allows no more executions under the grant in the current window.
func (g Grant) RateLimited() bool { return g.RateLimit != nil && g.RateLimit.Remaining == 0 }

// Sequencer is the L2 sequencer uptime state.
type Sequencer struct {
	Feed      common.Address `json:"feed"`
	Up        bool           `json:"up"`
	StartedAt int64          `json:"startedAt"`
	// Ready is true when the sequencer is up and past the grace period.
	Ready bool `json:"ready"`
}

// Snapshot is the bounded input for one tick.
type Snapshot struct {
	SchemaVersion string         `json:"schemaVersion"`
	ChainID       uint64         `json:"chainId"`
	Vault         common.Address `json:"vault"`
	BlockNumber   uint64         `json:"blockNumber"`
	BlockTime     int64          `json:"blockTime"`
	Stock         Token          `json:"stock"`
	Quote         Token          `json:"quote"`
	Sequencer     *Sequencer     `json:"sequencer,omitempty"`
	Grants        []Grant        `json:"grants"`
}

// Hash returns a stable sha256 over the snapshot JSON.
func (s Snapshot) Hash() string {
	b, err := json.Marshal(s)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// GrantBySide returns the grant for "buy" or "sell".
func (s Snapshot) GrantBySide(side string) (Grant, bool) {
	for _, g := range s.Grants {
		if g.Side == side {
			return g, true
		}
	}
	return Grant{}, false
}

// Request names what to read.
type Request struct {
	ChainID       uint64
	Vault         common.Address
	StockToken    common.Address
	StockSymbol   string
	QuoteToken    common.Address
	QuoteSymbol   string
	SequencerFeed common.Address
	BuyGrant      *big.Int
	SellGrant     *big.Int
}

// DefaultFutureSkew is how far ahead of the snapshot's block time a Chainlink round may be stamped and still count as
// current. Clocks drift: on Hedera a round stamped 2 seconds after the latest block made the feed unusable for a tick.
// A round further ahead is rejected as from the future. The vault's own check at execution stays authoritative.
const DefaultFutureSkew = 30 * time.Second

// MaxFutureSkew bounds the configurable skew.
const MaxFutureSkew = 2 * time.Minute

// Reader builds snapshots.
type Reader struct {
	chain      Chain
	futureSkew int64 // seconds
}

// NewReader returns a snapshot reader that tolerates DefaultFutureSkew.
func NewReader(chain Chain) *Reader {
	return &Reader{chain: chain, futureSkew: int64(DefaultFutureSkew / time.Second)}
}

// WithFutureSkew sets how far ahead of the block time a round may be stamped, clamped to [0, MaxFutureSkew], and
// returns the reader.
func (r *Reader) WithFutureSkew(d time.Duration) *Reader {
	r.futureSkew = int64(min(max(d, 0), MaxFutureSkew) / time.Second)
	return r
}

// Read reads all state at the latest block.
func (r *Reader) Read(ctx context.Context, req Request) (Snapshot, error) {
	head, err := r.chain.HeaderByNumber(ctx, nil)
	if err != nil {
		return Snapshot{}, fmt.Errorf("read head: %w", err)
	}
	if head == nil || head.Number == nil {
		return Snapshot{}, errors.New("read head: RPC returned a header without a block number")
	}
	block := head.Number
	now := int64(head.Time)
	vc := vault.NewClient(r.chain, req.Vault)
	s := Snapshot{
		SchemaVersion: SchemaVersion,
		ChainID:       req.ChainID,
		Vault:         req.Vault,
		BlockNumber:   block.Uint64(),
		BlockTime:     now,
	}
	if s.Stock, err = r.token(ctx, vc, req.Vault, req.StockToken, req.StockSymbol, now); err != nil {
		return Snapshot{}, err
	}
	if s.Quote, err = r.token(ctx, vc, req.Vault, req.QuoteToken, req.QuoteSymbol, now); err != nil {
		return Snapshot{}, err
	}
	if req.SequencerFeed != (common.Address{}) {
		seq, err := r.sequencer(ctx, req.SequencerFeed, now)
		if err != nil {
			return Snapshot{}, err
		}
		s.Sequencer = &seq
	}
	for _, side := range []struct {
		name string
		id   *big.Int
	}{{"buy", req.BuyGrant}, {"sell", req.SellGrant}} {
		if side.id == nil {
			continue
		}
		g, err := vc.GetGrant(ctx, side.id)
		if err != nil {
			return Snapshot{}, fmt.Errorf("read %s grant: %w", side.name, err)
		}
		gs := Grant{Side: side.name, ID: side.id, Grant: g, Remaining: g.Remaining(), Expired: uint64(now) > g.Expiry}
		if g.Exists() {
			if gs.AdapterEnabled, err = vc.IsAdapterEnabled(ctx, g.Adapter); err != nil {
				return Snapshot{}, fmt.Errorf("read adapter: %w", err)
			}
			rl, err := vc.ExecutionsRemaining(ctx, side.id)
			if err != nil {
				return Snapshot{}, fmt.Errorf("read %s grant rate limit: %w", side.name, err)
			}
			gs.RateLimit = &rl
		}
		s.Grants = append(s.Grants, gs)
	}
	return s, nil
}

func (r *Reader) call(ctx context.Context, a abi.ABI, to common.Address, method string, args ...any) ([]any, error) {
	data, err := a.Pack(method, args...)
	if err != nil {
		return nil, err
	}
	out, err := r.chain.CallContract(ctx, ethereum.CallMsg{To: &to, Data: data}, nil)
	if err != nil {
		return nil, fmt.Errorf("%s on %s: %w", method, to.Hex(), err)
	}
	return a.Unpack(method, out)
}

func (r *Reader) token(ctx context.Context, vc *vault.Client, owner, addr common.Address, symbol string, now int64) (Token, error) {
	t := Token{Symbol: symbol, Address: addr}
	vals, err := r.call(ctx, ERC20, addr, "decimals")
	if err != nil {
		return Token{}, err
	}
	t.Decimals = vals[0].(uint8)
	if vals, err = r.call(ctx, ERC20, addr, "balanceOf", owner); err != nil {
		return Token{}, err
	}
	t.VaultBalance = vals[0].(*big.Int)
	if t.Config, err = vc.GetToken(ctx, addr); err != nil {
		return Token{}, fmt.Errorf("read token config: %w", err)
	}
	if t.Config.Feed != (common.Address{}) {
		p, err := r.price(ctx, t.Config.Feed, t.Config.MaxStaleness, now)
		if err != nil {
			return Token{}, err
		}
		t.Price = &p
	}
	return t, nil
}

func (r *Reader) price(ctx context.Context, feed common.Address, maxAge uint32, now int64) (Price, error) {
	vals, err := r.call(ctx, Aggregator, feed, "latestRoundData")
	if err != nil {
		return Price{}, err
	}
	roundID, answer := vals[0].(*big.Int), vals[1].(*big.Int)
	updatedAt, answeredIn := vals[3].(*big.Int), vals[4].(*big.Int)
	dec, err := r.call(ctx, Aggregator, feed, "decimals")
	if err != nil {
		return Price{}, err
	}
	p := Price{Feed: feed, Answer: answer, Decimals: dec[0].(uint8)}
	if updatedAt.IsInt64() {
		p.UpdatedAt = updatedAt.Int64()
		p.Age = now - p.UpdatedAt
		if p.Age < 0 && -p.Age <= r.futureSkew {
			// Slightly ahead of the block time: clock skew, not a round from the future.
			p.Age = 0
		}
	}
	p.Usable = answer.Sign() > 0 && roundID.Sign() > 0 && answeredIn.Cmp(roundID) >= 0 &&
		p.UpdatedAt > 0 && p.Age >= 0 && maxAge > 0 && p.Age <= int64(maxAge)
	return p, nil
}

func (r *Reader) sequencer(ctx context.Context, feed common.Address, now int64) (Sequencer, error) {
	vals, err := r.call(ctx, Aggregator, feed, "latestRoundData")
	if err != nil {
		return Sequencer{}, err
	}
	answer, startedAt := vals[1].(*big.Int), vals[2].(*big.Int)
	s := Sequencer{Feed: feed, Up: answer.Sign() == 0}
	if startedAt.IsInt64() {
		s.StartedAt = startedAt.Int64()
	}
	s.Ready = s.Up && s.StartedAt > 0 && s.StartedAt <= now && now-s.StartedAt > int64(SequencerGracePeriod/time.Second)
	return s, nil
}

// View is the subset of a snapshot shown to a decision provider: human-readable prices and balances, no addresses,
// grant IDs, or credentials.
type View struct {
	Stock         string `json:"stock"`
	Quote         string `json:"quote"`
	StockPriceUSD string `json:"stockPriceUsd"`
	QuotePriceUSD string `json:"quotePriceUsd"`
	PriceAgeSecs  int64  `json:"stockPriceAgeSeconds"`
	StockBalance  string `json:"stockBalance"`
	QuoteBalance  string `json:"quoteBalance"`
	MarketOpen    bool   `json:"marketOpen"`
	CanBuy        bool   `json:"canBuy"`
	CanSell       bool   `json:"canSell"`
	Time          string `json:"time"`
}

// ProviderView renders the bounded provider input.
func (s Snapshot) ProviderView(marketOpen bool) View {
	v := View{
		Stock:        s.Stock.Symbol,
		Quote:        s.Quote.Symbol,
		StockBalance: units.Format(s.Stock.VaultBalance, s.Stock.Decimals),
		QuoteBalance: units.Format(s.Quote.VaultBalance, s.Quote.Decimals),
		MarketOpen:   marketOpen,
		Time:         time.Unix(s.BlockTime, 0).UTC().Format(time.RFC3339),
	}
	if p := s.Stock.Price; p != nil {
		v.StockPriceUSD = units.Format(p.Answer, p.Decimals)
		v.PriceAgeSecs = p.Age
	}
	if p := s.Quote.Price; p != nil {
		v.QuotePriceUSD = units.Format(p.Answer, p.Decimals)
	}
	if g, ok := s.GrantBySide("buy"); ok {
		v.CanBuy = g.Usable() && s.Quote.VaultBalance.Sign() > 0
	}
	if g, ok := s.GrantBySide("sell"); ok {
		v.CanSell = g.Usable() && s.Stock.VaultBalance.Sign() > 0
	}
	return v
}

// Usable reports whether the grant exists, is live, has budget left, and is not rate limited in this snapshot.
func (g Grant) Usable() bool {
	return g.Grant.Exists() && !g.Grant.Revoked && !g.Grant.Invalidated && !g.Expired && g.Remaining != nil && g.Remaining.Sign() > 0 &&
		!g.RateLimited()
}
