package sdk

import (
	"errors"
	"fmt"
	"math"
	"math/big"
	"strings"
	"time"
)

// Signal roles the built-in sources serve. A strategy declares the roles it needs, and the runner builds one source
// per role and market, named SignalKey(role, market).
const (
	// RoleCoinbaseTicker is Coinbase Exchange's public spot ticker. Value: Price.
	RoleCoinbaseTicker = "coinbase.ticker"
	// RoleCoinbaseHourly is Coinbase Exchange's public hourly candles, completed candles only. Value: Candles.
	RoleCoinbaseHourly = "coinbase.candles.1h"
	// RoleCoinbaseDaily is Coinbase Exchange's public daily candles, completed candles only. Value: Candles.
	RoleCoinbaseDaily = "coinbase.candles.1d"
	// RoleChainlinkRound is the latest round of a Chainlink USD feed, read over any RPC. Value: Round.
	RoleChainlinkRound = "chainlink.round"
)

// Price is a USD price with 8 decimals, such as a spot ticker.
type Price struct {
	PriceE8 int64 `json:"priceE8"`
}

// Candle is one OHLC bar with USD prices with 8 decimals.
type Candle struct {
	Start    time.Time     `json:"start"`
	Interval time.Duration `json:"interval"`
	LowE8    int64         `json:"lowE8"`
	HighE8   int64         `json:"highE8"`
	OpenE8   int64         `json:"openE8"`
	CloseE8  int64         `json:"closeE8"`
}

// End is when the bar closes.
func (c Candle) End() time.Time { return c.Start.Add(c.Interval) }

// Candles are bars sorted oldest first, without duplicates. Built-in sources return completed bars only.
type Candles []Candle

// Since returns the bars that start at or after t.
func (cs Candles) Since(t time.Time) Candles {
	for i, c := range cs {
		if !c.Start.Before(t) {
			return cs[i:]
		}
	}
	return nil
}

// Last returns the newest bar.
func (cs Candles) Last() (Candle, bool) {
	if len(cs) == 0 {
		return Candle{}, false
	}
	return cs[len(cs)-1], true
}

// CloseAt returns the close of the newest bar that ends at or before t.
func (cs Candles) CloseAt(t time.Time) (int64, bool) {
	for i := len(cs) - 1; i >= 0; i-- {
		if !cs[i].End().After(t) {
			return cs[i].CloseE8, true
		}
	}
	return 0, false
}

// Round is one Chainlink round with its answer normalised to 8 decimals.
type Round struct {
	Feed      string    `json:"feed"`
	RoundID   string    `json:"roundId"`
	AnswerE8  int64     `json:"answerE8"`
	Decimals  uint8     `json:"decimals"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// ErrDecimal marks a malformed decimal string.
var ErrDecimal = errors.New("malformed decimal")

// ParseE8 parses a plain, positive decimal string, such as "50286.18", into an integer with 8 decimals. It accepts
// only digits with an optional fractional part: no sign, exponent, spaces, or leading "+". Digits beyond the eighth
// fractional place are truncated toward zero. Values that do not fit an int64 are rejected.
func ParseE8(s string) (int64, error) {
	if s == "" || len(s) > 40 {
		return 0, ErrDecimal
	}
	whole, frac, hasDot := strings.Cut(s, ".")
	if whole == "" || (hasDot && frac == "") || !digits(whole) || (hasDot && !digits(frac)) {
		return 0, ErrDecimal
	}
	if len(whole) > 1 && whole[0] == '0' {
		return 0, ErrDecimal
	}
	if len(frac) > 8 {
		frac = frac[:8]
	}
	frac += strings.Repeat("0", 8-len(frac))
	v, ok := new(big.Int).SetString(whole+frac, 10)
	if !ok || !v.IsInt64() {
		return 0, ErrDecimal
	}
	return v.Int64(), nil
}

func digits(s string) bool {
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return s != ""
}

// ScaleToE8 converts a fixed-point integer with the given decimals to 8 decimals, truncating toward zero. It rejects
// values that do not fit an int64 and more than 36 decimals.
func ScaleToE8(v *big.Int, decimals uint8) (int64, error) {
	if v == nil || decimals > 36 {
		return 0, ErrDecimal
	}
	out := new(big.Int).Set(v)
	switch {
	case decimals > 8:
		out.Quo(out, pow10(int(decimals)-8))
	case decimals < 8:
		out.Mul(out, pow10(8-int(decimals)))
	}
	if !out.IsInt64() {
		return 0, ErrDecimal
	}
	return out.Int64(), nil
}

func pow10(n int) *big.Int { return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil) }

// GapBps is |a/b - 1| in basis points, rounded down. It returns math.MaxInt64 when b is not positive.
func GapBps(a, b int64) int64 {
	if b <= 0 || a < 0 {
		return math.MaxInt64
	}
	d := new(big.Int).Sub(big.NewInt(a), big.NewInt(b))
	d.Abs(d).Mul(d, big.NewInt(10_000)).Quo(d, big.NewInt(b))
	if !d.IsInt64() {
		return math.MaxInt64
	}
	return d.Int64()
}

// DropBps is how far now is below ref, in basis points, rounded down. It is zero or negative when now is at or above
// ref, and math.MinInt64 when ref is not positive.
func DropBps(now, ref int64) int64 {
	if ref <= 0 {
		return math.MinInt64
	}
	d := new(big.Int).Sub(big.NewInt(ref), big.NewInt(now))
	d.Mul(d, big.NewInt(10_000)).Quo(d, big.NewInt(ref))
	return d.Int64()
}

// FormatE8 renders an 8-decimal USD value with thousands separators and at most two decimals, such as "$50,286.18".
func FormatE8(v int64) string {
	neg := v < 0
	if neg {
		v = -v
	}
	cents := v / 1_000_000
	s := fmt.Sprintf("%d", cents/100)
	var b strings.Builder
	for i, r := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(r)
	}
	out := "$" + b.String()
	if c := cents % 100; c != 0 {
		out += fmt.Sprintf(".%02d", c)
	}
	if neg {
		out = "-" + out
	}
	return out
}
