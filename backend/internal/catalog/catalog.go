// Package catalog builds the one copy catalog, schemas/reports/catalog.json (PLAN 2.1 rule 3), from the Go journal
// templates: the SDK's built-in engine and watch templates, the News Gate's, each roster Farmhand's own, the runner's
// hold lines, and the bring-your-own and plan copy in copy.go. cmd/catalog writes the file and its embedded copy in
// the reporter and agent, and its -check mode fails when any copy differs from what Build makes.
//
// Render turns a v2 report reason into its sentence with the catalog, the way the web app does, so
// schemas/reports/render-vectors.json is filled from Go and the TypeScript renderer must match it byte for byte.
package catalog

import (
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate"
)

// Source is the catalog's source marker once generated.
const Source = "cmd/catalog"

// Groups of entries.
const (
	GroupReason = "reason"
	GroupWatch  = "watch"
	GroupPlan   = "plan"
	GroupChain  = "chain"
)

// Field is one field a template needs.
type Field struct {
	Key  string `json:"key"`
	Kind string `json:"kind"`
}

// Entry is one code's template and fields.
type Entry struct {
	Group    string  `json:"group"`
	Template string  `json:"template"`
	Fields   []Field `json:"fields"`
}

// Line is a template without fields: fallback and custom.
type Line struct {
	Template string `json:"template"`
}

// Doc is catalog.v1.
type Doc struct {
	SchemaVersion string                      `json:"schemaVersion"`
	Source        string                      `json:"source"`
	Names         map[string]string           `json:"names"`
	Fallback      Line                        `json:"fallback"`
	Custom        Line                        `json:"custom"`
	Shared        map[string]Entry            `json:"shared"`
	Strategies    map[string]map[string]Entry `json:"strategies"`
	Plan          map[string]Entry            `json:"plan"`
}

func entry(group, template string, kv ...string) Entry {
	e := Entry{Group: group, Template: template, Fields: []Field{}}
	for i := 0; i+1 < len(kv); i += 2 {
		e.Fields = append(e.Fields, Field{Key: kv[i], Kind: kv[i+1]})
	}
	return e
}

// Runner hold codes: holds the runner decides outside the strategy, on a policy or preflight check.
const (
	// CodeRunnerCheck names the failed check as a name field, check.
	CodeRunnerCheck = "runner-check"
	// CodeOperatorGasLow is the fleet-wide buy hold while the operator's gas is below its reserve.
	CodeOperatorGasLow = "operator-gas-low"
)

var (
	fallbackTemplate = "Held for a reason this version does not describe yet."
	customTemplate   = "Custom reason from your agent: {code}"
)

// runnerEntries are the shared lines of holds the runner decides on its own checks.
var runnerEntries = map[string]Entry{
	"deadline-exceeds-permit": entry(GroupReason, "Held. The swap deadline is later than the permit expiry."),
	CodeRunnerCheck:           entry(GroupReason, "Held. A check before trading did not pass: {check}.", "check", "name"),
	CodeOperatorGasLow:        entry(GroupReason, "Held a buy. The Farmhand's gas balance is below its reserve, so buys wait until it is topped up. Sells continue."),
}

// simulationEntries are the shared lines of the simulation error codes a decision may carry in simulation.errorCode
// (vault.SimulationCodes): reverts with a precise cause, chiefly the guarded Uniswap adapter's owner-set pool checks.
var simulationEntries = map[string]Entry{
	"pool-spot-twap-deviation":   entry(GroupReason, "Held. The pool price had moved too far from its recent average, so your vault's pool check refused the trade."),
	"pool-oracle-deviation":      entry(GroupReason, "Held. The pool price was too far from the Chainlink price, so your vault's pool check refused the trade."),
	"pool-history-short":         entry(GroupReason, "Held. The pool does not keep enough price history yet for your vault's pool check."),
	"pool-not-found":             entry(GroupReason, "Held. The trade route names a pool that does not exist."),
	"output-below-floor":         entry(GroupReason, "Held. The trade would have returned less than the minimum your settings allow."),
	"grant-invalidated":          entry(GroupReason, "Permission cancelled because token protection was loosened"),
	"oracle-check-required":      entry(GroupReason, "Held. This trading route requires the Chainlink price check, and your vault has it turned off for a token in this trade."),
	"input-not-received":         entry(GroupReason, "Held. The trading route received less of the token than was sent, which happens with tokens that charge a fee on transfer."),
	"token-decimals-unsupported": entry(GroupReason, "Held. A token in this trade uses more decimals than your vault's pool check supports."),
	"feed-decimals-unsupported":  entry(GroupReason, "Held. A Chainlink feed for this trade uses more decimals than your vault's pool check supports."),
	"pool-quote-overflow":        entry(GroupReason, "Held. A pool price on this route is too extreme for your vault's pool check to quote."),
}

