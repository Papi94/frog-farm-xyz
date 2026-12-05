package report

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/Papi94/frog-farm-xyz/backend/internal/modelid"
)

// ValidatePayload checks payload bytes against the versioned schema for kind in schemas/reports/payloads, chosen by
// the payload's schemaVersion ("1" or "2"): the byte rules of CheckPayload, then an explicit member allowlist,
// required members, JSON types, patterns, and length and range limits, then for version 2 the rules a JSON Schema
// cannot express (CheckPayloadRules). The signer calls it before signing; the indexer runs the same JSON Schemas and
// CheckPayloadRules before storing. The internal/schemas tests keep it in agreement with the JSON Schemas on every
// fixture. Errors carry malformed (unknown kind), payload-invalid, or payload-too-large and never quote the payload.
func ValidatePayload(kind string, b []byte) error {
	if err := CheckPayload(b); err != nil {
		return err
	}
	if !ValidKind(kind) {
		return malformed("unknown kind")
	}
	version, err := PayloadVersion(b)
	if err != nil {
		return err
	}
	spec := payloadSpecs[kind][version]
	if err := spec.check(b); err != nil {
		return &Error{Code: CodePayloadInvalid, Detail: kind + " payload v" + version + ": " + err.Error()}
	}
	return CheckPayloadRules(kind, b)
}

// Payload schema versions, the value of a payload's schemaVersion member.
const (
	PayloadV1 = "1"
	PayloadV2 = "2"
)

// PayloadVersion returns the schemaVersion of a payload that passed CheckPayload: PayloadV1 or PayloadV2. Any other
// value, a missing member, or a non-string is payload-invalid, so a payload is never checked against a schema it
// does not name.
func PayloadVersion(b []byte) (string, error) {
	// A map, not a tagged struct: encoding/json would also match a differently cased "SchemaVersion" member.
	var m map[string]json.RawMessage
	if !startsWith(b, '{') || json.Unmarshal(b, &m) != nil {
		return "", &Error{Code: CodePayloadInvalid, Detail: "payload must be a JSON object"}
	}
	v, err := str(m["schemaVersion"])
	if err != nil || (v != PayloadV1 && v != PayloadV2) {
		return "", &Error{Code: CodePayloadInvalid, Detail: "payload schemaVersion must be \"1\" or \"2\""}
	}
	return v, nil
}

// payloadSpecs maps kind and schemaVersion to the payload's checker.
var payloadSpecs = map[string]map[string]object{
	KindDecision:         {PayloadV1: decisionPayload, PayloadV2: decisionPayloadV2},
	KindHold:             {PayloadV1: holdPayload, PayloadV2: holdPayloadV2},
	KindExecutionContext: {PayloadV1: executionContextPayload, PayloadV2: executionContextPayloadV2},
}

// Limits from the payload schemas.
const (
	maxChecks     = 48
	maxCodeLen    = 48
	maxNameLen    = 64
	maxVersionLen = 32
	maxSafeText   = 160
	maxUnixTime   = 1<<40 - 1
)

var (
	addressRe       = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	bytes32Re       = regexp.MustCompile(`^0x[0-9a-f]{64}$`)
	uintRe          = regexp.MustCompile(`^(0|[1-9][0-9]{0,77})$`)
	positiveUintRe  = regexp.MustCompile(`^[1-9][0-9]{0,77}$`)
	codeRe          = regexp.MustCompile(`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`)
	strategyNameRe  = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)
	strategyVerRe   = regexp.MustCompile(`^[0-9]+(\.[0-9]+){0,2}$`)
	safeTextRe      = regexp.MustCompile(`^[ ,;()]*([A-Za-z0-9_'#%+=<>-]{1,24}[ ,;()]+)*[A-Za-z0-9_'#%+=<>-]{0,24}$`)
	decisionSeqRe   = regexp.MustCompile(`^[1-9][0-9]{0,19}$`)
	maxUnixTimeRat  = new(big.Rat).SetInt64(maxUnixTime)
	oneRat, zeroRat = big.NewRat(1, 1), new(big.Rat)
)

// IsCode reports whether s fits the payload schemas' code pattern (a lowercase kebab-case identifier of at most 48
// characters), as used for reason codes, check names, and simulation error codes.
func IsCode(s string) bool { return len(s) <= maxCodeLen && codeRe.MatchString(s) }

