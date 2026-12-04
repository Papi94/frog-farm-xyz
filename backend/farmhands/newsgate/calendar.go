package newsgate

import (
	"time"
	_ "time/tzdata" // the calendar needs America/New_York on every host
)

// Release kinds.
const (
	KindFOMC = "fomc"
	KindCPI  = "cpi"
)

// Event is one scheduled US release.
type Event struct {
	Kind string    `json:"kind"`
	At   time.Time `json:"at"`
}

// Calendar is the official release schedule.
type Calendar struct {
	Events []Event `json:"events"`
}

var eastern = func() *time.Location {
	l, err := time.LoadLocation("America/New_York")
	if err != nil {
		panic(err)
	}
	return l
}()

// fomcDays are the second days of the FOMC meetings, when the statement comes out at 14:00 ET, from the Federal
// Reserve's FOMC calendar page, checked on 2026-12-04. 2027 dates are tentative until confirmed at the meeting before;
// an extra window can only hold buys.
var fomcDays = []string{
	"2026-01-28", "2026-03-18", "2026-04-29", "2026-06-17", "2026-07-29", "2026-09-16", "2026-10-28", "2026-12-09",
	"2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09", "2027-07-28", "2027-09-15", "2027-10-27", "2027-11-17",
}

// cpiDays are the Consumer Price Index release dates at 08:30 ET, from the BLS CPI release schedule, checked on
// 2026-12-04.
var cpiDays = []string{
	"2026-11-10", "2026-12-10",
	"2027-01-13", "2027-02-11", "2027-03-10", "2027-04-13", "2027-05-12", "2027-06-10", "2027-07-14", "2027-08-11",
	"2027-09-14", "2027-10-14", "2027-11-10", "2027-12-10",
}

// Official returns the built-in calendar. Extending it is a code change: past its last FOMC or CPI date the calendar
// no longer covers the future, the source fails, and buys hold with news-unavailable until it is extended.
func Official() Calendar {
	var c Calendar
	add := func(kind, clock string, days []string) {
		for _, d := range days {
			t, err := time.ParseInLocation("2006-01-02 15:04", d+" "+clock, eastern)
			if err != nil {
				panic(err)
			}
			c.Events = append(c.Events, Event{Kind: kind, At: t.UTC()})
		}
	}
	add(KindFOMC, "14:00", fomcDays)
	add(KindCPI, "08:30", cpiDays)
	return c
}

// Covers reports whether the calendar lists a future FOMC statement and a future CPI release after now.
func (c Calendar) Covers(now time.Time) bool {
	fomc, cpi := false, false
	for _, e := range c.Events {
		if e.At.After(now) {
			fomc = fomc || e.Kind == KindFOMC
			cpi = cpi || e.Kind == KindCPI
		}
	}
	return fomc && cpi
}

// Within returns the release whose window, w before to w after, contains now.
func (c Calendar) Within(now time.Time, w time.Duration) (Event, bool) {
	for _, e := range c.Events {
		if !now.Before(e.At.Add(-w)) && now.Before(e.At.Add(w)) {
			return e, true
		}
	}
	return Event{}, false
}

// Next returns the earliest release after from and no later than from plus within.
func (c Calendar) Next(from time.Time, within time.Duration) (Event, bool) {
	var best Event
	found := false
	for _, e := range c.Events {
		if !e.At.After(from) || e.At.After(from.Add(within)) {
			continue
		}
		if !found || e.At.Before(best.At) {
			best, found = e, true
		}
	}
	return best, found
}