// names render name fields: a name value with an entry renders as the entry.
var names = map[string]string{
	"trench-digger": "Trench Digger",
	"weathervane":   "Weathervane",
	"us-cpi":        "US inflation data",
	"fomc":          "the Fed rate decision",
	"drop-24h":      "24 hour drop",
	"below-high":    "drop from the high",
	"below-avg":     "drop below the average",
	"on":            "on",
	"off":           "off",
	"buy":           "buy",
	"sell":          "sell",
	// Runner checks, as the condition that held the trade.
	"snapshot-binding":      "vault data mismatch",
	"market-hours":          "outside market hours",
	"sequencer":             "network not ready",
	"cooldown":              "too soon after the last trade",
	"max-trades-per-day":    "daily trade limit reached",
	"min-confidence":        "confidence too low",
	"grant-operator":        "permit names another operator",
	"grant-tokens":          "permit tokens differ",
	"adapter-enabled":       "trading route turned off",
	"token-allowed":         "token not allowed",
	"token-oracle-checked":  "vault price check turned off",
	"token-spread":          "spread above the default",
	"token-feed":            "price feed differs",
	"size":                  "no room for a trade",
	"route-allowed":         "route not allowed",
	"oracle-floor":          "no fair price floor",
	"unbounded-price":       "price not bounded on chain",
	"quote-unavailable":     "no fresh quote from the swap route",
	"token-price-check-off": "vault price check turned off",
	"min-out":               "minimum output not set",
	"decision-valid":        "trade failed its final check",
	"gas-price":             "network fee unknown",
	"adapter-inventory":     "route lacks liquidity",
	"policy-refused":        "trade refused",
}

// Field kinds by key: the default for every scope, then overrides per strategy and per code where a key means
// something else.
var defaultKinds = map[string]sdk.FieldKind{
	"asset": sdk.KindSymbol, "stable": sdk.KindSymbol, "token": sdk.KindSymbol,
	"amount": sdk.KindAmount, "size": sdk.KindAmount, "base": sdk.KindAmount, "sold": sdk.KindAmount,
	"proceeds": sdk.KindAmount, "allowed": sdk.KindAmount, "remaining": sdk.KindAmount, "held": sdk.KindAmount,
	"source": sdk.KindName, "trigger": sdk.KindName, "side": sdk.KindName, "state": sdk.KindName, "event": sdk.KindName,
	"check": sdk.KindName,
	"below": sdk.KindBps, "drop": sdk.KindBps, "depth": sdk.KindBps, "need": sdk.KindBps, "gap": sdk.KindBps,
	"limit": sdk.KindBps, "upNowPct": sdk.KindBps, "targetPct": sdk.KindBps, "share": sdk.KindBps, "ratio": sdk.KindBps,
	"dist": sdk.KindBps, "rv": sdk.KindBps, "median": sdk.KindBps, "jump": sdk.KindBps, "loss": sdk.KindBps,
	"target": sdk.KindBps, "spread": sdk.KindBps,
	"days": sdk.KindCount, "count": sdk.KindCount, "times": sdk.KindCount, "fills": sdk.KindCount, "flips": sdk.KindCount,
	"have":  sdk.KindCount,
	"every": sdk.KindSeconds, "age": sdk.KindSeconds,
	"next": sdk.KindTime, "at": sdk.KindTime, "until": sdk.KindTime, "day": sdk.KindTime, "since": sdk.KindTime,
	"avg": sdk.KindPriceE8, "high": sdk.KindPriceE8, "basis": sdk.KindPriceE8, "close": sdk.KindPriceE8,
	"ma": sdk.KindPriceE8, "hourly": sdk.KindPriceE8, "daily": sdk.KindPriceE8, "price": sdk.KindPriceE8,
	"cost": sdk.KindPriceE8, "budget": sdk.KindPriceE8, "value": sdk.KindPriceE8,
	"prob": sdk.KindProb, "bar": sdk.KindProb,
}

var strategyKinds = map[string]map[string]sdk.FieldKind{
	"weathervane": {"value": sdk.KindAmount},
}

var codeKinds = map[string]map[string]sdk.FieldKind{
	"news-hack":                 {"amount": sdk.KindPriceE8},
	"sell-permission-too-small": {"need": sdk.KindAmount},
	"take-profit-partial":       {"target": sdk.KindAmount},
	"history-short":             {"need": sdk.KindCount},
	"vol-history-short":         {"need": sdk.KindCount},
	"cause-realized":            {"loss": sdk.KindPriceE8},
}

func kindOf(strategy, code, key string) (sdk.FieldKind, bool) {
	if k, ok := codeKinds[code][key]; ok {
		return k, true
	}
	if k, ok := strategyKinds[strategy][key]; ok {
		return k, true
	}
	k, ok := defaultKinds[key]
	return k, ok
}

