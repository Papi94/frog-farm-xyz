// Package minout sets the minimum output of a Farmhand swap (design.md, "Price check optional").
//
// The vault's per-token oracle check is the owner's option. With it on for both tokens, the vault enforces its own
// oracle floor, and the minimum is the larger of that floor and a fresh venue quote less the owner's slippage limit
// (the floor alone when no quote can be read, as before). With it off for either token, the vault has no floor and
// only requires a non-zero minimum, so the minimum comes from a fresh venue quote less the owner's slippage limit,
// and from the guarded adapter's on-chain TWAP floor when the swap goes through that adapter. Without a quote the
// swap holds with quote-unavailable: the Farmhand never trades blind, and the minimum is never zero and never looser
// than the owner's setting.
package minout

import (
	"errors"
	"fmt"
	"math/big"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// Hold codes.
const (
	// HoldQuoteUnavailable: the price check is off and no venue quote could be read.
	HoldQuoteUnavailable = "quote-unavailable"
	// HoldOracleFloor: the price check is on and the vault returned no usable floor. It is the policy's existing check.
	HoldOracleFloor = "oracle-floor"
	// HoldSlippageUnknown: the owner's slippage limit could not be established, so no minimum is set rather than one
	// that might be looser than the owner's.
	HoldSlippageUnknown = "slippage-unknown"
)

// Bases name what set the minimum.
const (
	BasisOracleFloor = "oracle-floor"
	BasisQuote       = "venue-quote"
	BasisGuardTWAP   = "guard-twap"
)

// Slippage sources.
const (
	SlippageSettings = "settings"
	SlippageGuard    = "guarded-adapter"
)

// Quote is what a venue said about one swap.
type Quote struct {
	// AmountOut is the venue's quoted output for the exact input, or nil when none could be read.
	AmountOut *big.Int `json:"amountOut,omitempty"`
	// Source names the venue read: uniswap-v3-quoter, uniswap-v4-quoter, oracle-swap-adapter.
	Source string `json:"source,omitempty"`
	// GuardFloor is the guarded adapter's TWAP-derived minimum (twapMinOut) for this vault, route, and amount, which
	// the adapter itself enforces on-chain; nil when the swap does not go through a guarded adapter.
	GuardFloor *big.Int `json:"guardFloor,omitempty"`
	// GuardSlippageBps is the guarded adapter's per-vault maxSlippageBps, or zero when not guarded.
	GuardSlippageBps int64 `json:"guardSlippageBps,omitempty"`
}

// Input is one swap's minimum output problem.
type Input struct {
	// OracleChecked and Floor are FrogVault.priceFloor for the grant and amount.
	OracleChecked bool
	Floor         *big.Int
	Quote         Quote
	// QuoteErr is why no quote was read, if so.
	QuoteErr error
	// SlippageBps is the owner's setting from the signed settings; zero means sdk.DefaultMaxSlippageBps.
	SlippageBps int64
}

// Result is the minimum, or the hold that replaces the swap.
type Result struct {
	// MinOut is the minimum output, positive, when Hold is empty.
	MinOut *big.Int `json:"minAmountOut,omitempty"`
	Basis  string   `json:"basis,omitempty"`
	// QuoteMin is the quote less the slippage limit, rounded up, when a quote was read.
	QuoteMin       *big.Int `json:"quoteMin,omitempty"`
	SlippageBps    int64    `json:"slippageBps"`
	SlippageSource string   `json:"slippageSource"`
	OracleChecked  bool     `json:"oracleChecked"`
	Hold           string   `json:"hold,omitempty"`
	Detail         string   `json:"detail,omitempty"`
}

// Compute applies the rule in the package comment.
func Compute(in Input) Result {
	r := Result{OracleChecked: in.OracleChecked, SlippageBps: sdk.ClampSlippageBps(in.SlippageBps), SlippageSource: SlippageSettings}
	if in.Quote.GuardSlippageBps > 0 {
		// The guarded adapter enforces its own per-vault setting on-chain; the minimum follows it so the simulation
		// matches what the adapter will accept.
		r.SlippageBps, r.SlippageSource = sdk.ClampSlippageBps(in.Quote.GuardSlippageBps), SlippageGuard
	}
	if q := in.Quote.AmountOut; q != nil && q.Sign() > 0 {
		r.QuoteMin = LessSlippage(q, r.SlippageBps)
	}
	raise := func(v *big.Int, basis string) {
		if v != nil && v.Sign() > 0 && (r.MinOut == nil || v.Cmp(r.MinOut) > 0) {
			r.MinOut, r.Basis = new(big.Int).Set(v), basis
		}
	}
	if in.OracleChecked {
		if in.Floor == nil || in.Floor.Sign() <= 0 {
			r.Hold, r.Detail = HoldOracleFloor, "vault did not return an oracle-checked, non-zero floor"
			return r
		}
		raise(in.Floor, BasisOracleFloor)
	}
	raise(r.QuoteMin, BasisQuote)
	raise(in.Quote.GuardFloor, BasisGuardTWAP)
	if r.MinOut == nil {
		r.Hold = HoldQuoteUnavailable
		r.Detail = "price check off and no venue quote"
		if in.QuoteErr != nil {
			r.Detail += ": " + in.QuoteErr.Error()
		}
		return r
	}
	r.Detail = fmt.Sprintf("minimum %s from %s, slippage %d bps from %s", r.MinOut, r.Basis, r.SlippageBps, r.SlippageSource)
	if !in.OracleChecked {
		r.Detail = "price check off: " + r.Detail
	}
	return r
}

// LessSlippage is ceil(q × (10000 − bps) / 10000): the quote less the slippage limit, rounded up so the minimum is
// never looser than the limit.
func LessSlippage(q *big.Int, bps int64) *big.Int {
	bps = sdk.ClampSlippageBps(bps)
	n := new(big.Int).Mul(q, big.NewInt(10_000-bps))
	d := big.NewInt(10_000)
	out, rem := new(big.Int).QuoRem(n, d, new(big.Int))
	if rem.Sign() > 0 {
		out.Add(out, big.NewInt(1))
	}
	return out
}

// ErrNoQuoter marks a swap whose route has no configured way to read a quote.
var ErrNoQuoter = errors.New("no venue quoter for this route")

// Price bounds: what keeps a swap's price fair on-chain, whatever the operator's client does.
const (
	// BoundVaultFloor: both tokens have the vault's price check on, so the vault enforces its Chainlink floor.
	BoundVaultFloor = "vault-floor"
	// BoundGuardTWAP: a token's check is off, and the grant's adapter is a guarded adapter, which enforces the
	// owner's slippage limit against its TWAP quote on-chain.
	BoundGuardTWAP = "guard-twap"
	// BoundNone: a token's check is off and the adapter is a plain one. The vault only requires a non-zero minimum,
	// so the price bound is the operator's own client-side quote limit. It is UnboundedPrice.
	BoundNone = "unbounded"
	// UnboundedPrice is the code for BoundNone: blocked in hire and proposal validation on mainnets, and a plain
	// warning on testnets.
	UnboundedPrice = "unbounded-price"
)

// PriceBound names the on-chain price bound of a grant whose tokens' price checks are on or not, through an adapter
// that is or is not a guarded adapter.
func PriceBound(oracleChecked, guardedAdapter bool) string {
	switch {
	case oracleChecked:
		return BoundVaultFloor
	case guardedAdapter:
		return BoundGuardTWAP
	}
	return BoundNone
}

// testnets are the chains where an unbounded price is a warning rather than a block: Hedera testnet, Base Sepolia,
// and a local anvil chain. Every other chain counts as a mainnet, so an unknown chain fails closed.
var testnets = map[uint64]bool{296: true, 84532: true, 31337: true}

// Mainnet reports whether chainID is treated as a mainnet: any chain but the known testnets.
func Mainnet(chainID uint64) bool { return !testnets[chainID] }
