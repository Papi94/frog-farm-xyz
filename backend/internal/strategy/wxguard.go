package strategy

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/book"
)

// Weathervane safeguards v1.1. They watch money lost by the Farmhand's own trading, measured from the chain book,
// not the market's moves, and parking never sells. All of them run before the pre-trade rules and before any model
// call. Every state change is a typed guard report (guard.v1) that the runner signs; on restart the state is rebuilt
// from the chain book and the last guard reports.

// GuardWaiting is the fail-closed infrastructure hold: the chain book or the guard history could not be read. It
// clears by itself once both are read.
const GuardWaiting GuardState = "waiting"

// GuardOK is the normal state, and GuardSideBlocked a guard check that removes one side (G4).
const (
	GuardOK          GuardState = "ok"
	GuardSideBlocked GuardState = "side-blocked"
)

// WxGuardParams are the safeguard thresholds. USD amounts are micro-dollars (E6).
type WxGuardParams struct {
	// G1 parks when the timing result since hire or the last resume is at or below this (-$6.00, 4% of 150).
	G1TimingE6 int64
	// G2 pauses for G2Pause when the 24-hour change in the timing result is at or below this (-$2.25); a second trip
	// within G2Window parks.
	G2DailyE6 int64
	G2Pause   time.Duration
	G2Window  time.Duration
	// G3 pauses buys for G3Pause after G3Sells consecutive sells with a realized loss after costs.
	G3Sells int
	G3Pause time.Duration
	// G4 blocks trades opposite the last one for G4Block after G4Changes direction changes in G4Window.
	G4Changes int
	G4Window  time.Duration
	G4Block   time.Duration
	// G5 parks when fill costs over G5Window reach G5FieldBps of the average field value, across permit renewals.
	G5FieldBps int64
	G5Window   time.Duration
	// G7 holds model-path trades when more than G7MaxBad of the last G7Asks live asks failed.
	G7Asks   int
	G7MaxBad int
	// G8 parks when the mean fill gap of the last G8Fills fills is above G8LimitBps (inert on Hedera's fixed spread).
	G8Fills    int
	G8LimitBps int64
	// M1 alerts the owner when the result since hire is at or below this (-$12.00, 8% of 150). It never trades.
	M1ResultE6 int64
}

// DefaultWxGuardParams are the v1.1 thresholds for a 150 tUSDC budget on Hedera (R28 limit 100 bps + 25).
func DefaultWxGuardParams() WxGuardParams {
	return WxGuardParams{
		G1TimingE6: -6_000_000,
		G2DailyE6:  -2_250_000, G2Pause: 24 * time.Hour, G2Window: 7 * 24 * time.Hour,
		G3Sells: 3, G3Pause: 72 * time.Hour,
		G4Changes: 3, G4Window: 7 * 24 * time.Hour, G4Block: 48 * time.Hour,
		G5FieldBps: 200, G5Window: 30 * 24 * time.Hour,
		G7Asks: 20, G7MaxBad: 6,
		G8Fills: 5, G8LimitBps: 125,
		M1ResultE6: -12_000_000,
	}
}

// Validate checks that every threshold is set and points the right way.
func (p WxGuardParams) Validate() error {
	if p.G1TimingE6 >= 0 || p.G2DailyE6 >= 0 || p.M1ResultE6 >= 0 {
		return errors.New("loss thresholds must be negative")
	}
	for name, d := range map[string]time.Duration{"G2Pause": p.G2Pause, "G2Window": p.G2Window, "G3Pause": p.G3Pause,
		"G4Window": p.G4Window, "G4Block": p.G4Block, "G5Window": p.G5Window} {
		if d <= 0 {
			return fmt.Errorf("%s must be positive", name)
		}
	}
	if p.G3Sells < 1 || p.G4Changes < 1 || p.G5FieldBps <= 0 || p.G7Asks < 1 || p.G7MaxBad < 0 || p.G7MaxBad >= p.G7Asks ||
		p.G8Fills < 1 || p.G8LimitBps <= 0 {
		return errors.New("guard counts and limits must be positive")
	}
	return nil
}

// GuardEvent is a guard.v1 event.
type GuardEvent string

