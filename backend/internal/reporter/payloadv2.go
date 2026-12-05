package reporter

import (
	"errors"
	"math/big"
	"regexp"
	"strconv"
	"strings"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// Payload v2 (schemas/reports/payloads/*.v2) for ticks an SDK strategy decided. Every explanation is a typed reason
// from the engine's outcome with the fields its catalog template needs, so the app renders it from catalog.json; a
// hold also carries the outcome's state, its watch lines, and how many ticks in a row it repeated (coalesce).

// Runner hold codes in the catalog's shared lines (internal/catalog): a hold the runner decides on one of its own
// checks, rather than the strategy, is reported as one of these.
const (
	// CodeRunnerCheck carries the failed check's name as the name field check.
	CodeRunnerCheck = "runner-check"
	// CodeOperatorGasLow is the fleet-wide buy hold while the operator's gas is below its reserve.
	CodeOperatorGasLow = "operator-gas-low"
)

// runnerCodes maps runner check names to the catalog code that says them; any other check is runner-check.
var runnerCodes = map[string]string{
	"rate-limit":              string(sdk.CodeWindow),
	"grant-configured":        string(sdk.CodeNoPermit),
	"grant-exists":            string(sdk.CodeNoPermit),
	"grant-not-revoked":       string(sdk.CodePermitExpired),
	"grant-not-expired":       string(sdk.CodePermitExpired),
	"deadline-exceeds-permit": "deadline-exceeds-permit",
	"operator-gas-low":        CodeOperatorGasLow,
	"basis-unverified":        string(sdk.CodeBasisUnverified),
	// The runner holds a price-check-off swap through a guarded adapter in its production profile before simulating;
	// the shared simulation line says it.
	"oracle-check-required": minout.HoldOracleCheckRequired,
}

// maxReportChecks bounds the checks a v2 report carries; the payload size test covers 24.
const maxReportChecks = 24

// maxCoalesceCount is the largest coalesce.count the schema allows.
const maxCoalesceCount = 9_999_999_999

type fieldV2 struct {
	Key      string `json:"key"`
	Kind     string `json:"kind"`
	Value    string `json:"value"`
	Decimals *uint8 `json:"decimals,omitempty"`
	Symbol   string `json:"symbol,omitempty"`
}

type reasonV2 struct {
	Code   string    `json:"code"`
	Fields []fieldV2 `json:"fields"`
}

type strategyV2 struct {
	Name     string `json:"name"`
	Version  string `json:"version"`
	Rulebook string `json:"rulebook,omitempty"`
}

type providerV2 struct {
	Name string `json:"name"`
}

type positionV2 struct {
	Asset       string `json:"asset"`
	Fills       string `json:"fills"`
	Fingerprint string `json:"fingerprint"`
}

type coalesceV2 struct {
	Count   string `json:"count"`
	SinceAt string `json:"sinceAt"`
}

// holdV2 is schemas/reports/payloads/hold.v2.
type holdV2 struct {
	SchemaVersion string      `json:"schemaVersion"`
	Strategy      strategyV2  `json:"strategy"`
	Provider      providerV2  `json:"provider"`
	SettingsHash  string      `json:"settingsHash"`
	DryRun        bool        `json:"dryRun"`
	State         string      `json:"state"`
	ReasonCode    string      `json:"reasonCode"`
	Reasons       []reasonV2  `json:"reasons"`
	Watch         []reasonV2  `json:"watch"`
	Position      *positionV2 `json:"position,omitempty"`
	CheckedAt     string      `json:"checkedAt"`
	NextCheckAt   string      `json:"nextCheckAt"`
	Coalesce      coalesceV2  `json:"coalesce"`
	Checks        []checkJSON `json:"checks"`
}

// decisionV2 is schemas/reports/payloads/decision.v2.
type decisionV2 struct {
	SchemaVersion   string         `json:"schemaVersion"`
	Strategy        strategyV2     `json:"strategy"`
	Provider        providerV2     `json:"provider"`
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
	SettingsHash    string         `json:"settingsHash"`
	State           string         `json:"state"`
	Reasons         []reasonV2     `json:"reasons"`
	Watch           []reasonV2     `json:"watch"`
	Position        *positionV2    `json:"position,omitempty"`
	CheckedAt       string         `json:"checkedAt"`
	NextCheckAt     string         `json:"nextCheckAt"`
}

// executionContextV2 is schemas/reports/payloads/execution-context.v2.
type executionContextV2 struct {
	SchemaVersion      string `json:"schemaVersion"`
	TxHash             string `json:"txHash"`
	DecisionSequence   string `json:"decisionSequence"`
	SimulatedAmountOut string `json:"simulatedAmountOut,omitempty"`
	QuotedAmountOut    string `json:"quotedAmountOut,omitempty"`
	SettingsHash       string `json:"settingsHash,omitempty"`
}

// sdkTick is the v2 part of a tick an SDK strategy decided: its reasons and watch lines already in report form.
type sdkTick struct {
	rulebook     string
	settingsHash string
	state        string
	reasons      []reasonV2
	watch        []reasonV2
	position     *positionV2
	checkedAt    int64
	nextCheckAt  int64
}

var (
	fieldKeyV2    = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9]{0,23}$`)
	symbolV2      = regexp.MustCompile(`^[A-Za-z0-9.]{1,16}$`)
	nameV2        = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)
	nameRunV2     = regexp.MustCompile(`[^a-z0-9]+`)
	bytes32RE     = regexp.MustCompile(`^0x[0-9a-f]{64}$`)
	errNoV2Reason = errors.New("no reportable reason")
)

// summarizeSDK fills the v2 part of a tick from the record's SDK outcome, or for a hold the runner decided before the
// engine ran, from the hold code alone. It reports false when the tick cannot be reported in v2: no settings hash, or
// no reason the catalog can say.
func summarizeSDK(t *tick, rec audit.Record, pairing Pairing, interval int64) bool {
	var out sdk.Outcome
	if rec.SDK != nil {
		out = rec.SDK.Outcome
	}
	hash := strings.ToLower(rec.ParamsHash)
	if hash == "" {
		hash = strings.ToLower(out.SettingsHash)
	}
	if !bytes32RE.MatchString(hash) {
		return false
	}
	s := &sdkTick{rulebook: out.Rulebook, settingsHash: hash, checkedAt: rec.Time.Unix(), nextCheckAt: rec.Time.Unix() + interval}
	strategy := rec.Strategy.Name
	spec, _ := sdk.Lookup(strategy)
	ctx := out.Context
	if len(ctx) == 0 && rec.Snapshot != nil {
		// A hold before the engine ran, such as the runner's own pacing gate: the snapshot names the tokens.
		ctx = []sdk.Field{sdk.Symbol("asset", rec.Snapshot.Stock.Symbol), sdk.Symbol("stable", rec.Snapshot.Quote.Symbol)}
	}

	var reasons []sdk.Reason
	switch {
	case t.kind == decision.KindHold:
		code := t.reasonCode
		if out.Action == sdk.ActionHold && out.Hold != nil && string(out.Hold.Code) == code {
			// The engine or the strategy decided the hold: its state, and the strategy's own reasons when it decided.
			s.state = string(out.State)
			reasons = []sdk.Reason{*out.Hold}
			if out.DecidedBy == "strategy" && len(out.Reasons) > 0 {
				reasons = out.Reasons
			}
		} else {
			// The runner held on one of its own checks.
			s.state = string(sdk.StateWaiting)
			reasons = []sdk.Reason{runnerReason(code)}
		}
	default:
		s.state = string(out.State)
		reasons = out.Reasons
	}
	if s.state == "" {
		s.state = string(sdk.StateWaiting)
	}
	// The oracle stage's notes follow: price-check-off says the trade's minimum came from a venue quote and the owner's
	// slippage limit, and not-priced that a token has no feed. They never lead.
	if len(reasons) > 0 {
		reasons = append(append([]sdk.Reason(nil), reasons...), out.Notes...)
	}
	for i, r := range reasons {
		if len(s.reasons) >= report.MaxReasons {
			break
		}
		v, err := reasonToV2(spec, strategy, r, ctx)
		if err != nil {
			if i == 0 {
				// The decisive reason must lead; one the catalog cannot say is named by its code instead.
				v, err = reasonToV2(spec, strategy, runnerReason(string(r.Code)), ctx)
				if err != nil {
					return false
				}
			} else {
				continue
			}
		}
		s.reasons = append(s.reasons, v)
	}
	if len(s.reasons) == 0 {
		return false
	}
	for _, r := range out.Watch {
		if len(s.watch) >= report.MaxWatch {
			break
		}
		if v, err := reasonToV2(spec, strategy, r, ctx); err == nil {
			s.watch = append(s.watch, v)
		}
	}
	if rec.SDK == nil {
		t.sdk = s
		return true
	}
	if p := rec.SDK.Position; p != nil && bytes32RE.MatchString(strings.ToLower(p.Fingerprint)) && p.Fills >= 0 {
		s.position = &positionV2{Asset: strings.ToLower(pairing.StockToken.Hex()), Fills: strconv.Itoa(p.Fills),
			Fingerprint: strings.ToLower(p.Fingerprint)}
	}
	t.sdk = s
	return true
}

// runnerReason says a runner check: its catalog code, or runner-check naming it.
func runnerReason(check string) sdk.Reason {
	if c, ok := runnerCodes[check]; ok {
		return sdk.R(sdk.Code(c))
	}
	return sdk.R(CodeRunnerCheck, sdk.Name("check", check))
}

// reasonToV2 converts a reason to a v2 reason the catalog can render: the fields its template names first, from the
// reason or the outcome's context fields (asset, stable, amount), then the reason's other fields in order, at most
// report.MaxReasonFields in all. A field that does not fit the v2 rules is dropped; a name is lowercased with every
// other character run turned into a hyphen. The code must be in the catalog for the strategy.
func reasonToV2(spec sdk.Spec, strategy string, r sdk.Reason, ctx []sdk.Field) (reasonV2, error) {
	code := string(r.Code)
	if !report.CatalogHas(strategy, code) {
		return reasonV2{}, errNoV2Reason
	}
	out := reasonV2{Code: code, Fields: []fieldV2{}}
	used := map[string]bool{}
	add := func(f sdk.Field) {
		if used[f.Key] || len(out.Fields) >= report.MaxReasonFields {
			return
		}
		if v, ok := fieldToV2(f); ok {
			used[f.Key] = true
			out.Fields = append(out.Fields, v)
		}
	}
	tmpl, ok := sdk.Template(spec, r.Code)
	if !ok {
		tmpl, ok = templateOf(r.Code)
	}
	if ok {
		for _, k := range sdk.Placeholders(tmpl) {
			if f, ok := r.Field(k); ok {
				add(f)
				continue
			}
			for _, f := range ctx {
				if f.Key == k {
					add(f)
					break
				}
			}
		}
	}
	for _, f := range r.Fields {
		add(f)
	}
	return out, nil
}

// templateOf is the template of a runner code, which no spec declares.
func templateOf(c sdk.Code) (string, bool) {
	if string(c) == CodeRunnerCheck {
		return "{check}", true
	}
	return sdk.BuiltinTemplate(c)
}

// fieldToV2 converts one field, or reports false when it cannot be said in v2.
func fieldToV2(f sdk.Field) (fieldV2, bool) {
	if !fieldKeyV2.MatchString(f.Key) || f.Validate() != nil {
		return fieldV2{}, false
	}
	v := fieldV2{Key: f.Key, Kind: string(f.Kind)}
	switch f.Kind {
	case sdk.KindBps, sdk.KindPriceE8, sdk.KindCount, sdk.KindSeconds, sdk.KindTime, sdk.KindProb:
		v.Value = strconv.FormatInt(f.Int, 10)
	case sdk.KindAmount:
		if f.Raw == nil || !symbolV2.MatchString(f.Text) {
			return fieldV2{}, false
		}
		d := f.Decimals
		v.Value, v.Decimals, v.Symbol = new(big.Int).Set(f.Raw).String(), &d, f.Text
	case sdk.KindSymbol:
		if !symbolV2.MatchString(f.Text) {
			return fieldV2{}, false
		}
		v.Value = f.Text
	case sdk.KindName:
		n := strings.Trim(nameRunV2.ReplaceAllString(strings.ToLower(f.Text), "-"), "-")
		if !nameV2.MatchString(n) {
			return fieldV2{}, false
		}
		v.Value = n
	default:
		return fieldV2{}, false
	}
	return v, true
}

func (b builder) strategyV2(t tick) strategyV2 {
	return strategyV2{Name: b.s(t.strategy.Name), Version: b.s(t.strategy.Version), Rulebook: b.s(t.sdk.rulebook)}
}

func (b builder) reasonsV2(rs []reasonV2) []reasonV2 {
	out := make([]reasonV2, len(rs))
	for i, r := range rs {
		c := reasonV2{Code: b.s(r.Code), Fields: make([]fieldV2, len(r.Fields))}
		for j, f := range r.Fields {
			f.Key, f.Value, f.Symbol = b.s(f.Key), b.s(f.Value), b.s(f.Symbol)
			c.Fields[j] = f
		}
		out[i] = c
	}
	return out
}

func (b builder) checksV2(t tick) []checkJSON {
	cs := b.checks(t)
	if len(cs) > maxReportChecks {
		cs = cs[:maxReportChecks]
	}
	return cs
}

func (b builder) positionV2(t tick) *positionV2 {
	p := t.sdk.position
	if p == nil {
		return nil
	}
	return &positionV2{Asset: b.s(p.Asset), Fills: b.s(p.Fills), Fingerprint: b.s(p.Fingerprint)}
}

// fitReasons builds a payload with reasons, dropping trailing reasons while it is over the size cap.
func fitReasons(rs []reasonV2, build func([]reasonV2) ([]byte, error)) ([]byte, error) {
	for n := len(rs); ; n-- {
		out, err := build(rs[:n])
		var re *report.Error
		if err == nil || n <= 1 || !errors.As(err, &re) || re.Code != report.CodePayloadTooLarge {
			return out, err
		}
	}
}

// holdV2 builds a hold.v2 payload for the tick with the grant's coalesce counter.
func (b builder) holdV2(t tick, count uint64, sinceAt int64) ([]byte, error) {
	s := t.sdk
	return fitReasons(b.reasonsV2(s.reasons), func(rs []reasonV2) ([]byte, error) {
		return b.finish(report.KindHold, holdV2{
			SchemaVersion: report.PayloadV2,
			Strategy:      b.strategyV2(t),
			Provider:      providerV2{Name: report.ProviderRules},
			SettingsHash:  b.s(s.settingsHash),
			DryRun:        t.dryRun,
			State:         b.s(s.state),
			ReasonCode:    rs[0].Code,
			Reasons:       rs,
			Watch:         b.reasonsV2(s.watch),
			Position:      b.positionV2(t),
			CheckedAt:     strconv.FormatInt(s.checkedAt, 10),
			NextCheckAt:   strconv.FormatInt(s.nextCheckAt, 10),
			Coalesce:      coalesceV2{Count: strconv.FormatUint(count, 10), SinceAt: strconv.FormatInt(sinceAt, 10)},
			Checks:        b.checksV2(t),
		})
	})
}

// decisionV2 builds a decision.v2 payload for an SDK swap.
func (b builder) decisionV2(t tick) ([]byte, error) {
	s := t.sdk
	return fitReasons(b.reasonsV2(s.reasons), func(rs []reasonV2) ([]byte, error) {
		p := decisionV2{
			SchemaVersion: report.PayloadV2,
			Strategy:      b.strategyV2(t),
			Provider:      providerV2{Name: report.ProviderRules},
			AssetIn:       b.s(strings.ToLower(t.assetIn.Hex())),
			AssetOut:      b.s(strings.ToLower(t.assetOut.Hex())),
			AmountIn:      b.s(t.amountIn.String()),
			MinAmountOut:  b.s(t.minAmountOut.String()),
			RouteHash:     b.s(t.routeHash.Hex()),
			RouteSource:   b.s(t.routeSource),
			Deadline:      t.deadline,
			ExpiresAt:     t.expiresAt,
			Checks:        b.checksV2(t),
			Simulation: simulationJSON{
				OK:               t.simulation.OK,
				AmountOut:        b.s(t.simulation.AmountOut),
				ErrorCode:        b.s(t.simulation.ErrorCode),
				RateLimitedUntil: t.simulation.RateLimitedUntil,
			},
			DryRun:       t.dryRun,
			SettingsHash: b.s(s.settingsHash),
			State:        b.s(s.state),
			Reasons:      rs,
			Watch:        b.reasonsV2(s.watch),
			Position:     b.positionV2(t),
			CheckedAt:    strconv.FormatInt(s.checkedAt, 10),
			NextCheckAt:  strconv.FormatInt(s.nextCheckAt, 10),
		}
		if t.quotedAmountOut != nil {
			p.QuotedAmountOut = b.s(t.quotedAmountOut.String())
		}
		return b.finish(report.KindDecision, p)
	})
}

// executionContextV2 builds an execution-context.v2 payload for an SDK swap's transaction.
func (b builder) executionContextV2(t tick, decisionSequence uint64) ([]byte, error) {
	p := executionContextV2{
		SchemaVersion:    report.PayloadV2,
		TxHash:           b.s(t.txHash),
		DecisionSequence: strconv.FormatUint(decisionSequence, 10),
		SettingsHash:     b.s(t.sdk.settingsHash),
	}
	if t.simulatedOut != nil {
		p.SimulatedAmountOut = b.s(t.simulatedOut.String())
	}
	if t.quotedAmountOut != nil {
		p.QuotedAmountOut = b.s(t.quotedAmountOut.String())
	}
	return b.finish(report.KindExecutionContext, p)
}