// IsModel reports whether s fits the payload schemas' provider model identifier: at most 64 lowercase letters,
// digits, '.', '-', '_', and '/', with each '/' segment starting with a letter or digit and containing a letter, and
// each '.' followed by a digit. Examples: "jev-1.15.0-rc1", "typesafe/jev-1.14". It is modelid.Valid, the one rule
// the decision and parameter validators also use.
func IsModel(s string) bool { return modelid.Valid(s) }

// IsSafeText reports whether s fits the payload schemas' restricted free text (summary, note).
func IsSafeText(s string) bool {
	n := utf8.RuneCountInString(s)
	return n >= 1 && n <= maxSafeText && safeTextRe.MatchString(s)
}

// checker validates one JSON value.
type checker func(raw json.RawMessage) error

type member struct {
	required bool
	check    checker
}

// object is a closed JSON object: only the listed members are allowed.
type object map[string]member

func (o object) check(raw json.RawMessage) error {
	if !startsWith(raw, '{') {
		return fmt.Errorf("expected an object")
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return fmt.Errorf("expected an object")
	}
	for k := range m {
		if _, ok := o[k]; !ok {
			return fmt.Errorf("a member is not in the schema")
		}
	}
	for k, spec := range o {
		v, ok := m[k]
		if !ok {
			if spec.required {
				return fmt.Errorf("member %q is required", k)
			}
			continue
		}
		if err := spec.check(v); err != nil {
			return fmt.Errorf("%s: %w", k, err)
		}
	}
	return nil
}

func req(c checker) member { return member{required: true, check: c} }
func opt(c checker) member { return member{check: c} }

func startsWith(raw json.RawMessage, c byte) bool {
	t := bytes.TrimLeft(raw, " \t\r\n")
	return len(t) > 0 && t[0] == c
}

func str(raw json.RawMessage) (string, error) {
	var s string
	if !startsWith(raw, '"') || json.Unmarshal(raw, &s) != nil {
		return "", fmt.Errorf("expected a string")
	}
	return s, nil
}

func pattern(re *regexp.Regexp, maxLen int) checker {
	return func(raw json.RawMessage) error {
		s, err := str(raw)
		if err != nil {
			return err
		}
		if (maxLen > 0 && utf8.RuneCountInString(s) > maxLen) || !re.MatchString(s) {
			return fmt.Errorf("value does not match the schema pattern")
		}
		return nil
	}
}

func predicate(ok func(string) bool) checker {
	return func(raw json.RawMessage) error {
		s, err := str(raw)
		if err != nil {
			return err
		}
		if !ok(s) {
			return fmt.Errorf("value does not match the schema pattern")
		}
		return nil
	}
}

func constString(want string) checker {
	return func(raw json.RawMessage) error {
		s, err := str(raw)
		if err != nil || s != want {
			return fmt.Errorf("must be %q", want)
		}
		return nil
	}
}

func enum(values ...string) checker {
	return func(raw json.RawMessage) error {
		s, err := str(raw)
		if err != nil {
			return err
		}
		for _, v := range values {
			if s == v {
				return nil
			}
		}
		return fmt.Errorf("value is not allowed")
	}
}

func boolean(raw json.RawMessage) error {
	t := string(bytes.TrimSpace(raw))
	if t != "true" && t != "false" {
		return fmt.Errorf("expected a boolean")
	}
	return nil
}

// Bounds on a JSON number before exact parsing (Codex I1): big.Rat.SetString builds 10^exponent, so "1e9999999" in
// a small payload would cost far more than its bytes. No payload field needs more than these.
const (
	maxNumberChars    = 128
	maxNumberExponent = 400
)