const (
	GuardEventTripped        GuardEvent = "tripped"
	GuardEventCleared        GuardEvent = "cleared"
	GuardEventPaused         GuardEvent = "paused"
	GuardEventParked         GuardEvent = "parked"
	GuardEventResumeAccepted GuardEvent = "resume-accepted"
)

// GuardUnit is the unit of a guard report's observed value and limit.
type GuardUnit string

const (
	UnitUSDE6 GuardUnit = "usd-e6"
	UnitCount GuardUnit = "count"
	UnitBps   GuardUnit = "bps"
)

// GuardBasis names the chain data behind a guard report.
type GuardBasis struct {
	FromBlock  uint64      `json:"fromBlock"`
	ToBlock    uint64      `json:"toBlock"`
	Executions int         `json:"executions"`
	LastTx     common.Hash `json:"lastTx"`
}

// GuardReport is a typed guard.v1 record. It has no free text: every field is an enum, a number, a hash, or a time.
type GuardReport struct {
	Sequence uint64     `json:"sequence"`
	At       time.Time  `json:"at"`
	GuardID  string     `json:"guardId"`
	Event    GuardEvent `json:"event"`
	// State is the guard state this report puts the Farmhand in.
	State GuardState `json:"state"`
	Obs   int64      `json:"obs"`
	Lim   int64      `json:"lim"`
	Unit  GuardUnit  `json:"unit"`
	Basis GuardBasis `json:"basis"`
	// Resume is "owner" for parks and "time" for pauses, with ResumeAt the end of the pause.
	Resume   string     `json:"resume"`
	ResumeAt *time.Time `json:"resumeAt,omitempty"`
	// ParamsHash binds the report to the rulebook.
	ParamsHash string `json:"paramsHash"`
}

var guardIDs = map[string]bool{"G1": true, "G2": true, "G3": true, "G4": true, "G5": true, "G7": true, "G8": true, "M1": true}

// Validate checks a report's shape: a known guard, event, state, and unit, and a resume rule that matches the state.
func (r GuardReport) Validate() error {
	if !guardIDs[r.GuardID] {
		return fmt.Errorf("unknown guard %q", r.GuardID)
	}
	switch r.Event {
	case GuardEventTripped, GuardEventCleared, GuardEventPaused, GuardEventParked, GuardEventResumeAccepted:
	default:
		return fmt.Errorf("unknown guard event %q", r.Event)
	}
	switch r.Unit {
	case UnitUSDE6, UnitCount, UnitBps:
	default:
		return fmt.Errorf("unknown guard unit %q", r.Unit)
	}
	if r.At.IsZero() {
		return errors.New("guard report needs a time")
	}
	switch r.State {
	case GuardParked:
		if r.Resume != "owner" || r.ResumeAt != nil {
			return errors.New("a park resumes only by the owner")
		}
	case GuardPaused, GuardBuysPaused:
		if r.Resume != "time" || r.ResumeAt == nil || !r.ResumeAt.After(r.At) {
			return errors.New("a pause needs a resume time after the report")
		}
	case GuardOK:
		if r.ResumeAt != nil {
			return errors.New("an ok report has no resume time")
		}
	default:
		return fmt.Errorf("unknown guard state %q", r.State)
	}
	return nil
}

// GuardLog is the Farmhand's guard history (its signed guard.v1 reports). In production it is read from the
// indexer.
//
// TODO(weathervane): add the indexer-backed GuardLog once guard.v1 has a schema and an ingest route; until then the
// runner uses MemoryGuardLog and a restart without the indexer waits.
type GuardLog interface {
	Reports(ctx context.Context) ([]GuardReport, error)
	Append(ctx context.Context, r GuardReport) error
}

// MemoryGuardLog is an in-process GuardLog for tests and dry runs.
type MemoryGuardLog struct {
	List []GuardReport
	Err  error
}

func (m *MemoryGuardLog) Reports(context.Context) ([]GuardReport, error) {
	if m.Err != nil {
		return nil, m.Err
	}
	return append([]GuardReport(nil), m.List...), nil
}

func (m *MemoryGuardLog) Append(_ context.Context, r GuardReport) error {
	if m.Err != nil {
		return m.Err
	}
	m.List = append(m.List, r)
	return nil
}

