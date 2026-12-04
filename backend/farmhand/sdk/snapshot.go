package sdk

import (
	"math/big"
	"time"
)

// Snapshot is everything a strategy may read on one tick. The runner builds it from the chain, the book, the signal
// sources, and the settings, and hands each strategy, guard, and sizer its own deep copy, so nothing a strategy does
// to it reaches the runner.
type Snapshot struct {
	// Now is the tick time. Strategies use it instead of the wall clock, so ticks replay exactly.
	Now time.Time `json:"now"`
	// ChainID, Vault, Block, and BlockTime bind the snapshot to one chain read.
	ChainID   uint64    `json:"chainId"`
	Vault     string    `json:"vault"`
	Block     uint64    `json:"block"`
	BlockTime time.Time `json:"blockTime"`
	// DryRun is true when the runner only simulates. Strategies should not behave differently; it is for journals.
	DryRun bool `json:"dryRun"`

	// Stable is the token the Farmhand pays with and sells into.
	Stable Token `json:"stable"`
	// Asset is the focus asset this evaluation decides. A basket is evaluated one asset at a time.
	Asset Asset `json:"asset"`
	// Assets lists every asset in the Farmhand's scope, including the focus asset, for strategies that need context.
	Assets []Asset `json:"assets,omitempty"`

	// Signals holds the fetched readings by source name (see SignalKey). Missing means the fetch failed.
	Signals map[string]Signal `json:"signals,omitempty"`
	// Settings is the owner's decoded settings document.
	Settings Settings `json:"settings"`
	// Book is the Farmhand's own trade history.
	Book Book `json:"book"`
	// FutureSkew is how far after Now a signal's time may be and still count as fresh: zero means the default
	// FutureSkew and a negative value none. The engine sets it from Options.FutureSkew.
	FutureSkew time.Duration `json:"futureSkew,omitempty"`
}

// Skew is the snapshot's effective future skew for freshness checks.
func (s Snapshot) Skew() time.Duration { return effectiveSkew(s.FutureSkew) }

func effectiveSkew(d time.Duration) time.Duration {
	switch {
	case d == 0:
		return FutureSkew
	case d < 0:
		return 0
	default:
		return min(d, MaxFutureSkew)
	}
}

// Token is one token's vault state and oracle price.
type Token struct {
	Symbol   string `json:"symbol"`
	Address  string `json:"address"`
	Decimals uint8  `json:"decimals"`
	// Balance is the vault's balance in raw units.
	Balance *big.Int `json:"balance"`
	// Oracle is the vault's Chainlink feed reading for the token, or nil when the token has no feed.
	Oracle *OraclePrice `json:"oracle,omitempty"`
	// SpreadBps is the owner's maximum spread for the token: how far below the oracle value a fill may land.
	SpreadBps int64 `json:"spreadBps"`
	// OracleCheckDisabled is true when the owner turned off the vault's oracle check for the token, so swaps with it
	// have no oracle floor. The engine trades it, and the runner bounds the minimum output by a fresh venue quote less
	// the owner's slippage limit.
	OracleCheckDisabled bool `json:"oracleCheckDisabled,omitempty"`
}

// OraclePrice is a Chainlink USD reading normalised to 8 decimals.
type OraclePrice struct {
	PriceE8   int64     `json:"priceE8"`
	UpdatedAt time.Time `json:"updatedAt"`
	// Usable is the vault's own test: a positive, complete round within the token's maximum staleness.
	Usable bool `json:"usable"`
}

// Asset is one tradable asset with its grants.
type Asset struct {
	Token Token `json:"token"`
	// Market is the reference market for off-chain signals, such as "BTC-USD". Empty means no reference market.
	Market string `json:"market,omitempty"`
	// Buy is the grant that spends the stable token on this asset; Sell spends the asset for the stable token.
	Buy  *Grant `json:"buy,omitempty"`
	Sell *Grant `json:"sell,omitempty"`
}

// FloorBps is the vault's oracle floor for a swap between this asset and the stable, as a discount on the oracle
// value: the sum of both tokens' spreads. The runner reads the exact floor on-chain for the exact amount; this number
// is for strategies that want to reason about costs.
func (a Asset) FloorBps(stable Token) int64 { return a.Token.SpreadBps + stable.SpreadBps }