// number parses a JSON number exactly. JSON Schema treats 1.0 and 1e0 as the integer 1, so this does too.
func number(raw json.RawMessage) (*big.Rat, error) {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || !(t[0] == '-' || (t[0] >= '0' && t[0] <= '9')) {
		return nil, fmt.Errorf("expected a number")
	}
	if len(t) > maxNumberChars {
		return nil, fmt.Errorf("number is too long")
	}
	if i := bytes.IndexAny(t, "eE"); i >= 0 {
		exp, err := strconv.Atoi(strings.TrimPrefix(string(t[i+1:]), "+"))
		if err != nil || exp > maxNumberExponent || exp < -maxNumberExponent {
			return nil, fmt.Errorf("number exponent is out of range")
		}
	}
	var n json.Number
	if err := json.Unmarshal(t, &n); err != nil {
		return nil, fmt.Errorf("expected a number")
	}
	r, ok := new(big.Rat).SetString(n.String())
	if !ok {
		return nil, fmt.Errorf("expected a number")
	}
	return r, nil
}

func unitInterval(raw json.RawMessage) error {
	r, err := number(raw)
	if err != nil {
		return err
	}
	if r.Cmp(zeroRat) < 0 || r.Cmp(oneRat) > 0 {
		return fmt.Errorf("must be within [0, 1]")
	}
	return nil
}

func unixTime(raw json.RawMessage) error {
	r, err := number(raw)
	if err != nil {
		return err
	}
	if !r.IsInt() || r.Cmp(oneRat) < 0 || r.Cmp(maxUnixTimeRat) > 0 {
		return fmt.Errorf("must be an integer unix time within [1, %d]", int64(maxUnixTime))
	}
	return nil
}

func array(maxItems int, item checker) checker { return arrayN(0, maxItems, item) }

func arrayN(minItems, maxItems int, item checker) checker {
	return func(raw json.RawMessage) error {
		var items []json.RawMessage
		if !startsWith(raw, '[') || json.Unmarshal(raw, &items) != nil {
			return fmt.Errorf("expected an array")
		}
		if len(items) < minItems || len(items) > maxItems {
			return fmt.Errorf("%d to %d items", minItems, maxItems)
		}
		for i, it := range items {
			if err := item(it); err != nil {
				return fmt.Errorf("item %d: %w", i, err)
			}
		}
		return nil
	}
}

var (
	codeField     = predicate(IsCode)
	modelField    = predicate(IsModel)
	safeTextField = predicate(IsSafeText)
	addressField  = pattern(addressRe, 0)
	bytes32Field  = pattern(bytes32Re, 0)
	uintField     = pattern(uintRe, 0)
	positiveField = pattern(positiveUintRe, 0)

	strategyField = object{
		"name":    req(pattern(strategyNameRe, maxNameLen)),
		"version": req(pattern(strategyVerRe, maxVersionLen)),
	}.check

	checksField = array(maxChecks, object{
		"name": req(codeField),
		"ok":   req(boolean),
	}.check)

	providerNames = []string{"jev", "mock"}
)

func providerField(choices ...string) checker {
	return object{
		"name":  req(enum(providerNames...)),
		"model": req(modelField),
		"answer": req(object{
			"choice":     req(enum(choices...)),
			"confidence": req(unitInterval),
		}.check),
	}.check
}

var decisionPayload = object{
	"schemaVersion":   req(constString("1")),
	"strategy":        req(strategyField),
	"provider":        req(providerField("buy", "sell")),
	"assetIn":         req(addressField),
	"assetOut":        req(addressField),
	"amountIn":        req(positiveField),
	"minAmountOut":    req(positiveField),
	"routeHash":       req(bytes32Field),
	"routeSource":     opt(enum("uniswap-api", "static")),
	"quotedAmountOut": opt(positiveField),
	"deadline":        req(unixTime),
	"expiresAt":       req(unixTime),
	"checks":          req(checksField),
	"simulation": req(object{
		"ok":               req(boolean),
		"amountOut":        opt(uintField),
		"errorCode":        opt(codeField),
		"rateLimitedUntil": opt(unixTime),
	}.check),
	"dryRun": req(boolean),
}

var holdPayload = object{
	"schemaVersion":    req(constString("1")),
	"strategy":         req(strategyField),
	"reasonCode":       req(codeField),
	"summary":          opt(safeTextField),
	"provider":         opt(providerField("hold", "buy", "sell")),
	"checks":           req(checksField),
	"rateLimitedUntil": opt(unixTime),
}