// FarmhandResume is the owner-signed message that lifts a park (EIP-712 domain "Frog Farm Owner Approval" v1).
type FarmhandResume struct {
	Vault          common.Address
	Operator       common.Address
	BuyGrantID     *big.Int
	SellGrantID    *big.Int
	ParkedSequence uint64
	ParamsHash     common.Hash
	ExpiresAt      uint64
	Signature      []byte
}

// ResumeVerifier checks an owner-signed FarmhandResume against vault.owner() on chain.
type ResumeVerifier interface {
	VerifyResume(ctx context.Context, r FarmhandResume) error
}

// ErrResumeNotImplemented is returned by NoResumeVerifier.
var ErrResumeNotImplemented = errors.New("owner-signed resume is not implemented: a parked Farmhand stays parked")

// NoResumeVerifier refuses every resume.
//
// TODO(weathervane): verify FarmhandResume as EIP-712 typed data (domain "Frog Farm Owner Approval" v1), require the
// signer to be vault.owner() read on chain, the grant ids and operator to match, ParkedSequence to equal the park's
// sequence, ParamsHash to equal the running rulebook, and ExpiresAt to be in the future; add shared vectors and a cast
// check. Until then the owner's way out of a park is to revoke and re-grant.
type NoResumeVerifier struct{}

func (NoResumeVerifier) VerifyResume(context.Context, FarmhandResume) error {
	return ErrResumeNotImplemented
}

// WxGuardState is the persisted guard state.
type WxGuardState struct {
	State GuardState `json:"state"`
	// Until ends a pause.
	Until time.Time `json:"until,omitzero"`
	// By is the guard that set the state.
	By string `json:"by,omitempty"`
	// Baseline is when G1 starts measuring: the hire, or the last accepted resume.
	Baseline time.Time `json:"baseline"`
	// G2Trips are the times of G2 trips, for the second-trip park.
	G2Trips []time.Time `json:"g2Trips,omitempty"`
	// Sequence is the last guard report's sequence; ParkedSequence the park's, for FarmhandResume.
	Sequence       uint64 `json:"sequence"`
	ParkedSequence uint64 `json:"parkedSequence,omitempty"`
}

// Restore rebuilds the guard state from the guard history at startup, failing closed:
//   - the history cannot be read: WAITING, which clears once it can be read;
//   - the history is malformed (an invalid report, or sequences out of order): PARKED, because the state is unknown;
//   - otherwise the replayed state. A park in the history stays a park: a resume-accepted record lifts it only if the
//     verifier accepts the resume, and NoResumeVerifier never does.
func Restore(ctx context.Context, log GuardLog, hire time.Time) WxGuardState {
	reports, err := log.Reports(ctx)
	if err != nil {
		return WxGuardState{State: GuardWaiting, By: "S1.guard", Baseline: hire}
	}
	st := WxGuardState{State: GuardOK, Baseline: hire}
	for i, r := range reports {
		if r.Validate() != nil || (i > 0 && r.Sequence <= reports[i-1].Sequence) || r.At.Before(hire) {
			return WxGuardState{State: GuardParked, By: "restore", Baseline: hire, Sequence: maxSeq(reports)}
		}
		st.Sequence = r.Sequence
		if r.GuardID == "G2" && (r.Event == GuardEventPaused || r.Event == GuardEventParked) {
			st.G2Trips = append(st.G2Trips, r.At)
		}
		switch {
		case st.State == GuardParked:
			// Only a verified resume lifts a park, and resume records are not trusted on replay without the signed
			// message, so a park in the history holds.
		case r.State == GuardParked:
			st.State, st.By, st.Until, st.ParkedSequence = GuardParked, r.GuardID, time.Time{}, r.Sequence
		case r.State == GuardPaused || r.State == GuardBuysPaused:
			st.State, st.By, st.Until = r.State, r.GuardID, *r.ResumeAt
		case r.State == GuardOK && r.Event == GuardEventCleared:
			st.State, st.By, st.Until = GuardOK, "", time.Time{}
		}
	}
	return st
}

func maxSeq(rs []GuardReport) uint64 {
	var m uint64
	for _, r := range rs {
		m = max(m, r.Sequence)
	}
	return m
}