// Grant is one on-chain permit grant as the vault reports it.
type Grant struct {
	ID       *big.Int `json:"id"`
	Exists   bool     `json:"exists"`
	TokenIn  string   `json:"tokenIn"`
	TokenOut string   `json:"tokenOut"`
	// MaxPerTrade is the per-trade cap and Remaining the unspent budget, in raw units of TokenIn.
	MaxPerTrade *big.Int  `json:"maxPerTrade"`
	Budget      *big.Int  `json:"budget"`
	Remaining   *big.Int  `json:"remaining"`
	Expiry      time.Time `json:"expiry"`
	Revoked     bool      `json:"revoked"`
	// AdapterEnabled is false when the owner disabled the grant's adapter.
	AdapterEnabled bool   `json:"adapterEnabled"`
	Window         Window `json:"window"`
}

// Window is the grant's rate window state.
type Window struct {
	// Limit is the most executions per window, and Seconds the window length.
	Limit   int64 `json:"limit"`
	Seconds int64 `json:"seconds"`
	// Remaining is how many executions the vault allows now, or -1 when unknown.
	Remaining int64 `json:"remaining"`
	// ResetsAt is when the open window ends, or zero when no window is open.
	ResetsAt time.Time `json:"resetsAt,omitzero"`
}

// Problem returns the code that keeps the grant from trading at now, or "" when it can trade.
func (g *Grant) Problem(now time.Time) Code {
	switch {
	case g == nil || !g.Exists || g.ID == nil:
		return CodeNoPermit
	case g.Revoked || !now.Before(g.Expiry) || !g.AdapterEnabled:
		return CodePermitExpired
	case g.Remaining == nil || g.Remaining.Sign() <= 0 || g.MaxPerTrade == nil || g.MaxPerTrade.Sign() <= 0:
		return CodeBudgetSpent
	case g.Window.Remaining == 0:
		return CodeWindow
	}
	return ""
}

// Book is the Farmhand's own trade history. Only trades on its own grants count.
type Book struct {
	// Source says where the trades came from: "chain" (Executed events) or "audit" (the runner's audit log).
	Source string `json:"source"`
	// Readable is false when the history could not be read; strategies that depend on it should hold.
	Readable bool    `json:"readable"`
	Trades   []Trade `json:"trades,omitempty"`
	// ResetAt is when the owner last approved the Farmhand's current settings: the time the current settings document
	// took effect. Safeguards that measure "since approval" start here. A new owner-signed settings document, such as
	// one that only raises a resume nonce, moves it. Zero means unknown, which strategies treat as "since the first
	// trade".
	ResetAt time.Time `json:"resetAt,omitzero"`
	// Parked is the first park since ResetAt: an outcome that carried one of the spec's Parks codes. It latches until
	// the owner sends new settings, which moves ResetAt. Nil when the Farmhand is not parked.
	Parked *Park `json:"parked,omitempty"`
}

// Park is a latched stop. The runner sets it from the first outcome since ResetAt whose hold code or first reason is
// one of the spec's Parks codes, and keeps it across restarts by reading the audit log.
type Park struct {
	At   time.Time `json:"at"`
	Code Code      `json:"code"`
	// DryRun marks a park recorded by a dry run. The runner shows it only to dry runs.
	DryRun bool `json:"dryRun,omitempty"`
}

// Trade is one execution, oldest first in Book.Trades.
type Trade struct {
	Time   time.Time `json:"time"`
	Side   Action    `json:"side"`
	Asset  string    `json:"asset"`
	Amount *big.Int  `json:"amountIn"`
	Out    *big.Int  `json:"amountOut,omitempty"`
	// DryRun marks a simulated trade from a dry run. The runner includes them only in dry runs, so a practice loop
	// paces itself like a live one.
	DryRun bool `json:"dryRun,omitempty"`
	// OracleE8 is the vault's oracle price of the asset when the order was decided, in USD with 8 decimals, or zero
	// when unknown. With Amount and Out it gives the realized fill cost against the oracle.
	OracleE8 int64 `json:"oracleE8,omitempty"`
	// Filled is true when Amount and Out are the exact amountIn and amountOut of the vault's Executed event in a
	// confirmed receipt. Only filled trades count toward a cost basis.
	Filled bool `json:"filled,omitempty"`
	// Pending is true for a transaction that was sent but whose receipt was not read in time: it may still land.
	Pending bool `json:"pending,omitempty"`
	// TxHash and Block locate the transaction, when it was sent; Block is set once its receipt was read.
	TxHash string `json:"txHash,omitempty"`
	Block  uint64 `json:"block,omitempty"`
	// Nonce is the operator nonce the transaction was sent with, when known. A pending trade whose nonce the chain has
	// since used for another transaction can never land.
	Nonce *uint64 `json:"nonce,omitempty"`
}