var executionContextPayload = object{
	"schemaVersion":      req(constString("1")),
	"txHash":             req(bytes32Field),
	"decisionSequence":   req(pattern(decisionSeqRe, 0)),
	"simulatedAmountOut": opt(uintField),
	"quotedAmountOut":    opt(positiveField),
	"note":               opt(safeTextField),
}

// Payload v2 (schemas/reports/payloads/*.v2.schema.json). No free text: every explanation is a typed reason.

// Provider names of payload v2. ProviderExternal is a bring-your-own agent, the only provider that may use x- custom
// codes and the only one that may omit settingsHash.
const (
	ProviderRules      = "rules"
	ProviderOpenRouter = "openrouter"
	ProviderJev        = "jev"
	ProviderMock       = "mock"
	ProviderExternal   = "external"
)

// ProvidersV2 lists the provider names payload v2 allows, in schema order.
func ProvidersV2() []string {
	return []string{ProviderRules, ProviderOpenRouter, ProviderJev, ProviderMock, ProviderExternal}
}

// Field kinds of a v2 reason field, mirroring sdk.FieldKind.
const (
	FieldBps     = "bps"
	FieldCount   = "count"
	FieldSeconds = "seconds"
	FieldTime    = "time"
	FieldPriceE8 = "price-e8"
	FieldAmount  = "amount"
	FieldSymbol  = "symbol"
	FieldName    = "name"
	FieldProb    = "prob"
)

// Limits from the v2 payload schemas.
const (
	MaxReasons      = 8
	MaxWatch        = 3
	MaxReasonFields = 8
	maxDecimals     = 36
	customPrefix    = "x-"
)

var (
	codeV2Re      = regexp.MustCompile(`^(x-)?[a-z][a-z0-9]*(-[a-z0-9]+)*$`)
	rulebookRe    = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]*$`)
	unixTimeStrRe = regexp.MustCompile(`^[1-9][0-9]{0,12}$`)
	countStrRe    = regexp.MustCompile(`^[1-9][0-9]{0,9}$`)
	fillsRe       = regexp.MustCompile(`^(0|[1-9][0-9]{0,18})$`)
	fieldKeyRe    = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9]{0,23}$`)
	symbolRe      = regexp.MustCompile(`^[A-Za-z0-9.]{1,16}$`)

	// fieldValueRe is the value pattern of each field kind.
	fieldValueRe = map[string]*regexp.Regexp{
		FieldBps:     regexp.MustCompile(`^(0|-?[1-9][0-9]{0,18})$`),
		FieldPriceE8: regexp.MustCompile(`^(0|-?[1-9][0-9]{0,18})$`),
		FieldCount:   regexp.MustCompile(`^(0|[1-9][0-9]{0,18})$`),
		FieldSeconds: regexp.MustCompile(`^(0|[1-9][0-9]{0,18})$`),
		FieldTime:    regexp.MustCompile(`^(0|[1-9][0-9]{0,18})$`),
		FieldProb:    regexp.MustCompile(`^(0|[1-9][0-9]{0,3}|10000)$`),
		FieldSymbol:  symbolRe,
		FieldName:    regexp.MustCompile(`^[a-z0-9-]{1,32}$`),
		FieldAmount:  regexp.MustCompile(`^(0|[1-9][0-9]{0,77})$`),
	}
)

// IsCodeV2 reports whether s fits the v2 reason-code pattern: a code IsCode accepts, optionally with the x- custom
// prefix, at most 48 bytes. Whether an x- code is allowed depends on the provider (IsCustomCode).
func IsCodeV2(s string) bool { return len(s) <= maxCodeLen && codeV2Re.MatchString(s) }

// IsCustomCode reports whether code carries the x- custom prefix, which only ProviderExternal may use and which the
// catalog never lists.
func IsCustomCode(code string) bool { return strings.HasPrefix(code, customPrefix) }

// isStandardCode is the v2 schemas' standardCode: a code without the x- prefix.
func isStandardCode(s string) bool { return IsCode(s) && !IsCustomCode(s) }

func decimalsField(raw json.RawMessage) error {
	r, err := number(raw)
	if err != nil {
		return err
	}
	if !r.IsInt() || r.Sign() < 0 || r.Cmp(big.NewRat(maxDecimals, 1)) > 0 {
		return fmt.Errorf("must be an integer within [0, %d]", maxDecimals)
	}
	return nil
}