// Resume asks the verifier to lift a park. Any verifier error leaves the state parked.
func (s *WxGuardState) Resume(ctx context.Context, v ResumeVerifier, r FarmhandResume, now time.Time) error {
	if s.State != GuardParked {
		return errors.New("not parked")
	}
	if v == nil {
		return ErrResumeNotImplemented
	}
	if r.ParkedSequence != s.ParkedSequence {
		return errors.New("resume names another park")
	}
	if err := v.VerifyResume(ctx, r); err != nil {
		return err
	}
	s.State, s.By, s.Until, s.Baseline = GuardOK, "", time.Time{}, now
	return nil
}

// FieldSample is the field's value (vault quote plus base at X1) at a time, for G5's average.
type FieldSample struct {
	At      time.Time
	ValueE6 int64
}

// GuardInputs are what one guard evaluation reads.
type GuardInputs struct {
	Now  time.Time
	Book book.Book
	// PriceNowE8, PriceBaselineE8, and PriceDayAgoE8 are the asset prices current now, at the G1 baseline, and 24
	// hours ago. PriceHireE8 is the price at hire (M1).
	PriceNowE8, PriceBaselineE8, PriceDayAgoE8 int64
	// FieldNowE6 and FieldSamples give G5 its average field value over the window. Samples outside the window are
	// ignored; with none, the current value is the average.
	FieldNowE6   int64
	FieldSamples []FieldSample
	// ThroughBlock is the block the book was read to.
	ThroughBlock uint64
}

// Alert is an owner notice with no trade effect (M1).
type Alert struct {
	ID   string    `json:"id"`
	Obs  int64     `json:"obs"`
	Lim  int64     `json:"lim"`
	Unit GuardUnit `json:"unit"`
}

// GuardCheck is one safeguard's reading on a tick, listed whether or not it fired.
type GuardCheck struct {
	ID    string     `json:"id"`
	State GuardState `json:"state"`
	Obs   int64      `json:"obs"`
	Lim   int64      `json:"lim"`
	Unit  GuardUnit  `json:"unit"`
}

// GuardOutcome is the result of one evaluation.
type GuardOutcome struct {
	State  WxGuardState  `json:"state"`
	Checks []GuardCheck  `json:"checks"`
	Trips  []GuardReport `json:"trips,omitempty"`
	Alerts []Alert       `json:"alerts,omitempty"`
	// NoBuyBy and NoSellBy name a guard that removes one side while trading continues (G3, G4).
	NoBuyBy     string    `json:"noBuyBy,omitempty"`
	NoSellBy    string    `json:"noSellBy,omitempty"`
	NoBuyUntil  time.Time `json:"noBuyUntil,omitzero"`
	NoSellUntil time.Time `json:"noSellUntil,omitzero"`
	// WaitBy names a guard whose input is unknown (G5 without a field value); the tick holds and nothing trips.
	WaitBy string `json:"waitBy,omitempty"`
	// Timing figures, for the report's book claim.
	TimingE6          int64 `json:"timingE6"`
	DayChangeE6       int64 `json:"dayChangeE6"`
	ResultSinceHireE6 int64 `json:"resultSinceHireE6"`
	Fees30dE6         int64 `json:"fees30dE6"`
}