// newEntry builds an entry for a template, with each placeholder's kind.
func newEntry(group, strategy, code, template string) (Entry, error) {
	if err := sdk.CheckTemplate(template); err != nil {
		return Entry{}, fmt.Errorf("%s/%s: %w", strategy, code, err)
	}
	e := Entry{Group: group, Template: template, Fields: []Field{}}
	for _, k := range sdk.Placeholders(template) {
		kind, ok := kindOf(strategy, code, k)
		if !ok {
			return Entry{}, fmt.Errorf("%s/%s: no field kind for {%s}", strategy, code, k)
		}
		e.Fields = append(e.Fields, Field{Key: k, Kind: string(kind)})
	}
	return e, nil
}

func group(c sdk.Code) string {
	if strings.HasPrefix(string(c), "watch-") {
		return GroupWatch
	}
	return GroupReason
}

// Build makes the catalog from the specs of the roster Farmhands.
func Build(specs ...sdk.Spec) (Doc, error) {
	d := Doc{SchemaVersion: "1", Source: Source, Names: map[string]string{}, Fallback: Line{fallbackTemplate},
		Custom: Line{customTemplate}, Shared: map[string]Entry{}, Strategies: map[string]map[string]Entry{}, Plan: map[string]Entry{}}
	for k, v := range names {
		d.Names[k] = v
	}
	addShared := func(code string, e Entry) error {
		if _, dup := d.Shared[code]; dup {
			return fmt.Errorf("shared code %s listed twice", code)
		}
		d.Shared[code] = e
		return nil
	}
	for _, c := range append(sdk.BuiltinCodes(), sdk.WatchCodes()...) {
		t, _ := sdk.BuiltinTemplate(c)
		e, err := newEntry(group(c), "", string(c), t)
		if err != nil {
			return Doc{}, err
		}
		if err := addShared(string(c), e); err != nil {
			return Doc{}, err
		}
	}
	for _, c := range newsgate.Codes() {
		e, err := newEntry(GroupReason, "", string(c), newsgate.Journal[c])
		if err != nil {
			return Doc{}, err
		}
		if err := addShared(string(c), e); err != nil {
			return Doc{}, err
		}
	}
	for _, m := range []map[string]Entry{runnerEntries, byoEntries, simulationEntries} {
		for c, e := range m {
			if err := addShared(c, e); err != nil {
				return Doc{}, err
			}
		}
	}
	for _, sp := range specs {
		m := map[string]Entry{}
		for _, c := range sp.Codes {
			t, ok := sdk.Template(sp, c)
			if !ok {
				return Doc{}, fmt.Errorf("%s/%s: no template", sp.Name, c)
			}
			if s, shared := d.Shared[string(c)]; shared {
				if s.Template != t {
					return Doc{}, fmt.Errorf("%s/%s: shadows a shared code with another template", sp.Name, c)
				}
				continue
			}
			e, err := newEntry(group(c), sp.Name, string(c), t)
			if err != nil {
				return Doc{}, err
			}
			m[string(c)] = e
		}
		d.Strategies[sp.Name] = m
	}
	for _, m := range []map[string]Entry{planEntries, checkEntries, checkLabels, onboardEntries} {
		for c, e := range m {
			if _, dup := d.Plan[c]; dup {
				return Doc{}, fmt.Errorf("plan code %s listed twice", c)
			}
			d.Plan[c] = e
		}
	}
	if err := d.Check(); err != nil {
		return Doc{}, err
	}
	return d, nil
}

// bannedCopy are the copy-rule words a template must never use (PLAN 1.2 rule 6 and Q1).
var bannedCopy = regexp.MustCompile(`(?i)\bsafe(ly)?\b|\brecommended\b|\bguaranteed\b|\bAPY\b|\bAI\b`)