var fieldMembers = object{
	"key":      req(pattern(fieldKeyRe, 0)),
	"kind":     req(enum(FieldBps, FieldCount, FieldSeconds, FieldTime, FieldPriceE8, FieldAmount, FieldSymbol, FieldName, FieldProb)),
	"value":    req(predicate(func(string) bool { return true })),
	"decimals": opt(decimalsField),
	"symbol":   opt(pattern(symbolRe, 0)),
}

// fieldV2 checks one typed value: the member allowlist, then the value pattern of its kind. amount needs decimals
// and symbol, and no other kind may carry them.
func fieldV2(raw json.RawMessage) error {
	if err := fieldMembers.check(raw); err != nil {
		return err
	}
	var f struct {
		Kind     string           `json:"kind"`
		Value    string           `json:"value"`
		Decimals *json.RawMessage `json:"decimals"`
		Symbol   *string          `json:"symbol"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		return fmt.Errorf("expected an object")
	}
	if !fieldValueRe[f.Kind].MatchString(f.Value) {
		return fmt.Errorf("value does not match its kind")
	}
	extra := f.Decimals != nil || f.Symbol != nil
	if f.Kind == FieldAmount && (f.Decimals == nil || f.Symbol == nil) {
		return fmt.Errorf("an amount needs decimals and symbol")
	}
	if f.Kind != FieldAmount && extra {
		return fmt.Errorf("only an amount carries decimals and symbol")
	}
	return nil
}

var (
	codeV2Field     = predicate(IsCodeV2)
	standardField   = predicate(isStandardCode)
	unixTimeStr     = pattern(unixTimeStrRe, 0)
	reasonV2Check   = object{"code": req(codeV2Field), "fields": req(array(MaxReasonFields, fieldV2))}.check
	reasonsV2Field  = arrayN(1, MaxReasons, reasonV2Check)
	watchV2Field    = array(MaxWatch, reasonV2Check)
	checksV2Field   = array(maxChecks, object{"name": req(standardField), "ok": req(boolean)}.check)
	providerV2Field = object{
		"name":  req(enum(ProvidersV2()...)),
		"model": opt(modelField),
	}.check
	strategyV2Field = object{
		"name":     req(pattern(strategyNameRe, maxNameLen)),
		"version":  req(pattern(strategyVerRe, maxVersionLen)),
		"rulebook": opt(pattern(rulebookRe, maxNameLen)),
	}.check
	positionV2Field = object{
		"asset":       req(addressField),
		"fills":       req(pattern(fillsRe, 0)),
		"fingerprint": req(bytes32Field),
	}.check
)

var holdPayloadV2 = object{
	"schemaVersion": req(constString(PayloadV2)),
	"strategy":      req(strategyV2Field),
	"provider":      req(providerV2Field),
	"settingsHash":  opt(bytes32Field),
	"dryRun":        req(boolean),
	"state":         req(enum("starting", "waiting", "holding", "paused", "parked", "finished")),
	"reasonCode":    req(codeV2Field),
	"reasons":       req(reasonsV2Field),
	"watch":         req(watchV2Field),
	"position":      opt(positionV2Field),
	"checkedAt":     req(unixTimeStr),
	"nextCheckAt":   req(unixTimeStr),
	"coalesce": req(object{
		"count":   req(pattern(countStrRe, 0)),
		"sinceAt": req(unixTimeStr),
	}.check),
	"checks": req(checksV2Field),
}

var decisionPayloadV2 = object{
	"schemaVersion":   req(constString(PayloadV2)),
	"strategy":        req(strategyV2Field),
	"provider":        req(providerV2Field),
	"assetIn":         req(addressField),
	"assetOut":        req(addressField),
	"amountIn":        req(positiveField),
	"minAmountOut":    req(positiveField),
	"routeHash":       req(bytes32Field),
	"routeSource":     opt(enum("uniswap-api", "static")),
	"quotedAmountOut": opt(positiveField),
	"deadline":        req(unixTime),
	"expiresAt":       req(unixTime),
	"checks":          req(checksV2Field),
	"simulation": req(object{
		"ok":               req(boolean),
		"amountOut":        opt(uintField),
		"errorCode":        opt(standardField),
		"rateLimitedUntil": opt(unixTime),
	}.check),
	"dryRun":       req(boolean),
	"settingsHash": opt(bytes32Field),
	"state":        req(enum("buying", "selling")),
	"reasons":      req(reasonsV2Field),
	"watch":        req(watchV2Field),
	"position":     opt(positionV2Field),
	"checkedAt":    req(unixTimeStr),
	"nextCheckAt":  req(unixTimeStr),
}

var executionContextPayloadV2 = object{
	"schemaVersion":      req(constString(PayloadV2)),
	"txHash":             req(bytes32Field),
	"decisionSequence":   req(pattern(decisionSeqRe, 0)),
	"simulatedAmountOut": opt(uintField),
	"quotedAmountOut":    opt(positiveField),
	"settingsHash":       opt(bytes32Field),
}

// payloadV2 is the part of a schema-valid hold.v2 or decision.v2 payload that CheckPayloadRules reads.
type payloadV2 struct {
	Strategy struct {
		Name string `json:"name"`
	} `json:"strategy"`
	Provider struct {
		Name string `json:"name"`
	} `json:"provider"`
	SettingsHash *string    `json:"settingsHash"`
	ReasonCode   *string    `json:"reasonCode"`
	Reasons      []reasonV2 `json:"reasons"`
	Watch        []reasonV2 `json:"watch"`
}

type reasonV2 struct {
	Code   string `json:"code"`
	Fields []struct {
		Key string `json:"key"`
	} `json:"fields"`
}

// CheckPayloadRules applies the payload rules that the JSON Schemas do not or cannot express, to a payload that
// already fits its kind's schema. v1 payloads and execution-context.v2 have none. For hold.v2 and decision.v2:
//   - unless provider.name is external, settingsHash is present and no code carries the x- prefix (the schemas
//     express this with if/then; it is checked here once for both kinds);
//   - field keys are unique within each reason and watch entry;
//   - in hold.v2, reasons[0].code equals reasonCode;
//   - every code without the x- prefix is in the embedded copy of schemas/reports/catalog.json, looked up as the
//     renderer does: strategies[strategy.name][code], then shared[code].
//
// Errors carry payload-invalid and never quote the payload.
func CheckPayloadRules(kind string, b []byte) error {
	version, err := PayloadVersion(b)
	if err != nil {
		return err
	}
	if version != PayloadV2 || kind == KindExecutionContext {
		return nil
	}
	var p payloadV2
	if err := json.Unmarshal(b, &p); err != nil {
		return &Error{Code: CodePayloadInvalid, Detail: kind + " payload v2: expected an object"}
	}
	if err := p.check(kind); err != nil {
		return &Error{Code: CodePayloadInvalid, Detail: kind + " payload v2: " + err.Error()}
	}
	return nil
}

func (p payloadV2) check(kind string) error {
	external := p.Provider.Name == ProviderExternal
	if !external && p.SettingsHash == nil {
		return fmt.Errorf("settingsHash is required unless the provider is external")
	}
	if kind == KindHold {
		if p.ReasonCode == nil || len(p.Reasons) == 0 || p.Reasons[0].Code != *p.ReasonCode {
			return fmt.Errorf("reasonCode must equal reasons[0].code")
		}
	}
	for i, r := range p.Reasons {
		if err := r.check(p.Strategy.Name, external); err != nil {
			return fmt.Errorf("reasons item %d: %w", i, err)
		}
	}
	for i, r := range p.Watch {
		if err := r.check(p.Strategy.Name, external); err != nil {
			return fmt.Errorf("watch item %d: %w", i, err)
		}
	}
	return nil
}

func (r reasonV2) check(strategy string, external bool) error {
	if IsCustomCode(r.Code) {
		if !external {
			return fmt.Errorf("x- custom codes are allowed only for the external provider")
		}
	} else if !CatalogHas(strategy, r.Code) {
		return fmt.Errorf("the code is not in the catalog")
	}
	seen := make(map[string]bool, len(r.Fields))
	for _, f := range r.Fields {
		if seen[f.Key] {
			return fmt.Errorf("field keys must be unique")
		}
		seen[f.Key] = true
	}
	return nil
}
