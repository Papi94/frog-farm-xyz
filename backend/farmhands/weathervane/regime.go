package weathervane

import (
	"math/big"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

const day = 24 * time.Hour

// CloseCheckBps is how far the hourly-built close may sit from Coinbase's daily candle before Weathervane holds. On
// 2026-11-13 Coinbase served a BTC daily candle whose close was its low, 6 percent under the 23:00 hourly close.
const CloseCheckBps = 100

// DayClose is one completed UTC day's close.
type DayClose struct {
	// Day is the start of the UTC day.
	Day time.Time
	// CloseE8 is the close used: the close of the day's 23:00 UTC hourly bar, or the daily candle's close for days
	// older than the hourly window.
	CloseE8 int64
	// HourlyE8 and DailyE8 are the two sources' closes, zero when that source has no bar for the day.
	HourlyE8 int64
	DailyE8  int64
}

// DailyCloses builds the completed daily closes up to now, oldest first. A day counts only once it has ended, so the
// still-forming day is never used, whatever the sources return. The close is the 23:00 UTC hourly bar's close when
// the hourly window covers the day, else the daily candle's close.
func DailyCloses(now time.Time, hourly, daily sdk.Candles) []DayClose {
	today := now.UTC().Truncate(day)
	byDay := map[int64]*DayClose{}
	get := func(d time.Time) *DayClose {
		k := d.Unix()
		if byDay[k] == nil {
			byDay[k] = &DayClose{Day: d}
		}
		return byDay[k]
	}
	for _, c := range hourly {
		if c.Interval != time.Hour || c.Start.UTC().Hour() != 23 || c.End().After(now) {
			continue
		}
		d := c.Start.UTC().Truncate(day)
		if d.Before(today) {
			get(d).HourlyE8 = c.CloseE8
		}
	}
	for _, c := range daily {
		if c.Interval != day || c.End().After(now) || !c.Start.Equal(c.Start.UTC().Truncate(day)) {
			continue
		}
		if c.Start.Before(today) {
			get(c.Start.UTC()).DailyE8 = c.CloseE8
		}
	}
	out := make([]DayClose, 0, len(byDay))
	for _, dc := range byDay {
		dc.CloseE8 = dc.HourlyE8
		if dc.CloseE8 == 0 {
			dc.CloseE8 = dc.DailyE8
		}
		out = append(out, *dc)
	}
	sortDays(out)
	return out
}

func sortDays(ds []DayClose) {
	for i := 1; i < len(ds); i++ {
		for j := i; j > 0 && ds[j].Day.Before(ds[j-1].Day); j-- {
			ds[j], ds[j-1] = ds[j-1], ds[j]
		}
	}
}

// Contiguous returns the longest run of consecutive days that ends at the newest day.
func Contiguous(ds []DayClose) []DayClose {
	if len(ds) == 0 {
		return nil
	}
	i := len(ds) - 1
	for i > 0 && ds[i].Day.Sub(ds[i-1].Day) == day {
		i--
	}
	return ds[i:]
}

// Regime is the trend state after the newest completed daily close.
type Regime struct {
	On bool
	// Day is the day of the newest close, CloseE8 that close, MAE8 the average of the last MADays closes, and DistBps
	// the close's signed distance from the average.
	Day     time.Time
	CloseE8 int64
	MAE8    int64
	DistBps int64
	// Since is the day of the close that flipped the trend into its current state, or the first day of the replay
	// when no close in it flipped the trend.
	Since time.Time
	// Decisive is false when no close in the replay left the buffer, so the state is the cold start rule's.
	Decisive bool
	// Flipped is true when the newest close changed the state.
	Flipped bool
}

// Score is the published signal: +100 on, -100 off.
func (r Regime) Score() int64 {
	if r.On {
		return 100
	}
	return -100
}

// ComputeRegime replays the hysteresis rule over closes, oldest first and one per consecutive day, and returns the
// state after the newest. It reports false when there are fewer than maDays closes.
//
// The rule, from STRATEGY.md 3.1: the first day with a full average starts on when its close is at or above the
// average; after that, a close above MA x (1 + B) turns the trend on, a close below MA x (1 - B) turns it off, and a
// close in between keeps the last state. The state after any close outside the buffer depends only on the newest such
// close, so the replay gives the same answer whatever day the window starts on, as long as one close in it left the
// buffer. That is how the state persists across ticks and restarts without being stored: it is rebuilt from the same
// candles every tick.
func ComputeRegime(closes []DayClose, maDays int, bandBps int64) (Regime, bool) {
	n := len(closes)
	if maDays <= 0 || n < maDays {
		return Regime{}, false
	}
	sum := new(big.Int)
	for i := 0; i < maDays-1; i++ {
		sum.Add(sum, big.NewInt(closes[i].CloseE8))
	}
	var r Regime
	for i := maDays - 1; i < n; i++ {
		sum.Add(sum, big.NewInt(closes[i].CloseE8))
		if i >= maDays {
			sum.Sub(sum, big.NewInt(closes[i-maDays].CloseE8))
		}
		c := closes[i].CloseE8
		ma := new(big.Int).Quo(sum, big.NewInt(int64(maDays)))
		above, below := band(c, sum, int64(maDays), bandBps)
		prev := r.On
		switch {
		case i == maDays-1:
			// Cold start: on when the close is at or above the average.
			r.On = new(big.Int).Mul(big.NewInt(c), big.NewInt(int64(maDays))).Cmp(sum) >= 0
			r.Since = closes[i].Day
			if above || below {
				r.Decisive = true
			}
		case above:
			r.On, r.Decisive = true, true
		case below:
			r.On, r.Decisive = false, true
		}
		r.Flipped = i > maDays-1 && prev != r.On
		if r.Flipped {
			r.Since = closes[i].Day
		}
		r.Day, r.CloseE8, r.MAE8 = closes[i].Day, c, ma.Int64()
		r.DistBps = distBps(c, sum, int64(maDays))
	}
	return r, true
}

// band reports whether close is above MA x (1 + B) or below MA x (1 - B), exactly, with MA = sum / n.
func band(close int64, sum *big.Int, n, bandBps int64) (above, below bool) {
	lhs := new(big.Int).Mul(big.NewInt(close), big.NewInt(n*10_000))
	up := new(big.Int).Mul(sum, big.NewInt(10_000+bandBps))
	down := new(big.Int).Mul(sum, big.NewInt(10_000-bandBps))
	return lhs.Cmp(up) > 0, lhs.Cmp(down) < 0
}

// distBps is close / MA - 1 in basis points, rounded toward zero, with MA = sum / n.
func distBps(close int64, sum *big.Int, n int64) int64 {
	if sum.Sign() <= 0 {
		return 0
	}
	num := new(big.Int).Mul(big.NewInt(close), big.NewInt(n*10_000))
	num.Sub(num, new(big.Int).Mul(sum, big.NewInt(10_000)))
	return num.Quo(num, sum).Int64()
}

// BuyLineE8 is the close the trend needs to turn on: the average MAE8 x (1 + bandBps), rounded down. A close above it
// turns the trend on, so the next daily close must clear it.
func (r Regime) BuyLineE8(bandBps int64) int64 { return mulBps(r.MAE8, 10_000+bandBps) }

// CashLineE8 is the close that turns the trend off: MAE8 x (1 - bandBps), rounded down. A close below it moves to
// cash.
func (r Regime) CashLineE8(bandBps int64) int64 { return mulBps(r.MAE8, 10_000-bandBps) }

func mulBps(v, bps int64) int64 {
	x := new(big.Int).Mul(big.NewInt(v), big.NewInt(bps))
	return x.Quo(x, big.NewInt(10_000)).Int64()
}

// NextCloseAt is when the next daily close is checked: the next 00:00 UTC, when the 23:00 bar has closed.
func NextCloseAt(now time.Time) time.Time { return now.UTC().Truncate(day).Add(day) }
