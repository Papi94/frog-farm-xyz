// Package farmhand runs one Stock Trader tick: snapshot, gate, provider, policy, strict decision round trip,
// simulation, optional submission, and an audit record.
package farmhand

import (
	"context"
	"encoding/json"
	"fmt"
	"time"
	"unicode/utf8"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

// Snapshotter reads market state. *market.Reader satisfies it.
type Snapshotter interface {
	Read(ctx context.Context, req market.Request) (market.Snapshot, error)
}

// Executor runs swap decisions. *exec.Executor satisfies it.
type Executor interface {
	Run(ctx context.Context, d decision.Decision) exec.Result
}

// Auditor appends records. *audit.Log satisfies it.
type Auditor interface {
	Append(r audit.Record) error
}

// Farmhand wires one Stock Trader instance.
type Farmhand struct {
	Params          params.StockTrader
	Request         market.Request
	Snapshots       Snapshotter
	Provider        provider.Provider
	ProviderTimeout time.Duration
	Policy          *policy.Policy
	Executor        Executor
	Audit           Auditor
	Redactor        *redact.Redactor
	MarketOpen      func(time.Time) bool
	Operator        string
	DryRun          bool
	Now             func() time.Time

	// Trades holds submitted trade times for cooldown and daily limits.
	Trades []time.Time

	// SDK, when set, decides each tick with an SDK strategy instead of Provider. The rest of the tick is unchanged.
	SDK *SDKRunner

	// ParamsHash and SettingsTx, when set, are recorded on every tick: the verified settingsHash of the owner's
	// settings the hosted runner runs, and the transaction that carries them.
	ParamsHash string
	SettingsTx string

	// BuyGate, when set, is asked before an SDK buy reaches the policy. A non-nil failing check holds the buy with that
	// check as the reason; sells and holds never reach it. The hosted runner holds every buy this way while the
	// operator's gas is below the reserve, so the gas left pays for protective sells.
	BuyGate func() *policy.Check

	// Reports, when set, receives each tick's record after it is written to the audit log. Enqueue must not block;
	// *reporter.Reporter queues the record and signs and sends in the background, so reporting never delays or
	// changes a tick.
	Reports ReportQueue
}

// ReportQueue accepts written audit records for signed reporting. *reporter.Reporter satisfies it.
type ReportQueue interface {
	Enqueue(r audit.Record)
}

// Tick runs one decision cycle and always tries to write an audit record. The returned record is what was written.
func (f *Farmhand) Tick(ctx context.Context) (audit.Record, error) {
	now := f.Now()
	rec := audit.Record{
		Time:       now.UTC(),
		Farmhand:   params.Farmhand,
		Strategy:   audit.Strategy{Name: policy.StrategyName, Version: params.StrategyVersion},
		Provider:   audit.Provider{Name: f.Provider.Name(), Model: f.Provider.Model()},
		ChainID:    f.Params.ChainID,
		Vault:      f.Params.Vault.Hex(),
		Operator:   f.Operator,
		DryRun:     f.DryRun,
		ParamsHash: f.ParamsHash,
		SettingsTx: f.SettingsTx,
	}
	if f.SDK != nil {
		rec.Farmhand, rec.Strategy, rec.Provider = f.SDK.meta()
	}
	err := f.tick(ctx, now, &rec)
	if err != nil {
		rec.Error = f.Redactor.Error(err)
	}
	if aerr := f.Audit.Append(rec); aerr != nil {
		return rec, fmt.Errorf("audit append: %w", aerr)
	}
	// Reports run after the audit record is written and outside the trade path. The queue gets its own copy of the
	// fields it reports, and the tick's result does not depend on it.
	if f.Reports != nil {
		f.Reports.Enqueue(rec)
	}
	return rec, err
}

func (f *Farmhand) tick(ctx context.Context, now time.Time, rec *audit.Record) error {
	snap, err := f.Snapshots.Read(ctx, f.Request)
	if err != nil {
		return fmt.Errorf("snapshot: %w", err)
	}
	rec.Snapshot = &snap
	rec.SnapshotHash = snap.Hash()

	res, ok := f.Policy.Gate(now, snap, f.Trades)
	if !ok {
		return f.finish(ctx, now, rec, res)
	}
	if f.SDK != nil {
		return f.sdkTick(ctx, now, rec, snap)
	}

	pctx, cancel := context.WithTimeout(ctx, f.ProviderTimeout)
	ans, perr := f.Provider.Decide(pctx, provider.Input{
		Strategy: provider.Strategy{Name: policy.StrategyName, Version: params.StrategyVersion, Notes: f.Params.StrategyNotes},
		Market:   snap.ProviderView(f.MarketOpen(now)),
	})
	cancel()
	if perr != nil {
		rec.ProviderError = f.Redactor.Error(perr)
		return f.finish(ctx, now, rec, f.Policy.Hold(now, "provider error"))
	}
	rec.Answer = &ans

	res, err = f.Policy.Decide(ctx, now, snap, ans, f.Trades)
	if err != nil {
		return fmt.Errorf("policy: %w", err)
	}
	return f.finish(ctx, now, rec, res)
}

func (f *Farmhand) finish(ctx context.Context, now time.Time, rec *audit.Record, res policy.Result) error {
	res = f.redactResult(res)
	rec.Policy = &res
	// Only a decision that survives the strict decision.v1 encoder and decoder reaches the executor.
	d, raw, err := decision.RoundTrip(res.Decision, now)
	if err != nil {
		return fmt.Errorf("decision rejected: %w", err)
	}
	rec.Decision = json.RawMessage(raw)
	if d.Kind != decision.KindSwap {
		return nil
	}
	out := f.Executor.Run(ctx, d)
	out.Error = f.Redactor.String(out.Error)
	if out.Simulation != nil {
		out.Simulation.Error = f.Redactor.String(out.Simulation.Error)
	}
	rec.Execution = &out
	if out.Submitted || out.Signed {
		f.Trades = append(f.Trades, now)
	}
	return nil
}

// maxDetailBytes bounds one policy check detail or route note, which can carry RPC or API error text.
const maxDetailBytes = 512

// redactResult removes registered secrets from the free text in a policy result (hold reasons, check details, and
// route notes can carry RPC error text that includes the RPC URL) and then bounds it, so the hold decision stays
// valid and nothing secret reaches the audit log or the console.
func (f *Farmhand) redactResult(res policy.Result) policy.Result {
	res.Reason = decision.BoundReason(f.Redactor.String(res.Reason))
	res.Decision.Reason = decision.BoundReason(f.Redactor.String(res.Decision.Reason))
	checks := make([]policy.Check, len(res.Checks))
	for i, c := range res.Checks {
		c.Detail = boundText(f.Redactor.String(c.Detail))
		checks[i] = c
	}
	res.Checks = checks
	notes := make([]string, len(res.RouteNotes))
	for i, n := range res.RouteNotes {
		notes[i] = boundText(f.Redactor.String(n))
	}
	if len(notes) > 0 {
		res.RouteNotes = notes
	}
	return res
}

func boundText(s string) string {
	if len(s) <= maxDetailBytes {
		return s
	}
	cut := maxDetailBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "...(truncated)"
}
