// Package newsgatetest gives strategy tests healthy, quiet News Gate signals, so a test about something else is not
// held by the gate's fail-closed rule.
package newsgatetest

import (
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate"
)

// Calm adds fresh news signals with no release, hack, depeg, or panic near the builder's time: a calendar whose only
// releases are 30 days away, an empty hack list, a flat USDT at $1, and no panic days.
func Calm(b *sdktest.Builder) *sdktest.Builder {
	now := b.Build().Now
	cal := newsgate.Calendar{Events: []newsgate.Event{
		{Kind: newsgate.KindFOMC, At: now.Add(30 * 24 * time.Hour)},
		{Kind: newsgate.KindCPI, At: now.Add(31 * 24 * time.Hour)},
	}}
	usdt := make(sdk.Candles, 0, 96)
	end := now.Truncate(time.Hour)
	for i := 96; i > 0; i-- {
		usdt = append(usdt, sdk.Candle{Start: end.Add(-time.Duration(i) * time.Hour), Interval: time.Hour,
			LowE8: 100_000_000, HighE8: 100_000_000, OpenE8: 100_000_000, CloseE8: 100_000_000})
	}
	return b.Signal(newsgate.RoleCalendar, now, time.Hour, cal).
		Signal(newsgate.RoleHacks, now, 2*time.Hour, newsgate.Hacks{}).
		Signal(newsgate.RoleUSDT, end, 2*time.Hour, usdt).
		Signal(newsgate.RoleGDELT, now.Truncate(24*time.Hour), 36*time.Hour, newsgate.Panic{})
}

// Timeline builds GDELT volume and tone timelines of n daily buckets ending with the day of now; f returns each
// day's article count, normalising total, and tone.
func Timeline(now time.Time, n int, f func(i int) (count, norm, tone float64)) (vol, tone []newsgate.GDELTPoint) {
	first := now.UTC().Truncate(24 * time.Hour).Add(-time.Duration(n-1) * 24 * time.Hour)
	for i := 0; i < n; i++ {
		c, norm, tn := f(i)
		d := first.Add(time.Duration(i) * 24 * time.Hour).Format("20060102T150405Z")
		nv := norm
		vol = append(vol, newsgate.GDELTPoint{Date: d, Value: c, Norm: &nv})
		tone = append(tone, newsgate.GDELTPoint{Date: d, Value: tn})
	}
	return vol, tone
}
