package weathervane

import (
	"math/big"
	"sort"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// Safeguard limits from STRATEGY.md section 7.
const (
	// G2: a 24-hour book loss of 4% of the field pauses buys for 24 hours.
	g2LossBps   = 400
	g2Pause     = 24 * time.Hour
	g3Window    = 14 * 24 * time.Hour
	g3Flips     = 3
	g3Pause     = 48 * time.Hour
	g3ParkWin   = 30 * 24 * time.Hour
	g3ParkFlips = 5
	// G5: 30-day execution gap cost of 3% of the weekly permit budget, while the book is down, parks.
	g5Window  = 30 * 24 * time.Hour
	g5CostBps = 300
	// G6: 30-day realized loss on sells of 10% of the field parks.
	g6LossBps = 1000
	// G8: the mean gap over the last 5 fills above the venue limit parks.
	g8Fills = 5
	// The fill cost alert holds buys and trims for this long after a costly fill.
	fillAlertHold = 24 * time.Hour
)

// Venue describes the execution venue's cost lines, by chain.
type Venue struct {
	// GapParkBps is G8's limit on the mean fill gap; AlertBps the default fill cost alert line.
	GapParkBps int64
	AlertBps   int64
}

// VenueFor returns the venue lines for a chain. Hedera's test market uses the OracleSwapAdapter, which fills at the
// Chainlink price less a fixed 50 bps, so its lines sit 50 bps higher than Base's Uniswap 0.05% pool.
func VenueFor(chainID uint64) Venue {
	switch chainID {
	case 295, 296:
		return Venue{GapParkBps: 125, AlertBps: 90}
	}
	return Venue{GapParkBps: 50, AlertBps: 40}
}

// FillCostAlertDefault is the default fill cost alert line for a chain.
func FillCostAlertDefault(chainID uint64) int64 { return VenueFor(chainID).AlertBps }

// Fill is one of the Farmhand's own trades in dollar terms.
type Fill struct {
	Time time.Time
	Side sdk.Action
	// CashE8 is the stable paid on a buy or received on a sell; Units the asset received on a buy or paid on a sell.
	CashE8 int64
	Units  *big.Int
	// GapBps and GapE8 are how far the fill landed below its value at the vault oracle when it was decided, when
	// both the output and that price are known.
	GapBps   int64
	GapE8    int64
	GapKnown bool
}

// Flip is a trade that changed direction, with the time of the trade before it.
type Flip struct{ At, Prev time.Time }

// Ledger is the Farmhand's own book since hire, in dollar terms.
type Ledger struct {
	// Fills are oldest first; NewLedger sorts them.
	Fills []Fill
	// Flips are the trades that changed direction.
	Flips []Flip
	// Realized holds each sell's realized result against the average cost of the units it sold.
	Realized []struct {
		At     time.Time
		PnLE8  int64
		Linked bool
	}
	assetDec, stableDec uint8
}

// NewLedger reads the asset's trades. A trade without an output amount is valued at its oracle price, or at
// fallbackE8 when that is unknown too.
func NewLedger(b sdk.Book, asset sdk.Token, stable sdk.Token, fallbackE8 int64) Ledger {
	l := Ledger{assetDec: asset.Decimals, stableDec: stable.Decimals}
	var last sdk.Action
	var lastAt time.Time
	held, cost := new(big.Int), new(big.Int) // units held and their cost in E8, for average cost
	// The book's trades come from the audit log in file order, which is not guaranteed to be time order. The flips,
	// the average cost, and Check's windows all need time order, so a copy is sorted, stably, oldest first. A trade
	// with no time sorts first, as the oldest.
	trades := append([]sdk.Trade(nil), b.Trades...)
	sort.SliceStable(trades, func(i, j int) bool { return trades[i].Time.Before(trades[j].Time) })
	for _, t := range trades {
		if t.Asset != asset.Symbol || t.Amount == nil || t.Amount.Sign() <= 0 {
			continue
		}
		if t.Side != sdk.ActionBuy && t.Side != sdk.ActionSell {
			continue
		}
		px := t.OracleE8
		if px <= 0 {
			px = fallbackE8
		}
		f := Fill{Time: t.Time, Side: t.Side}
		switch t.Side {
		case sdk.ActionBuy:
			f.CashE8 = toE8(t.Amount, stable.Decimals)
			if t.Out != nil {
				f.Units = new(big.Int).Set(t.Out)
			} else {
				f.Units = unitsFor(f.CashE8, px, asset.Decimals)
			}
			if t.Out != nil && t.OracleE8 > 0 && f.CashE8 > 0 {
				got := usdOf(f.Units, asset.Decimals, t.OracleE8)
				f.GapE8, f.GapKnown = f.CashE8-got, true
				f.GapBps = f.GapE8 * 10_000 / f.CashE8
			}
			held.Add(held, f.Units)
			cost.Add(cost, big.NewInt(f.CashE8))
		case sdk.ActionSell:
			f.Units = new(big.Int).Set(t.Amount)
			fair := usdOf(f.Units, asset.Decimals, px)
			if t.Out != nil {
				f.CashE8 = toE8(t.Out, stable.Decimals)
			} else {
				f.CashE8 = fair
			}
			if t.Out != nil && t.OracleE8 > 0 && fair > 0 {
				f.GapE8, f.GapKnown = fair-f.CashE8, true
				f.GapBps = f.GapE8 * 10_000 / fair
			}
			// Realized result against average cost, for the units this book bought.
			r := struct {
				At     time.Time
				PnLE8  int64
				Linked bool
			}{At: t.Time}
			if held.Sign() > 0 {
				sold := new(big.Int).Set(f.Units)
				if sold.Cmp(held) > 0 {
					sold.Set(held)
				}
				basis := new(big.Int).Mul(cost, sold)
				basis.Quo(basis, held)
				proceeds := new(big.Int).Mul(big.NewInt(f.CashE8), sold)
				proceeds.Quo(proceeds, f.Units)
				r.PnLE8, r.Linked = proceeds.Int64()-basis.Int64(), true
				cost.Sub(cost, basis)
				held.Sub(held, sold)
			}
			l.Realized = append(l.Realized, r)
		}
		if last != "" && last != t.Side {
			l.Flips = append(l.Flips, Flip{At: t.Time, Prev: lastAt})
		}
		last, lastAt = t.Side, t.Time
		l.Fills = append(l.Fills, f)
	}
	return l
}

// Value is the book's result up to and including time at, valued at priceE8: cash from sells minus cash for buys,
// plus the net units at the price.
func (l Ledger) Value(at time.Time, priceE8 int64) int64 {
	cash, units := int64(0), new(big.Int)
	for _, f := range l.Fills {
		if f.Time.After(at) {
			break
		}
		if f.Side == sdk.ActionBuy {
			cash -= f.CashE8
			units.Add(units, f.Units)
		} else {
			cash += f.CashE8
			units.Sub(units, f.Units)
		}
	}
	return cash + usdOfSigned(units, l.assetDec, priceE8)
}

// LastSide is the newest fill's side, or "" with no fills.
func (l Ledger) LastSide() sdk.Action {
	if len(l.Fills) == 0 {
		return ""
	}
	return l.Fills[len(l.Fills)-1].Side
}

// Last returns the newest fill on a side.
func (l Ledger) Last(side sdk.Action) (Fill, bool) {
	for i := len(l.Fills) - 1; i >= 0; i-- {
		if l.Fills[i].Side == side {
			return l.Fills[i], true
		}
	}
	return Fill{}, false
}

// ParkCause is why the safeguards park, as a typed reason, or nil.
type ParkCause = *sdk.Reason

// Safety is the safeguards' state on a tick.
type Safety struct {
	// Park is the reason the safeguards park now, or nil.
	Park ParkCause
	// BuyPauseUntil is G2's 24-hour buy pause, with the drop that set it; FlipPauseUntil is G3's 48-hour buy pause.
	BuyPauseUntil  time.Time
	BuyPauseDrop   int64
	FlipPauseUntil time.Time
	// Alert is the newest fill whose cost reached the alert line within the last 24 hours, or nil.
	Alert *Fill
}

// Check evaluates the safeguards at now. fieldE8 is the vault's field value, priceE8 the vault oracle price,
// budgetE8 the weekly permit budget in dollars, hourly the price history for the 24-hour book change, reset the time
// the current settings took effect, and resetPriceE8 the asset's price then (zero when the reset is zero).
//
// The book's result since the reset is v = value now less value at the reset, over every own trade since hire, so
// units bought before a resume count from the resume on (STRATEGY.md 7: v - v0, with v0 recorded at re-approval).
func (l Ledger) Check(now time.Time, s Settings, chainID uint64, fieldE8, priceE8, budgetE8 int64, h Hourly, reset time.Time, resetPriceE8 int64) Safety {
	var out Safety
	v := l.Value(now, priceE8)
	if !reset.IsZero() && resetPriceE8 > 0 {
		v -= l.Value(reset, resetPriceE8)
	}
	venue := VenueFor(chainID)

	// G1: loss since the reset at or beyond the park line of the field at the reset. The field at the reset is today's
	// field less the result since, which is exact while the owner neither deposits nor withdraws.
	if fv0 := fieldE8 - v; v < 0 && fv0 > 0 && -v*10_000 >= s.LossParkBps*fv0 {
		r := sdk.R(CodeCauseLoss, sdk.Bps("loss", -v*10_000/fv0), sdk.Bps("limit", s.LossParkBps))
		out.Park = &r
		return out
	}
	// G3 park: five direction changes within 30 days, counting pairs of trades both inside the window.
	if n := countFlips(l.Flips, maxTime(reset, now.Add(-g3ParkWin)), now); n >= g3ParkFlips {
		r := sdk.R(CodeCauseFlips, sdk.Count("flips", int64(n)), sdk.Count("days", 30))
		out.Park = &r
		return out
	}
	// G5: 30-day execution gap cost at or above 3% of the weekly budget while the book is down.
	from := maxTime(reset, now.Add(-g5Window))
	gap := int64(0)
	for _, f := range l.Fills {
		if f.Time.Before(reset) {
			continue
		}
		if f.GapKnown && !f.Time.Before(from) && f.GapE8 > 0 {
			gap += f.GapE8
		}
	}
	if budgetE8 > 0 && v < 0 && gap*10_000 >= g5CostBps*budgetE8 {
		r := sdk.R(CodeCauseFees, sdk.PriceE8("cost", gap), sdk.PriceE8("budget", budgetE8))
		out.Park = &r
		return out
	}
	// G6: 30-day realized loss on sells at or beyond 10% of the field.
	realized := int64(0)
	for _, r := range l.Realized {
		if r.Linked && !r.At.Before(from) {
			realized += r.PnLE8
		}
	}
	if fieldE8 > 0 && realized < 0 && -realized*10_000 >= g6LossBps*fieldE8 {
		r := sdk.R(CodeCauseRealized, sdk.PriceE8("loss", -realized), sdk.Bps("limit", g6LossBps))
		out.Park = &r
		return out
	}
	// G8: mean gap over the last five measured fills above the venue limit.
	var gaps []int64
	for i := len(l.Fills) - 1; i >= 0 && len(gaps) < g8Fills && !l.Fills[i].Time.Before(reset); i-- {
		if l.Fills[i].GapKnown {
			gaps = append(gaps, l.Fills[i].GapBps)
		}
	}
	if len(gaps) == g8Fills {
		sum := int64(0)
		for _, g := range gaps {
			sum += g
		}
		if mean := sum / g8Fills; mean > venue.GapParkBps {
			r := sdk.R(CodeCauseFillGap, sdk.Bps("gap", mean), sdk.Bps("limit", venue.GapParkBps), sdk.Count("fills", g8Fills))
			out.Park = &r
			return out
		}
	}

	// G2: a 24-hour book change at or below -4% of the field at any hour in the last day pauses buys for 24 hours
	// from that hour. Hourly closes price the book at each hour and 24 hours before it.
	if fieldE8 > 0 && len(l.Fills) > 0 && !h.Last.IsZero() {
		for k := 0; k <= 24; k++ {
			t := h.Last.Add(-time.Duration(k) * time.Hour)
			if t.Before(reset) {
				break
			}
			p1, ok1 := h.At(t)
			p0, ok0 := h.At(t.Add(-24 * time.Hour))
			if !ok1 || !ok0 {
				continue
			}
			d := l.Value(t, p1) - l.Value(t.Add(-24*time.Hour), p0)
			if d < 0 && -d*10_000 >= g2LossBps*fieldE8 {
				if until := t.Add(g2Pause); until.After(out.BuyPauseUntil) {
					out.BuyPauseUntil, out.BuyPauseDrop = until, -d*10_000/fieldE8
				}
			}
		}
	}
	// G3 cooldown: once three flips fall within 14 days, buys pause for 48 hours from the flip that made three, while
	// the newest trade is a sell.
	for i := range l.Flips {
		f := l.Flips[i].At
		if !f.Before(reset) && countFlips(l.Flips[:i+1], maxTime(reset, f.Add(-g3Window)), f) >= g3Flips {
			out.FlipPauseUntil = f.Add(g3Pause)
		}
	}
	if l.LastSide() != sdk.ActionSell {
		out.FlipPauseUntil = time.Time{}
	}
	// Fill cost alert: the newest measured fill in the last 24 hours that landed at or beyond the alert line. Normal
	// fills after it, a full exit included, do not clear it: a costly fill holds buys and trims for 24 hours.
	line := s.FillCostAlertBps
	if line == 0 {
		line = venue.AlertBps
	}
	// Every fill is scanned, so the result does not depend on the fills' order.
	for _, f := range l.Fills {
		if !f.GapKnown || f.GapBps < line || now.Sub(f.Time) >= fillAlertHold {
			continue
		}
		if out.Alert == nil || f.Time.After(out.Alert.Time) {
			fc := f
			out.Alert = &fc
		}
	}
	return out
}

// countFlips counts flips whose trade and previous trade both fall within [from, to].
func countFlips(fs []Flip, from, to time.Time) int {
	n := 0
	for _, f := range fs {
		if !f.Prev.Before(from) && !f.At.After(to) {
			n++
		}
	}
	return n
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// toE8 values raw stable units in dollars with 8 decimals, counting the stable as one dollar.
func toE8(raw *big.Int, decimals uint8) int64 {
	v, err := sdk.ScaleToE8(raw, decimals)
	if err != nil {
		return 0
	}
	return v
}

// usdOf values raw asset units at priceE8, in dollars with 8 decimals.
func usdOf(units *big.Int, decimals uint8, priceE8 int64) int64 {
	if units == nil || units.Sign() <= 0 || priceE8 <= 0 {
		return 0
	}
	return usdOfSigned(units, decimals, priceE8)
}

func usdOfSigned(units *big.Int, decimals uint8, priceE8 int64) int64 {
	v := new(big.Int).Mul(units, big.NewInt(priceE8))
	v.Quo(v, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil))
	if !v.IsInt64() {
		return 0
	}
	return v.Int64()
}

// unitsFor is how many raw asset units usdE8 buys at priceE8, rounded down.
func unitsFor(usdE8, priceE8 int64, decimals uint8) *big.Int {
	if usdE8 <= 0 || priceE8 <= 0 {
		return new(big.Int)
	}
	v := new(big.Int).Mul(big.NewInt(usdE8), new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil))
	return v.Quo(v, big.NewInt(priceE8))
}

// stableFor is usdE8 in raw stable units, rounded down.
func stableFor(usdE8 int64, decimals uint8) *big.Int {
	if usdE8 <= 0 {
		return new(big.Int)
	}
	v := big.NewInt(usdE8)
	switch {
	case decimals > 8:
		v.Mul(v, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)-8), nil))
	case decimals < 8:
		v.Quo(v, new(big.Int).Exp(big.NewInt(10), big.NewInt(8-int64(decimals)), nil))
	}
	return v
}
