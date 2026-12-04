package news

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"strings"
	"time"
	_ "time/tzdata" // the macro calendar needs America/New_York on every host
)

// MacroEvent is a scheduled US release that opens a quiet window (R20).
type MacroEvent struct {
	Kind string    `json:"kind"` // fomc, cpi, nfp
	At   time.Time `json:"at"`
}

// Quiet window around a macro event: 30 minutes before to 60 minutes after.
const (
	QuietBefore = 30 * time.Minute
	QuietAfter  = 60 * time.Minute
)

var eastern = func() *time.Location {
	l, err := time.LoadLocation("America/New_York")
	if err != nil {
		panic(err)
	}
	return l
}()

// fomcDays are the second days of the FOMC meetings, when the statement comes out at 14:00 ET. Checked against the
// Federal Reserve's FOMC calendar page on 2026-12-04. The 2027 October meeting is listed there as a monetary policy
// strategy meeting; it is kept, because an extra quiet window can only hold.
var fomcDays = []string{
	"2026-12-09",
	"2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09", "2027-07-28", "2027-09-15", "2027-10-27", "2027-11-17",
}

// FOMCEvents are the statement times.
func FOMCEvents() []MacroEvent {
	out := make([]MacroEvent, 0, len(fomcDays))
	for _, d := range fomcDays {
		t, err := time.ParseInLocation("2006-01-02 15:04", d+" 14:00", eastern)
		if err != nil {
			panic(err)
		}
		out = append(out, MacroEvent{Kind: "fomc", At: t.UTC()})
	}
	return out
}

// FOMCTableHash binds the FOMC table into the rulebook.
var FOMCTableHash = hashJSON(fomcDays)

// FOMCCovers reports whether the table still has a meeting after t. Past its last meeting it is stale and the news
// check is unhealthy.
func FOMCCovers(t time.Time) bool {
	ev := FOMCEvents()
	return ev[len(ev)-1].At.After(t)
}

// InQuietWindow returns the event whose window contains t.
func InQuietWindow(events []MacroEvent, t time.Time) (MacroEvent, bool) {
	for _, e := range events {
		if !t.Before(e.At.Add(-QuietBefore)) && t.Before(e.At.Add(QuietAfter)) {
			return e, true
		}
	}
	return MacroEvent{}, false
}

// MaxICSBytes bounds a calendar file.
const MaxICSBytes = 2 << 20

// ParseBLSCalendar reads the BLS release calendar (iCalendar) and returns the Consumer Price Index and Employment
// Situation releases. Event names are matched against those two release names only; everything else in the file is
// ignored and no text is kept. A timed DTSTART must be UTC or carry a TZID for US Eastern time; a date-only DTSTART
// is taken as 08:30 ET, the standard release time.
func ParseBLSCalendar(data []byte) ([]MacroEvent, error) {
	if len(data) > MaxICSBytes {
		return nil, errors.New("calendar too large")
	}
	// Unfold continuation lines (RFC 5545 3.1).
	var lines []string
	sc := bufio.NewScanner(bytes.NewReader(data))
	sc.Buffer(make([]byte, 64<<10), 64<<10)
	for sc.Scan() {
		l := strings.TrimRight(sc.Text(), "\r")
		if (strings.HasPrefix(l, " ") || strings.HasPrefix(l, "\t")) && len(lines) > 0 {
			lines[len(lines)-1] += l[1:]
			continue
		}
		lines = append(lines, l)
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if len(lines) == 0 || lines[0] != "BEGIN:VCALENDAR" {
		return nil, errors.New("not an iCalendar file")
	}
	var out []MacroEvent
	in := false
	var kind, start string
	for _, l := range lines {
		switch {
		case l == "BEGIN:VEVENT":
			in, kind, start = true, "", ""
		case l == "END:VEVENT":
			if in && kind != "" {
				t, err := parseICSTime(start)
				if err != nil {
					return nil, err
				}
				out = append(out, MacroEvent{Kind: kind, At: t})
			}
			in = false
		case in && strings.HasPrefix(l, "SUMMARY"):
			_, v, _ := strings.Cut(l, ":")
			switch {
			case strings.HasPrefix(v, "Consumer Price Index"):
				kind = "cpi"
			case strings.HasPrefix(v, "Employment Situation"):
				kind = "nfp"
			}
		case in && strings.HasPrefix(l, "DTSTART"):
			start = l
		}
	}
	return out, nil
}

func parseICSTime(line string) (time.Time, error) {
	params, v, ok := strings.Cut(line, ":")
	if !ok {
		return time.Time{}, errors.New("DTSTART without a value")
	}
	loc := time.UTC
	dateOnly := strings.Contains(params, "VALUE=DATE") && !strings.Contains(params, "VALUE=DATE-TIME")
	if _, tz, ok := strings.Cut(params, "TZID="); ok {
		tz, _, _ = strings.Cut(tz, ";")
		switch strings.Trim(tz, `"`) {
		case "US-Eastern", "America/New_York", "US/Eastern", "Eastern Standard Time":
			loc = eastern
		default:
			return time.Time{}, fmt.Errorf("unknown calendar time zone")
		}
	}
	switch {
	case dateOnly || len(v) == 8:
		d, err := time.ParseInLocation("20060102 15:04", v+" 08:30", eastern)
		return d.UTC(), err
	case strings.HasSuffix(v, "Z"):
		return time.Parse("20060102T150405Z", v)
	case loc == time.UTC:
		// A floating time has no zone: refuse rather than guess.
		return time.Time{}, errors.New("calendar time without a zone")
	default:
		d, err := time.ParseInLocation("20060102T150405", v, loc)
		return d.UTC(), err
	}
}

// BLSCovers reports whether the calendar has both a CPI and an Employment Situation release after t; otherwise it is
// stale and the news check is unhealthy.
func BLSCovers(events []MacroEvent, t time.Time) bool {
	cpi, nfp := false, false
	for _, e := range events {
		if e.At.After(t) {
			cpi = cpi || e.Kind == "cpi"
			nfp = nfp || e.Kind == "nfp"
		}
	}
	return cpi && nfp
}
