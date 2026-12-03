package report

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/big"
	"regexp"
	"unicode/utf8"
)

// ValidatePayload checks payload bytes against the versioned schema for kind in schemas/reports/payloads: the byte
// rules of CheckPayload, then an explicit member allowlist, required members, JSON types, patterns, and length and
// range limits. The signer calls it before signing and the indexer before storing; the internal/schemas tests keep
// it in agreement with the JSON Schemas on every fixture. Errors carry payload-invalid or payload-too-large and never
// quote the payload.
func ValidatePayload(kind string, b []byte) error {
	if err := CheckPayload(b); err != nil {
		return err
	}
	var spec object
	switch kind {
	case KindDecision:
		spec = decisionPayload
	case KindHold:
		spec = holdPayload
	case KindExecutionContext:
		spec = executionContextPayload
	default:
		return malformed("unknown kind")
	}
	if err := spec.check(b); err != nil {
		return &Error{Code: CodePayloadInvalid, Detail: kind + " payload: " + err.Error()}
	}
	return nil
}

// Limits from the payload schemas.
const (
	maxChecks     = 48
	maxCodeLen    = 48
	maxModelLen   = 64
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
	modelRe         = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*(\.[0-9][a-z0-9_-]*)*(/[a-z0-9][a-z0-9_-]*(\.[0-9][a-z0-9_-]*)*)*$`)
	modelNoLetterRe = regexp.MustCompile(`(^|/)[0-9._-]*(/|$)`) // the schema's "not": a segment without a letter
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
// each '.' followed by a digit. Examples: "jev-1.15.0-rc1", "typesafe/jev-1.14".
func IsModel(s string) bool {
	return s != "" && len(s) <= maxModelLen && modelRe.MatchString(s) && !modelNoLetterRe.MatchString(s)
}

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

// number parses a JSON number exactly. JSON Schema treats 1.0 and 1e0 as the integer 1, so this does too.
func number(raw json.RawMessage) (*big.Rat, error) {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || !(t[0] == '-' || (t[0] >= '0' && t[0] <= '9')) {
		return nil, fmt.Errorf("expected a number")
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

func array(maxItems int, item checker) checker {
	return func(raw json.RawMessage) error {
		var items []json.RawMessage
		if !startsWith(raw, '[') || json.Unmarshal(raw, &items) != nil {
			return fmt.Errorf("expected an array")
		}
		if len(items) > maxItems {
			return fmt.Errorf("at most %d items", maxItems)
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