// EvaluateGuards applies G1-G5, G8, and M1 to the chain book, in that order, from a restored state. A parked or
// waiting state is returned unchanged. A pause that has ended clears. G2 is not re-evaluated while paused, so one
// bad day trips once. G7 is model health and is checked by the caller (ModelHealth).
func EvaluateGuards(p WxGuardParams, st WxGuardState, in GuardInputs, paramsHash string) GuardOutcome {
	out := GuardOutcome{State: st}
	if st.State == GuardParked || st.State == GuardWaiting {
		return out
	}
	now, b := in.Now, in.Book
	fromBlock := uint64(0)
	if len(b.Fills) > 0 {
		fromBlock = b.Fills[0].Block
	}
	lastBlock, lastTx := b.Through()
	basis := GuardBasis{FromBlock: fromBlock, ToBlock: max(in.ThroughBlock, lastBlock), Executions: len(b.Fills), LastTx: lastTx}
	report := func(id string, ev GuardEvent, state GuardState, obs, lim int64, unit GuardUnit, until *time.Time) {
		out.State.Sequence++
		r := GuardReport{Sequence: out.State.Sequence, At: now, GuardID: id, Event: ev, State: state, Obs: obs, Lim: lim,
			Unit: unit, Basis: basis, Resume: "time", ResumeAt: until, ParamsHash: paramsHash}
		if state == GuardParked {
			r.Resume = "owner"
			out.State.ParkedSequence = r.Sequence
		}
		if state == GuardOK {
			r.Resume = ""
		}
		out.Trips = append(out.Trips, r)
	}
	park := func(id string, obs, lim int64, unit GuardUnit) {
		out.State.State, out.State.By, out.State.Until = GuardParked, id, time.Time{}
		report(id, GuardEventParked, GuardParked, obs, lim, unit, nil)
	}
	check := func(id string, state GuardState, obs, lim int64, unit GuardUnit) {
		out.Checks = append(out.Checks, GuardCheck{ID: id, State: state, Obs: obs, Lim: lim, Unit: unit})
	}

	// An ended pause clears first.
	if (st.State == GuardPaused || st.State == GuardBuysPaused) && !now.Before(st.Until) {
		by := st.By
		out.State.State, out.State.By, out.State.Until = GuardOK, "", time.Time{}
		if guardIDs[by] {
			report(by, GuardEventCleared, GuardOK, 0, 0, UnitCount, nil)
		}
	}

	// Unknown prices must never trip a sticky park: the tick waits instead.
	if in.PriceNowE8 <= 0 || in.PriceBaselineE8 <= 0 || in.PriceDayAgoE8 <= 0 || b.HirePriceE8 <= 0 {
		out.WaitBy = "S1.prices"
		return out
	}
	sinceBaseline := b.Window(st.Baseline, now, in.PriceBaselineE8, in.PriceNowE8)
	out.TimingE6 = sinceBaseline.TimingE6
	dayAgo := now.Add(-24 * time.Hour)
	timingDayAgo := int64(0)
	if dayAgo.After(st.Baseline) {
		timingDayAgo = b.Window(st.Baseline, dayAgo, in.PriceBaselineE8, in.PriceDayAgoE8).TimingE6
	}
	out.DayChangeE6 = out.TimingE6 - timingDayAgo
	out.ResultSinceHireE6 = b.Window(b.Hire, now, b.HirePriceE8, in.PriceNowE8).ResultE6
	out.Fees30dE6 = b.FeesSince(now.Add(-p.G5Window), now)

	// G1: the timing result since the baseline.
	if out.TimingE6 <= p.G1TimingE6 {
		check("G1", GuardParked, out.TimingE6, p.G1TimingE6, UnitUSDE6)
		park("G1", out.TimingE6, p.G1TimingE6, UnitUSDE6)
		return out
	}
	check("G1", GuardOK, out.TimingE6, p.G1TimingE6, UnitUSDE6)

	// G5: fees over the rolling window against the average field value.
	avgField := averageField(in.FieldNowE6, in.FieldSamples, now.Add(-p.G5Window))
	feeLim := avgField * p.G5FieldBps / 10_000
	if avgField <= 0 {
		// An unknown field value must not park (a park is sticky); the tick waits instead.
		check("G5", GuardWaiting, out.Fees30dE6, 0, UnitUSDE6)
		out.WaitBy = "G5"
		return out
	}
	if out.Fees30dE6 >= feeLim {
		check("G5", GuardParked, out.Fees30dE6, feeLim, UnitUSDE6)
		park("G5", out.Fees30dE6, feeLim, UnitUSDE6)
		return out
	}
	check("G5", GuardOK, out.Fees30dE6, feeLim, UnitUSDE6)

	// G8: fill quality.
	gaps := b.RecentFeeGapsBps(now, p.G8Fills)
	meanGap := int64(0)
	if len(gaps) > 0 {
		for _, g := range gaps {
			meanGap += g
		}
		meanGap /= int64(len(gaps))
	}
	if FillQualityTrips(gaps, p.G8LimitBps) {
		check("G8", GuardParked, meanGap, p.G8LimitBps, UnitBps)
		park("G8", meanGap, p.G8LimitBps, UnitBps)
		return out
	}
	check("G8", GuardOK, meanGap, p.G8LimitBps, UnitBps)

	// G2: the 24-hour change in the timing result. Not re-evaluated while paused.
	if out.State.State == GuardPaused {
		check("G2", GuardPaused, out.DayChangeE6, p.G2DailyE6, UnitUSDE6)
	} else if out.DayChangeE6 <= p.G2DailyE6 {
		recent := false
		for _, t := range st.G2Trips {
			if now.Sub(t) < p.G2Window {
				recent = true
			}
		}
		out.State.G2Trips = append(out.State.G2Trips, now)
		if recent {
			check("G2", GuardParked, out.DayChangeE6, p.G2DailyE6, UnitUSDE6)
			park("G2", out.DayChangeE6, p.G2DailyE6, UnitUSDE6)
			return out
		}
		until := now.Add(p.G2Pause)
		out.State.State, out.State.By, out.State.Until = GuardPaused, "G2", until
		check("G2", GuardPaused, out.DayChangeE6, p.G2DailyE6, UnitUSDE6)
		report("G2", GuardEventPaused, GuardPaused, out.DayChangeE6, p.G2DailyE6, UnitUSDE6, &until)
	} else {
		check("G2", GuardOK, out.DayChangeE6, p.G2DailyE6, UnitUSDE6)
	}

	// G3: losing trims pause buys, from the chain alone (the pause runs from the last losing sell).
	streak, lastLoss := b.LosingSellStreak(now)
	if streak >= p.G3Sells && now.Before(lastLoss.Add(p.G3Pause)) {
		until := lastLoss.Add(p.G3Pause)
		out.NoBuyBy, out.NoBuyUntil = "G3", until
		check("G3", GuardBuysPaused, int64(streak), int64(p.G3Sells), UnitCount)
		if out.State.State == GuardOK || (out.State.State == GuardBuysPaused && !out.State.Until.Equal(until)) {
			out.State.State, out.State.By, out.State.Until = GuardBuysPaused, "G3", until
			report("G3", GuardEventPaused, GuardBuysPaused, int64(streak), int64(p.G3Sells), UnitCount, &until)
		}
	} else {
		check("G3", GuardOK, int64(streak), int64(p.G3Sells), UnitCount)
	}

	// G4: flip-flopping blocks the side opposite the last fill.
	changes, lastChange := b.DirectionChanges(now, p.G4Window)
	if changes >= p.G4Changes && now.Before(lastChange.Add(p.G4Block)) {
		until := lastChange.Add(p.G4Block)
		last := b.Fills[len(b.Fills)-1].Side
		if last == book.SideBuy {
			out.NoSellBy, out.NoSellUntil = "G4", until
		} else if out.NoBuyBy == "" {
			out.NoBuyBy, out.NoBuyUntil = "G4", until
		}
		check("G4", GuardSideBlocked, int64(changes), int64(p.G4Changes), UnitCount)
	} else {
		check("G4", GuardOK, int64(changes), int64(p.G4Changes), UnitCount)
	}

	// M1: a market-loss notice. No trade effect.
	if out.ResultSinceHireE6 <= p.M1ResultE6 {
		out.Alerts = append(out.Alerts, Alert{ID: "M1", Obs: out.ResultSinceHireE6, Lim: p.M1ResultE6, Unit: UnitUSDE6})
	}
	return out
}

