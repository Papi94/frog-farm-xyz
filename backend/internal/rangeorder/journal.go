package rangeorder

import (
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Journal wording for range orders. Each template is one plain-language sentence, or two, filled only from typed
// fields; there is no free text. The UI and the docs read the same table through Catalog (exported to
// schemas/copy/range-orders.v1.json). House style: no parentheses and no dashes used as punctuation.

// Template ids for events. Hold sentences use the hold reason itself as the id, with a "hold." prefix.
const (
	TplPlacedBuy      = "placed.buy"
	TplPlacedSell     = "placed.sell"
	TplPlacedTTL      = "placed.ttl"
	TplInBand         = "in-band"
	TplCrossed        = "crossed"
	TplFilledBuy      = "filled.buy"
	TplFilledSell     = "filled.sell"
	TplCollectedAfter = "filled.collected"
	TplCancelledTTL   = "cancelled.ttl"
	TplPartialTTL     = "partial.ttl"
	TplCancelledRule  = "cancelled.rule"
	TplCancelledGuard = "cancelled.guard"
	TplCancelledPark  = "cancelled.parked"
	TplCancelledEnd   = "cancelled.permit"
	TplCancelledOther = "cancelled.other"
	TplReversed       = "reversed"
	TplKeeper         = "unwound.keeper"
	TplOwnerClosed    = "owner-closed"
	TplFailed         = "failed"
	TplFees           = "fees"
	TplSLABreach      = "sla-breach"
)

var templates = map[string]string{
	TplPlacedBuy:      "Placed a buy order for {amount} {token} between {low} and {high}.",
	TplPlacedSell:     "Placed a trim order for {amount} {token} between {low} and {high}.",
	TplPlacedTTL:      "It cancels itself after {ttl} if it has not filled.",
	TplInBand:         "The price is inside your order, {fill} filled so far.",
	TplCrossed:        "The price passed through your order. Collecting it into your vault now.",
	TplFilledBuy:      "Filled: bought {asset_amount} {asset} for {quote_amount} {quote} at an average of {avg}.",
	TplFilledSell:     "Filled: sold {asset_amount} {asset} for {quote_amount} {quote} at an average of {avg}.",
	TplCollectedAfter: "Collected into your vault {blocks} after the price passed the order.",
	TplCancelledTTL:   "Cancelled after {age} with nothing filled. Your {amount} {token} is back in your vault.",
	TplPartialTTL:     "Cancelled after {age} with {fill} filled. The unfilled part is back in your vault.",
	TplCancelledRule:  "Cancelled the resting {side} order because rule {rule} now blocks it. {fill} had filled, and the rest is back in your vault.",
	TplCancelledGuard: "Cancelled the resting {side} order because safeguard {rule} paused this side. {fill} had filled, and the rest is back in your vault.",
	TplCancelledPark:  "Cancelled the resting {side} order because your Farmhand is parked. Parking never sells what was already bought.",
	TplCancelledEnd:   "Cancelled the resting {side} order because its permit ended. {fill} had filled, and the rest is back in your vault.",
	TplCancelledOther: "The {side} order was closed with {fill} filled. Everything it held is back in your vault.",
	TplReversed:       "The price passed through your order and came back before it could be collected. It un-filled, so your {amount} {token} is back in your vault and no trade was made.",
	TplKeeper:         "Your Farmhand was offline. The Frog Farm keeper collected the order into your vault, and the keeper cannot do anything else.",
	TplOwnerClosed:    "You closed this order. Everything it held is back in your vault.",
	TplFailed:         "Could not place the order because the transaction failed. Nothing was posted.",
	TplFees:           "Earned {fees} in trading fees on this order.",
	TplSLABreach:      "Collecting this filled order is taking longer than {limit}.",

	"hold." + string(HoldOrderResting):      "Held instead of placing an order: an order on this side is already resting.",
	"hold." + string(HoldPoolOffOracle):     "Held instead of placing an order: the Uniswap price is {gap} away from Chainlink, and the limit is {limit}.",
	"hold." + string(HoldOrderTooSmall):     "Held instead of placing an order: at {notional} the order is too small for its gas, so nothing was placed and no swap was made.",
	"hold." + string(HoldKeeperDown):        "Held instead of placing an order: the keeper that collects filled orders while your Farmhand is offline is not responding.",
	"hold." + string(HoldUnwatchedLimit):    "Held instead of placing an order: open orders would pass the {limit} limit for orders that could be left unwatched.",
	"hold." + string(HoldRepostLimit):       "Held instead of placing another order: this lean has already posted as many orders as allowed.",
	"hold." + string(HoldWaitingForChain):   "Waiting: the open orders could not be checked on the chain yet, so nothing new is placed.",
	"hold." + string(HoldSimulationFailed):  "Held instead of placing an order: a final check of the order against the chain failed.",
	"hold." + string(HoldMarketClosed):      "Held instead of placing an order: orders rest only during market hours.",
	"hold." + string(HoldPriceStale):        "Held instead of placing an order: a price it needs is missing or too old.",
	"hold." + string(HoldPermitExpired):     "Held instead of placing an order: the permit for this side has ended.",
	"hold." + string(HoldBudgetSpent):       "Held instead of placing an order: the permit's order budget is spent.",
	"hold." + string(HoldWindow):            "Held instead of placing an order: the permit's limit on new orders for this window is used up.",
	"hold." + string(HoldOperatorGasLow):    "Held instead of placing an order: today's gas budget would not also cover closing every open order.",
	"hold." + string(HoldConfigError):       "Held instead of placing an order: the order settings do not fit the permit.",
	"hold." + string(HoldRuleBlock):         "Held instead of placing an order: rule {rule} blocks this side now.",
	"hold." + string(HoldGuardPaused):       "Held instead of placing an order: a safeguard has paused trading.",
	"hold." + string(HoldGuardParked):       "Held instead of placing an order: your Farmhand is parked until you resume it.",
	"hold." + string(HoldBuysPaused):        "Held instead of placing an order: buys are paused, and trims are still allowed.",
	"hold." + string(HoldWaitingForIndexer): "Waiting: the activity record could not be read, so nothing new is placed.",
}

// Catalog returns a copy of every template by id.
func Catalog() map[string]string {
	out := make(map[string]string, len(templates))
	for k, v := range templates {
		out[k] = v
	}
	return out
}

// CatalogIDs lists the template ids, sorted.
func CatalogIDs() []string {
	out := make([]string, 0, len(templates))
	for k := range templates {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

var placeholderRe = regexp.MustCompile(`\{([a-z_]+)\}`)

// Render fills a template. Every placeholder must have a value and every value a placeholder.
func Render(id string, vars map[string]string) (string, error) {
	t, ok := templates[id]
	if !ok {
		return "", fmt.Errorf("unknown template %q", id)
	}
	used := map[string]bool{}
	var missing []string
	out := placeholderRe.ReplaceAllStringFunc(t, func(m string) string {
		k := m[1 : len(m)-1]
		used[k] = true
		v, ok := vars[k]
		if !ok {
			missing = append(missing, k)
		}
		return v
	})
	if len(missing) > 0 {
		return "", fmt.Errorf("template %q: missing %s", id, strings.Join(missing, ", "))
	}
	for k := range vars {
		if !used[k] {
			return "", fmt.Errorf("template %q: unused value %s", id, k)
		}
	}
	return out, nil
}

// Tokens names a grant's tokens for the journal.
type Tokens struct {
	Asset, Quote                 string
	AssetDecimals, QuoteDecimals uint8
}

// JournalLine renders an event as one or two sentences.
func JournalLine(e Event, tk Tokens, collectWithin time.Duration) (string, error) {
	o := e.Order
	depSym, depDec := tk.Quote, tk.QuoteDecimals
	if o.Side == SideSell {
		depSym, depDec = tk.Asset, tk.AssetDecimals
	}
	both := func(a, b string, err1, err2 error) (string, error) {
		if err := errors.Join(err1, err2); err != nil {
			return "", err
		}
		return a + " " + b, nil
	}
	switch e.Kind {
	case EventHold:
		if e.Hold == nil {
			return "", errors.New("hold event without a hold")
		}
		return HoldLine(*e.Hold)
	case EventPlaced:
		id := TplPlacedBuy
		if o.Side == SideSell {
			id = TplPlacedSell
		}
		a, err1 := Render(id, map[string]string{"amount": FormatAmount(o.AmountIn, depDec), "token": depSym,
			"low": FormatUSD(o.BandLowE8), "high": FormatUSD(o.BandHighE8)})
		ttl := o.CancelAt.Sub(o.OpenedAt)
		b, err2 := Render(TplPlacedTTL, map[string]string{"ttl": FormatDuration(ttl)})
		return both(a, b, err1, err2)
	case EventInBand:
		return Render(TplInBand, map[string]string{"fill": FormatBps(int64(o.FillBps))})
	case EventCrossed:
		return Render(TplCrossed, nil)
	case EventFilled:
		id, assetAmt, quoteAmt := TplFilledBuy, o.AssetOut, subOrZero(o.AmountIn, o.QuoteOut)
		if o.Side == SideSell {
			id, assetAmt, quoteAmt = TplFilledSell, subOrZero(o.AmountIn, o.AssetOut), o.QuoteOut
		}
		a, err1 := Render(id, map[string]string{"asset_amount": FormatAmount(assetAmt, tk.AssetDecimals), "asset": tk.Asset,
			"quote_amount": FormatAmount(quoteAmt, tk.QuoteDecimals), "quote": tk.Quote,
			"avg": FormatUSD(AvgFillE8(o, tk.AssetDecimals, tk.QuoteDecimals))})
		blocks := uint64(0)
		if o.CrossedAtBlock > 0 && o.ClosedBlock >= o.CrossedAtBlock {
			blocks = o.ClosedBlock - o.CrossedAtBlock
		}
		unit := "blocks"
		if blocks == 1 {
			unit = "block"
		}
		b, err2 := Render(TplCollectedAfter, map[string]string{"blocks": fmt.Sprintf("%d %s", blocks, unit)})
		return both(a, b, err1, err2)
	case EventReversed:
		return Render(TplReversed, map[string]string{"amount": FormatAmount(o.AmountIn, depDec), "token": depSym})
	case EventUnwound:
		return Render(TplKeeper, nil)
	case EventOwnerClosed:
		return Render(TplOwnerClosed, nil)
	case EventFailed:
		return Render(TplFailed, nil)
	case EventFees:
		return Render(TplFees, map[string]string{"fees": FormatAmount(e.AssetFees, tk.AssetDecimals) + " " + tk.Asset +
			" and " + FormatAmount(e.QuoteFees, tk.QuoteDecimals) + " " + tk.Quote})
	case EventSLABreach:
		return Render(TplSLABreach, map[string]string{"limit": FormatDuration(collectWithin)})
	case EventCancelled:
		fill := FormatBps(int64(o.FillBps))
		side := o.Side.String()
		switch o.CloseReason {
		case "ttl":
			age := FormatDuration(o.ClosedAt.Sub(o.OpenedAt))
			if o.FillBps == 0 {
				return Render(TplCancelledTTL, map[string]string{"age": age, "amount": FormatAmount(o.AmountIn, depDec), "token": depSym})
			}
			return Render(TplPartialTTL, map[string]string{"age": age, "fill": fill})
		case "rule-block":
			return Render(TplCancelledRule, map[string]string{"side": side, "rule": o.CloseBy, "fill": fill})
		case "guard":
			return Render(TplCancelledGuard, map[string]string{"side": side, "rule": o.CloseBy, "fill": fill})
		case "parked":
			return Render(TplCancelledPark, map[string]string{"side": side})
		case "revoked", "expired":
			return Render(TplCancelledEnd, map[string]string{"side": side, "fill": fill})
		}
		return Render(TplCancelledOther, map[string]string{"side": side, "fill": fill})
	}
	return "", fmt.Errorf("no journal line for %s", e.Kind)
}

// HoldLine renders a hold.
func HoldLine(h Hold) (string, error) {
	id := "hold." + string(h.Reason)
	vars := map[string]string{}
	switch h.Reason {
	case HoldPoolOffOracle:
		vars["gap"], vars["limit"] = FormatBps(h.GapBps), FormatBps(h.LimitBps)
	case HoldOrderTooSmall:
		vars["notional"] = FormatUSDE6(h.NotionalE6)
	case HoldUnwatchedLimit:
		vars["limit"] = FormatUSDE6(h.MinimumE6)
	case HoldRuleBlock:
		vars["rule"] = h.DecidedBy
	}
	return Render(id, vars)
}

func subOrZero(a, b *big.Int) *big.Int {
	if a == nil {
		return new(big.Int)
	}
	if b == nil {
		return new(big.Int).Set(a)
	}
	d := new(big.Int).Sub(a, b)
	if d.Sign() < 0 {
		return new(big.Int)
	}
	return d
}

// FormatAmount formats raw token units: two decimals from 1 up, three significant digits below 1. 50000000 at 6
// decimals is "50", and 16800000000000000 at 18 is "0.0168".
func FormatAmount(raw *big.Int, decimals uint8) string {
	if raw == nil {
		return "0"
	}
	r := new(big.Rat).SetFrac(raw, pow10(decimals))
	f, _ := r.Float64()
	switch {
	case f == 0:
		return "0"
	case f >= 1000:
		return groupThousands(fmt.Sprintf("%.0f", f))
	case f >= 1:
		return trimZeros(fmt.Sprintf("%.2f", f))
	}
	// Three significant digits below 1.
	s := fmt.Sprintf("%.*f", 2-int(floorLog10(f)), f)
	return trimZeros(s)
}

func floorLog10(f float64) float64 {
	n := 0.0
	for f < 1 && n > -30 {
		f *= 10
		n--
	}
	return n
}

func trimZeros(s string) string {
	if strings.Contains(s, ".") {
		s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
	}
	return s
}

func groupThousands(s string) string {
	neg := strings.HasPrefix(s, "-")
	s = strings.TrimPrefix(s, "-")
	var b strings.Builder
	for i, c := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(c)
	}
	if neg {
		return "-" + b.String()
	}
	return b.String()
}

// FormatUSD formats a price scaled by 1e8 as dollars: whole dollars from $100 up, cents below.
func FormatUSD(e8 *big.Int) string {
	if e8 == nil {
		return "$0"
	}
	f, _ := new(big.Rat).SetFrac(e8, big.NewInt(E8)).Float64()
	if f >= 100 {
		return "$" + groupThousands(fmt.Sprintf("%.0f", f))
	}
	return "$" + fmt.Sprintf("%.2f", f)
}

// FormatUSDE6 formats a USD value scaled by 1e6.
func FormatUSDE6(e6 *big.Int) string {
	if e6 == nil {
		return "$0"
	}
	return FormatUSD(new(big.Int).Mul(e6, big.NewInt(100)))
}

// FormatBps formats basis points as a percentage: 80 is "0.8%", 6000 is "60%".
func FormatBps(bps int64) string {
	return trimZeros(fmt.Sprintf("%.2f", float64(bps)/100)) + "%"
}

// FormatDuration formats a duration in whole hours from two hours up, else whole minutes.
func FormatDuration(d time.Duration) string {
	switch {
	case d >= 2*time.Hour:
		return fmt.Sprintf("%d hours", int(d.Round(time.Hour)/time.Hour))
	case d >= 2*time.Minute:
		return fmt.Sprintf("%d minutes", int(d.Round(time.Minute)/time.Minute))
	case d >= time.Minute:
		return "1 minute"
	}
	return fmt.Sprintf("%d seconds", int(d/time.Second))
}