// Last returns the newest trade on asset and side.
func (b Book) Last(asset string, side Action) (Trade, bool) {
	for i := len(b.Trades) - 1; i >= 0; i-- {
		if t := b.Trades[i]; t.Asset == asset && t.Side == side {
			return t, true
		}
	}
	return Trade{}, false
}

// CountSince counts trades on asset and side at or after since.
func (b Book) CountSince(asset string, side Action, since time.Time) int {
	n := 0
	for _, t := range b.Trades {
		if t.Asset == asset && t.Side == side && !t.Time.Before(since) {
			n++
		}
	}
	return n
}

// PnL is the result of the Farmhand's own trades on one asset, valued at a price.
type PnL struct {
	// Spent is stable paid for buys minus stable received from sells, in stable raw units.
	Spent *big.Int `json:"spent"`
	// Units is asset bought minus asset sold, in asset raw units.
	Units *big.Int `json:"units"`
	// ValueE8 is Units at the price, and ResultE8 is ValueE8 minus Spent, both in USD with 8 decimals, counting the
	// stable token as one dollar.
	ValueE8  int64 `json:"valueE8"`
	ResultE8 int64 `json:"resultE8"`
}

// PnL values the asset's trades at priceE8. Trades without an output amount count only their input.
func (b Book) PnL(asset Asset, stable Token, priceE8 int64) PnL {
	spent, units := new(big.Int), new(big.Int)
	for _, t := range b.Trades {
		if t.Asset != asset.Token.Symbol || t.Amount == nil {
			continue
		}
		switch t.Side {
		case ActionBuy:
			spent.Add(spent, t.Amount)
			if t.Out != nil {
				units.Add(units, t.Out)
			}
		case ActionSell:
			units.Sub(units, t.Amount)
			if t.Out != nil {
				spent.Sub(spent, t.Out)
			}
		}
	}
	// value = units * price / 10^assetDecimals, in E8.
	value := new(big.Int).Mul(units, big.NewInt(priceE8))
	value.Quo(value, pow10(int(asset.Token.Decimals)))
	spentE8, _ := ScaleToE8(spent, stable.Decimals)
	out := PnL{Spent: spent, Units: units}
	if value.IsInt64() {
		out.ValueE8 = value.Int64()
		out.ResultE8 = out.ValueE8 - spentE8
	}
	return out
}

// Clone returns a deep copy: big integers, slices, maps, and settings bytes are copied. Signal values of the built-in
// types are copied; other values are shared, so custom sources should return immutable values.
func (s Snapshot) Clone() Snapshot {
	out := s
	out.Stable = s.Stable.clone()
	out.Asset = s.Asset.clone()
	if s.Assets != nil {
		out.Assets = make([]Asset, len(s.Assets))
		for i, a := range s.Assets {
			out.Assets[i] = a.clone()
		}
	}
	if s.Signals != nil {
		out.Signals = make(map[string]Signal, len(s.Signals))
		for k, v := range s.Signals {
			if cs, ok := v.Value.(Candles); ok {
				v.Value = append(Candles(nil), cs...)
			}
			out.Signals[k] = v
		}
	}
	out.Settings.Raw = append([]byte(nil), s.Settings.Raw...)
	if s.Book.Trades != nil {
		out.Book.Trades = make([]Trade, len(s.Book.Trades))
		for i, t := range s.Book.Trades {
			t.Amount, t.Out = cloneInt(t.Amount), cloneInt(t.Out)
			if t.Nonce != nil {
				n := *t.Nonce
				t.Nonce = &n
			}
			out.Book.Trades[i] = t
		}
	}
	if s.Book.Parked != nil {
		p := *s.Book.Parked
		out.Book.Parked = &p
	}
	return out
}

func (t Token) clone() Token {
	t.Balance = cloneInt(t.Balance)
	if t.Oracle != nil {
		o := *t.Oracle
		t.Oracle = &o
	}
	return t
}

func (a Asset) clone() Asset {
	a.Token = a.Token.clone()
	a.Buy, a.Sell = a.Buy.clone(), a.Sell.clone()
	return a
}

func (g *Grant) clone() *Grant {
	if g == nil {
		return nil
	}
	c := *g
	c.ID, c.MaxPerTrade, c.Budget, c.Remaining = cloneInt(g.ID), cloneInt(g.MaxPerTrade), cloneInt(g.Budget), cloneInt(g.Remaining)
	return &c
}