// averageField is the mean of the samples at or after since, plus the current value.
func averageField(now int64, samples []FieldSample, since time.Time) int64 {
	sum, n := now, int64(1)
	for _, s := range samples {
		if !s.At.Before(since) && s.ValueE6 > 0 {
			sum += s.ValueE6
			n++
		}
	}
	return sum / n
}

// ModelHealth is G7: the outcomes of the last live model asks. Cached readings are not asks and are not recorded.
type ModelHealth struct {
	size, maxBad int
	bad          []bool
}

// NewModelHealth tracks the last asks and holds model-path trades when more than maxBad failed.
func NewModelHealth(asks, maxBad int) *ModelHealth { return &ModelHealth{size: asks, maxBad: maxBad} }

// Record adds one live ask. failed is true for an error, a refusal, an invalid answer, or an order disagreement.
func (m *ModelHealth) Record(failed bool) {
	m.bad = append(m.bad, failed)
	if len(m.bad) > m.size {
		m.bad = m.bad[len(m.bad)-m.size:]
	}
}

// Bad is the number of failed asks among the last ones.
func (m *ModelHealth) Bad() int {
	n := 0
	for _, b := range m.bad {
		if b {
			n++
		}
	}
	return n
}

// Healthy reports whether model-path trades may proceed.
func (m *ModelHealth) Healthy() bool { return m.Bad() <= m.maxBad }
