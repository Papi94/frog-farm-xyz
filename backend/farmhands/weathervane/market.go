package weathervane

import (
	"math"
	"sort"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// Weather buckets.
const (
	WeatherCalm   = "calm"
	WeatherNormal = "normal"
	WeatherStormy = "stormy"
)

// MinVolSamples is the fewest daily rv24h snapshots the 30-day median needs (rule R1).
const MinVolSamples = 20

// Hourly is a lookup of completed hourly closes by bar end time.
type Hourly struct {
	byEnd map[int64]int64
	// Last is the newest bar's end.
	Last time.Time
}

// NewHourly indexes completed hourly candles that end at or before now.
func NewHourly(now time.Time, cs sdk.Candles) Hourly {
	h := Hourly{byEnd: make(map[int64]int64, len(cs))}
	for _, c := range cs {
		if c.Interval != time.Hour || c.End().After(now) || c.CloseE8 <= 0 {
			continue
		}
		h.byEnd[c.End().Unix()] = c.CloseE8
		if c.End().After(h.Last) {
			h.Last = c.End()
		}
	}
	return h
}

// At returns the close of the bar that ends at t.
func (h Hourly) At(t time.Time) (int64, bool) {
	v, ok := h.byEnd[t.Unix()]
	return v, ok
}

// Before returns the close of the newest bar that ends at or before t, looking back at most two hours.
func (h Hourly) Before(t time.Time) (int64, bool) {
	t = t.Truncate(time.Hour)
	for k := 0; k <= 2; k++ {
		if v, ok := h.At(t.Add(-time.Duration(k) * time.Hour)); ok {
			return v, true
		}
	}
	return 0, false
}

// RV24 is the 24-hour realized volatility ending at t: the sample standard deviation of the 24 hourly log returns
// ending at t, times the square root of 24. It reports false when any of the 25 closes is missing.
func (h Hourly) RV24(t time.Time) (float64, bool) {
	var lr [24]float64
	prev, ok := h.At(t.Add(-24 * time.Hour))
	if !ok {
		return 0, false
	}
	for k := 0; k < 24; k++ {
		cur, ok := h.At(t.Add(-time.Duration(23-k) * time.Hour))
		if !ok {
			return 0, false
		}
		lr[k] = math.Log(float64(cur) / float64(prev))
		prev = cur
	}
	mean := 0.0
	for _, v := range lr {
		mean += v
	}
	mean /= 24
	ss := 0.0
	for _, v := range lr {
		ss += (v - mean) * (v - mean)
	}
	return math.Sqrt(ss/23) * math.Sqrt(24), true
}

// Weather is the volatility bucket on a tick.
type Weather struct {
	Bucket string
	// RVBps is rv24h and MedianBps the 30-day median of daily rv24h snapshots, both in basis points.
	RVBps     int64
	MedianBps int64
	Samples   int
}

// ComputeWeather measures rv24h at the newest hourly bar and compares it with the median of the snapshots taken
// every 24 hours over the preceding 30 days (STRATEGY.md 3.2): stormy above twice the median, calm below 0.8 times.
// It reports false when rv24h is missing or fewer than MinVolSamples snapshots exist.
func ComputeWeather(h Hourly) (Weather, bool) {
	if h.Last.IsZero() {
		return Weather{}, false
	}
	rv, ok := h.RV24(h.Last)
	if !ok {
		return Weather{}, false
	}
	var snaps []float64
	for k := 1; k <= 30; k++ {
		if v, ok := h.RV24(h.Last.Add(-time.Duration(k) * 24 * time.Hour)); ok {
			snaps = append(snaps, v)
		}
	}
	w := Weather{RVBps: int64(math.Round(rv * 10_000)), Samples: len(snaps)}
	if len(snaps) < MinVolSamples {
		return w, false
	}
	sort.Float64s(snaps)
	med := snaps[len(snaps)/2]
	if len(snaps)%2 == 0 {
		med = (snaps[len(snaps)/2-1] + snaps[len(snaps)/2]) / 2
	}
	w.MedianBps = int64(math.Round(med * 10_000))
	switch {
	case rv > 2*med:
		w.Bucket = WeatherStormy
	case rv < 0.8*med:
		w.Bucket = WeatherCalm
	default:
		w.Bucket = WeatherNormal
	}
	return w, true
}

// Return24Bps is the spot reference's change against the hourly close 24 hours before the newest bar's end
// (STRATEGY.md 3.2's r24_bps), in basis points.
func Return24Bps(h Hourly, refE8 int64) (int64, bool) {
	p, ok := h.At(h.Last.Add(-24 * time.Hour))
	if !ok || p <= 0 {
		return 0, false
	}
	return -sdk.DropBps(refE8, p), true
}