var (
	codeRE     = regexp.MustCompile(`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`)
	keyRE      = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9]{0,23}$`)
	nameKeyRE  = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)
	nameTextRE = regexp.MustCompile(`^[A-Za-z0-9 ]{1,48}$`)
)

// CheckCopy checks one template against sdk.CheckTemplate and the copy rules: no parentheses, em or en dashes, or
// banned words.
func CheckCopy(t string) error {
	if err := sdk.CheckTemplate(t); err != nil {
		return err
	}
	if m := bannedCopy.FindString(t); m != "" {
		return fmt.Errorf("template uses %q", m)
	}
	return nil
}

// Check checks every template, code, key, and name against the catalog schema's rules and the copy rules, and that
// each entry's fields are exactly its placeholders.
func (d Doc) Check() error {
	var errs []error
	check := func(where, t string, fs []Field) {
		if err := CheckCopy(t); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", where, err))
		}
		ph := sdk.Placeholders(t)
		if len(ph) != len(fs) || len(fs) > 8 {
			errs = append(errs, fmt.Errorf("%s: fields do not match the placeholders", where))
			return
		}
		for i, f := range fs {
			if f.Key != ph[i] || !keyRE.MatchString(f.Key) {
				errs = append(errs, fmt.Errorf("%s: field %s is not placeholder %d", where, f.Key, i))
			}
		}
	}
	checkMap := func(scope string, m map[string]Entry) {
		for c, e := range m {
			if len(c) > 48 || !codeRE.MatchString(c) {
				errs = append(errs, fmt.Errorf("%s/%s: invalid code", scope, c))
			}
			check(scope+"/"+c, e.Template, e.Fields)
		}
	}
	checkMap("shared", d.Shared)
	checkMap("plan", d.Plan)
	for s, m := range d.Strategies {
		checkMap("strategies/"+s, m)
	}
	check("fallback", d.Fallback.Template, nil)
	if t := d.Custom.Template; CheckCopy(t) != nil || !strings.Contains(t, "{code}") {
		errs = append(errs, errors.New("custom: template needs {code}"))
	}
	for k, v := range d.Names {
		if !nameKeyRE.MatchString(k) || !nameTextRE.MatchString(v) || bannedCopy.MatchString(v) {
			errs = append(errs, fmt.Errorf("names/%s: invalid", k))
		}
	}
	return errors.Join(errs...)
}

// Lookup finds the entry for a report reason of strategy: strategies[strategy][code], then shared[code].
func (d Doc) Lookup(strategy, code string) (Entry, bool) {
	if e, ok := d.Strategies[strategy][code]; ok {
		return e, true
	}
	e, ok := d.Shared[code]
	return e, ok
}

// V2Field is one field of a v2 report reason.
type V2Field struct {
	Key      string `json:"key"`
	Kind     string `json:"kind"`
	Value    string `json:"value"`
	Decimals *int   `json:"decimals,omitempty"`
	Symbol   string `json:"symbol,omitempty"`
}

// V2Reason is a v2 report reason.
type V2Reason struct {
	Code   string    `json:"code"`
	Fields []V2Field `json:"fields"`
}

// Render says a reason of strategy in plain words. An x- code renders custom with the code in backticks. A code
// with no entry, a missing field, or a field of another kind or with a value that does not parse renders fallback,
// never a partial sentence. With plan set, the code is looked up among the plan lines instead.
func (d Doc) Render(strategy string, r V2Reason, plan bool) string {
	if strings.HasPrefix(r.Code, "x-") {
		return strings.ReplaceAll(d.Custom.Template, "{code}", "`"+r.Code+"`")
	}
	var e Entry
	var ok bool
	if plan {
		e, ok = d.Plan[r.Code]
	} else {
		e, ok = d.Lookup(strategy, r.Code)
	}
	if !ok {
		return d.Fallback.Template
	}
	byKey := map[string]V2Field{}
	for _, f := range r.Fields {
		if _, dup := byKey[f.Key]; !dup {
			byKey[f.Key] = f
		}
	}
	out := e.Template
	for _, want := range e.Fields {
		f, ok := byKey[want.Key]
		if !ok || f.Kind != want.Kind {
			return d.Fallback.Template
		}
		s, ok := d.format(f)
		if !ok {
			return d.Fallback.Template
		}
		out = strings.ReplaceAll(out, "{"+want.Key+"}", s)
	}
	return out
}

// format renders one v2 field with sdk.FormatField, and a name through names.
func (d Doc) format(f V2Field) (string, bool) {
	switch sdk.FieldKind(f.Kind) {
	case sdk.KindSymbol:
		return f.Value, f.Value != ""
	case sdk.KindName:
		n, ok := d.Names[f.Value]
		return n, ok
	case sdk.KindAmount:
		raw, ok := new(big.Int).SetString(f.Value, 10)
		if !ok || f.Decimals == nil || *f.Decimals < 0 || *f.Decimals > 36 || f.Symbol == "" {
			return "", false
		}
		return sdk.FormatField(sdk.Amount(f.Key, raw, uint8(*f.Decimals), f.Symbol)), true
	case sdk.KindBps, sdk.KindCount, sdk.KindSeconds, sdk.KindTime, sdk.KindPriceE8, sdk.KindProb:
		v, err := strconv.ParseInt(f.Value, 10, 64)
		if err != nil {
			return "", false
		}
		return sdk.FormatField(sdk.Field{Key: f.Key, Kind: sdk.FieldKind(f.Kind), Int: v}), true
	}
	return "", false
}

// Codes lists the reason codes a strategy's report may carry: its own and the shared ones, sorted.
func (d Doc) Codes(strategy string) []string {
	var out []string
	for c := range d.Strategies[strategy] {
		out = append(out, c)
	}
	for c := range d.Shared {
		out = append(out, c)
	}
	sort.Strings(out)
	return out
}
