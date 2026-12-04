package reporter

import (
	"bytes"
	"encoding/json"
	"errors"
	"math/big"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Hold reason codes that are not policy check names (schemas/reports/payloads/hold.v1).
const (
	ReasonProviderHold          = "provider-hold"
	ReasonProviderError         = "provider-error"
	ReasonInvalidProviderAnswer = "invalid-provider-answer"
	ReasonPolicyRefused         = "policy-refused"
)

// Pairing maps the configured grants to their token directions, so a decision report can name its assets.
type Pairing struct {
	BuyGrant, SellGrant    *big.Int
	StockToken, QuoteToken common.Address
}

func (p Pairing) assets(grant *big.Int) (in, out common.Address, ok bool) {
	switch {
	case p.BuyGrant != nil && grant.Cmp(p.BuyGrant) == 0:
		return p.QuoteToken, p.StockToken, true
	case p.SellGrant != nil && grant.Cmp(p.SellGrant) == 0:
		return p.StockToken, p.QuoteToken, true
	}
	return common.Address{}, common.Address{}, false
}

// tick holds the allowlisted fields of one audit record that reports may carry. It is copied out of the record when
// the tick is enqueued, so the reporter never shares memory with the trade path. Free text (reasons, check details,
// route notes, error messages) is never copied.
type tick struct {
	time     time.Time
	farmhand string
	strategy audit.Strategy
	dryRun   bool
	kind     decision.Kind

	checks []checkJSON
	answer *providerJSON

	// hold
	reasonCode       string
	rateLimitedUntil map[string]int64 // grant ID to window reset time, for rate-limit holds

	// swap
	grantID         *big.Int
	assetIn         common.Address
	assetOut        common.Address
	amountIn        *big.Int
	minAmountOut    *big.Int
	routeHash       common.Hash
	routeSource     string
	quotedAmountOut *big.Int
	deadline        int64
	expiresAt       int64
	simulation      simulationJSON
	simulatedOut    *big.Int
	txHash          string

	// sdk is set for a tick an SDK strategy decided, which is reported in payload v2.
	sdk *sdkTick
}

// summarize extracts a tick from an audit record. It returns false when the tick has nothing to report: no validated
// decision (for example a snapshot or chain read failure), or a swap on a grant the Farmhand does not configure. A tick
// an SDK strategy decided carries its v2 part (summarizeSDK), with nextCheckAt interval seconds after the tick; when
// that part cannot be built, the tick is reported in v1 as before.
func summarize(rec audit.Record, pairing Pairing, interval int64) (tick, bool) {
	if rec.Policy == nil || len(rec.Decision) == 0 {
		return tick{}, false
	}
	// The audited decision passed decision.RoundTrip at rec.Time, so it decodes at that time.
	d, err := decision.Decode(rec.Decision, rec.Time)
	if err != nil {
		return tick{}, false
	}
	t := tick{
		time:     rec.Time,
		farmhand: rec.Farmhand,
		strategy: rec.Strategy,
		dryRun:   rec.DryRun,
		kind:     d.Kind,
		checks:   make([]checkJSON, 0, len(rec.Policy.Checks)),
	}
	for _, c := range rec.Policy.Checks {
		t.checks = append(t.checks, checkJSON{Name: c.Name, OK: c.OK})
	}
	// An answer that failed validation is not reported; the hold's reason code says so. The provider validates the
	// model with the same rule as the report schema (modelid.Valid); the payload builder checks it again after
	// redaction (see builder.model).
	if a := rec.Answer; a != nil && a.Validate() == nil {
		t.answer = &providerJSON{Name: a.Provider, Model: a.Model, Answer: answerJSON{Choice: string(a.Choice), Confidence: a.Confidence}}
	}

	switch d.Kind {
	case decision.KindHold:
		t.reasonCode = holdReason(rec)
		if t.reasonCode == "rate-limit" {
			t.rateLimitedUntil = rateLimits(rec, pairing)
		}
		if sdkRecord(rec) {
			summarizeSDK(&t, rec, pairing, interval)
		}
		return t, true
	case decision.KindSwap:
		in, out, ok := pairing.assets(d.GrantID)
		if !ok || d.Provider == nil {
			return tick{}, false
		}
		t.grantID = new(big.Int).Set(d.GrantID)
		t.assetIn, t.assetOut = in, out
		t.amountIn, t.minAmountOut = new(big.Int).Set(d.AmountIn), new(big.Int).Set(d.MinAmountOut)
		t.routeHash = vault.RouteHash(d.Route)
		t.deadline, t.expiresAt = d.Deadline, d.ExpiresAt
		// The decision's own provider answer is the one policy validated.
		t.answer = &providerJSON{Name: d.Provider.Name, Model: d.Provider.Model,
			Answer: answerJSON{Choice: string(d.Provider.Answer.Choice), Confidence: d.Provider.Answer.Confidence}}
		if r := rec.Policy.Route; r != nil {
			switch r.Source {
			case "uniswap-api", "static":
				t.routeSource = r.Source
			}
			if r.AdvisoryAmountOut != nil && r.AdvisoryAmountOut.Sign() > 0 {
				t.quotedAmountOut = new(big.Int).Set(r.AdvisoryAmountOut)
			}
		}
		summarizeExecution(&t, rec.Execution)
		if rec.SDK != nil {
			summarizeSDK(&t, rec, pairing, interval)
		}
		return t, true
	}
	return tick{}, false
}

func summarizeExecution(t *tick, x *exec.Result) {
	if x == nil {
		t.simulation = simulationJSON{OK: false, ErrorCode: "not-simulated"}
		return
	}
	sim := x.Simulation
	if sim != nil && sim.OK {
		t.simulation.OK = true
		if sim.AmountOut != nil && sim.AmountOut.Sign() >= 0 {
			t.simulation.AmountOut = sim.AmountOut.String()
			t.simulatedOut = new(big.Int).Set(sim.AmountOut)
		}
	} else {
		code := x.Status
		if sim == nil && code == "" {
			code = "not-simulated"
		}
		if sim != nil && sim.ErrorCode != "" && report.IsCode(sim.ErrorCode) {
			// A revert with its own catalog line, such as a guarded adapter pool check.
			code = sim.ErrorCode
		}
		if x.RateLimitedUntil > 0 {
			code = "rate-limited"
			t.simulation.RateLimitedUntil = x.RateLimitedUntil
		}
		t.simulation.ErrorCode = code
	}
	if (x.Signed || x.Submitted) && x.TxHash != "" {
		t.txHash = strings.ToLower(x.TxHash)
	}
}

// sdkRecord reports whether an SDK strategy runs the tick: the engine's outcome is recorded, or the runner held before
// the engine ran for a unit whose provider is the rules.
func sdkRecord(rec audit.Record) bool {
	if rec.SDK != nil {
		return true
	}
	return rec.Provider.Name == provider.NameRules
}

// holdReason names a hold by its first failing policy check, or by the provider outcome when no check failed.
func holdReason(rec audit.Record) string {
	for _, c := range rec.Policy.Checks {
		if !c.OK {
			return c.Name
		}
	}
	switch {
	case rec.ProviderError != "":
		return ReasonProviderError
	case rec.Answer != nil && rec.Answer.Validate() != nil:
		return ReasonInvalidProviderAnswer
	case rec.Answer != nil && rec.Answer.Choice == decision.ChoiceHold:
		return ReasonProviderHold
	}
	return ReasonPolicyRefused
}

// rateLimits returns each grant's window reset time for a rate-limit hold. The chosen grant's reading from policy is
// newer than the snapshot's.
func rateLimits(rec audit.Record, pairing Pairing) map[string]int64 {
	out := map[string]int64{}
	if rec.Snapshot != nil {
		for _, g := range rec.Snapshot.Grants {
			if g.ID != nil && g.RateLimited() && g.RateLimit.WindowResetsAt > 0 {
				out[grantKey(g.ID)] = g.RateLimit.WindowResetsAt
			}
		}
	}
	if rl := rec.Policy.RateLimit; rl != nil && rl.Remaining == 0 && rl.WindowResetsAt > 0 && rec.Answer != nil {
		var g *big.Int
		switch rec.Answer.Choice {
		case decision.ChoiceBuy:
			g = pairing.BuyGrant
		case decision.ChoiceSell:
			g = pairing.SellGrant
		}
		if g != nil {
			out[grantKey(g)] = rl.WindowResetsAt
		}
	}
	return out
}

type strategyJSON struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type answerJSON struct {
	Choice     string  `json:"choice"`
	Confidence float64 `json:"confidence"`
}

type providerJSON struct {
	Name   string     `json:"name"`
	Model  string     `json:"model"`
	Answer answerJSON `json:"answer"`
}

type checkJSON struct {
	Name string `json:"name"`
	OK   bool   `json:"ok"`
}

type simulationJSON struct {
	OK               bool   `json:"ok"`
	AmountOut        string `json:"amountOut,omitempty"`
	ErrorCode        string `json:"errorCode,omitempty"`
	RateLimitedUntil int64  `json:"rateLimitedUntil,omitempty"`
}

// holdV1 is schemas/reports/payloads/hold.v1. It has no summary: the reporter sends no free text.
type holdV1 struct {
	SchemaVersion    string        `json:"schemaVersion"`
	Strategy         strategyJSON  `json:"strategy"`
	ReasonCode       string        `json:"reasonCode"`
	Provider         *providerJSON `json:"provider,omitempty"`
	Checks           []checkJSON   `json:"checks"`
	RateLimitedUntil int64         `json:"rateLimitedUntil,omitempty"`
}

// decisionV1 is schemas/reports/payloads/decision.v1.
type decisionV1 struct {
	SchemaVersion   string         `json:"schemaVersion"`
	Strategy        strategyJSON   `json:"strategy"`
	Provider        providerJSON   `json:"provider"`
	AssetIn         string         `json:"assetIn"`
	AssetOut        string         `json:"assetOut"`
	AmountIn        string         `json:"amountIn"`
	MinAmountOut    string         `json:"minAmountOut"`
	RouteHash       string         `json:"routeHash"`
	RouteSource     string         `json:"routeSource,omitempty"`
	QuotedAmountOut string         `json:"quotedAmountOut,omitempty"`
	Deadline        int64          `json:"deadline"`
	ExpiresAt       int64          `json:"expiresAt"`
	Checks          []checkJSON    `json:"checks"`
	Simulation      simulationJSON `json:"simulation"`
	DryRun          bool           `json:"dryRun"`
}

// executionContextV1 is schemas/reports/payloads/execution-context.v1. It has no note: the reporter sends no free
// text.
type executionContextV1 struct {
	SchemaVersion      string `json:"schemaVersion"`
	TxHash             string `json:"txHash"`
	DecisionSequence   string `json:"decisionSequence"`
	SimulatedAmountOut string `json:"simulatedAmountOut,omitempty"`
	QuotedAmountOut    string `json:"quotedAmountOut,omitempty"`
}

// builder turns a tick into payload bytes. Every string passes through the redactor; the bytes are then checked
// against the kind's schema and must not contain any registered secret. The caller hashes and sends exactly these
// bytes, so nothing is canonicalized.
type builder struct{ red *redact.Redactor }

func (b builder) s(v string) string { return b.red.String(v) }

func (b builder) strategy(t tick) strategyJSON {
	return strategyJSON{Name: b.s(t.strategy.Name), Version: b.s(t.strategy.Version)}
}

func (b builder) checks(t tick) []checkJSON {
	out := make([]checkJSON, len(t.checks))
	for i, c := range t.checks {
		out[i] = checkJSON{Name: b.s(c.Name), OK: c.OK}
	}
	return out
}

// UnreportableModel replaces, in a decision report, a provider model name that does not fit the report schema's model
// pattern (report.IsModel) after redaction. The provider and decision validators enforce the same rule
// (modelid.Valid), so a validated model fails it only when the redactor changed it, because it holds a registered
// secret; the check stays as defence in depth should the rules ever diverge. The decision schema requires the provider
// block, so the decision and its execution-context are still reported instead of failing the schema check.
const UnreportableModel = "unreportable-model"

// model returns the redacted model name and whether it fits the report schema.
func (b builder) model(m string) (string, bool) {
	m = b.s(m)
	return m, report.IsModel(m)
}

func (b builder) provider(p providerJSON, model string) providerJSON {
	return providerJSON{Name: b.s(p.Name), Model: model, Answer: answerJSON{Choice: b.s(p.Answer.Choice), Confidence: p.Answer.Confidence}}
}

func (b builder) hold(t tick, grant *big.Int) ([]byte, error) {
	p := holdV1{
		SchemaVersion: "1",
		Strategy:      b.strategy(t),
		ReasonCode:    b.s(t.reasonCode),
		Checks:        b.checks(t),
	}
	// The provider block is optional in a hold: one whose model does not fit the schema is omitted.
	if t.answer != nil {
		if m, ok := b.model(t.answer.Model); ok {
			pr := b.provider(*t.answer, m)
			p.Provider = &pr
		}
	}
	if at, ok := t.rateLimitedUntil[grantKey(grant)]; ok {
		p.RateLimitedUntil = at
	}
	return b.finish(report.KindHold, p)
}

func (b builder) decision(t tick) ([]byte, error) {
	// The provider block is required in a decision: a model that does not fit the schema is replaced.
	m, ok := b.model(t.answer.Model)
	if !ok {
		m = UnreportableModel
	}
	p := decisionV1{
		SchemaVersion: "1",
		Strategy:      b.strategy(t),
		Provider:      b.provider(*t.answer, m),
		AssetIn:       b.s(t.assetIn.Hex()),
		AssetOut:      b.s(t.assetOut.Hex()),
		AmountIn:      b.s(t.amountIn.String()),
		MinAmountOut:  b.s(t.minAmountOut.String()),
		RouteHash:     b.s(t.routeHash.Hex()),
		RouteSource:   b.s(t.routeSource),
		Deadline:      t.deadline,
		ExpiresAt:     t.expiresAt,
		Checks:        b.checks(t),
		Simulation: simulationJSON{
			OK:               t.simulation.OK,
			AmountOut:        b.s(t.simulation.AmountOut),
			ErrorCode:        b.s(t.simulation.ErrorCode),
			RateLimitedUntil: t.simulation.RateLimitedUntil,
		},
		DryRun: t.dryRun,
	}
	if t.quotedAmountOut != nil {
		p.QuotedAmountOut = b.s(t.quotedAmountOut.String())
	}
	return b.finish(report.KindDecision, p)
}

func (b builder) executionContext(t tick, decisionSequence uint64) ([]byte, error) {
	p := executionContextV1{
		SchemaVersion:    "1",
		TxHash:           b.s(t.txHash),
		DecisionSequence: strconv.FormatUint(decisionSequence, 10),
	}
	if t.simulatedOut != nil {
		p.SimulatedAmountOut = b.s(t.simulatedOut.String())
	}
	if t.quotedAmountOut != nil {
		p.QuotedAmountOut = b.s(t.quotedAmountOut.String())
	}
	return b.finish(report.KindExecutionContext, p)
}

var errPayloadSecret = errors.New("payload contains a redacted value")

func (b builder) finish(kind string, v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	out := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if b.red.Contains(string(out)) || bytes.Contains(out, []byte(redact.Placeholder)) {
		return nil, errPayloadSecret
	}
	if err := report.ValidatePayload(kind, out); err != nil {
		return nil, err
	}
	return out, nil
}
