package sdk

import (
	"errors"
	"fmt"
	"math"
	"math/big"
	"regexp"
	"time"
)

// Code is a typed reason code, such as "no-dip" or "cooldown": lowercase words joined by hyphens, at most 48 bytes.
// Every code a strategy can emit has a journal template, so the UI can say it in plain words.
type Code string

var codePattern = regexp.MustCompile(`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`)

// Valid reports whether c is well formed.
func (c Code) Valid() bool { return len(c) <= 48 && codePattern.MatchString(string(c)) }

// Codes the engine itself emits. Strategies may emit them too.
const (
	CodeNoPermit      Code = "no-permit"
	CodePermitExpired Code = "permit-expired"
	CodeBudgetSpent   Code = "budget-spent"
	CodeWindow        Code = "window"
	CodePriceStale    Code = "price-stale"
	CodeSourceStale   Code = "source-stale"
	CodeTooSmall      Code = "too-small"
	CodeOverCap       Code = "over-cap"
	CodeInvalidIntent Code = "invalid-intent"
	CodeStrategyError Code = "strategy-error"
	CodeConfigError   Code = "config-error"
	// CodeSpreadTooWide holds when a traded token's spread is above the engine's ceiling, and CodeOracleUnchecked when
	// the vault's oracle check is off for it. Default Farmhands trade only oracle-checked tokens at or below the
	// recommended spread.
	CodeSpreadTooWide   Code = "spread-too-wide"
	CodeOracleUnchecked Code = "oracle-unchecked"
	// CodeBasisUnverified is the runner's hold for a sell by a VerifyBasis strategy whose book of fills does not match
	// the on-chain Executed events exactly, or could not be checked.
	CodeBasisUnverified Code = "basis-unverified"
)

// RecommendedMaxSpreadBps is the recommended per-token spread, and the ceiling for default-roster Farmhands.
const RecommendedMaxSpreadBps = 100

// MaxSpreadBpsLimit is the vault contract's own per-token spread limit (FrogVault.MAX_TOKEN_SPREAD_BPS). The mainnet
// hardening lowered it from 2,500 to 500 bps; the older testnet vaults accept more, but nothing here needs it.
const MaxSpreadBpsLimit = 500

// FieldKind is the type of a reason field. Each kind has one value slot and one rendering, so a reason never needs
// free text.
type FieldKind string

const (
	// KindBps is a ratio in basis points, rendered as a percentage: 410 is "4.1%".
	KindBps FieldKind = "bps"
	// KindCount is a whole count.
	KindCount FieldKind = "count"
	// KindSeconds is a duration, rendered as hours or minutes.
	KindSeconds FieldKind = "seconds"
	// KindTime is a unix time, rendered in UTC.
	KindTime FieldKind = "time"
	// KindPriceE8 is a USD price with 8 decimals.
	KindPriceE8 FieldKind = "price-e8"
	// KindAmount is a token amount in raw units with its decimals and symbol.
	KindAmount FieldKind = "amount"
	// KindSymbol is a token or market symbol, such as "BTC" or "tUSDC".
	KindSymbol FieldKind = "symbol"
	// KindName is a code-defined identifier, such as a trigger kind or a source name.
	KindName FieldKind = "name"
	// KindProb is a probability in basis points of 1, from 0 to 10000, rendered as a decimal: 4100 is "0.41".
	KindProb FieldKind = "prob"
)

// Field is one typed value in a reason.
type Field struct {
	Key  string    `json:"key"`
	Kind FieldKind `json:"kind"`
	// Int holds bps, count, seconds, time, and price-e8 values.
	Int int64 `json:"int,omitempty"`
	// Raw and Decimals hold an amount; Text holds its symbol, or a symbol or name value.
	Raw      *big.Int `json:"raw,omitempty"`
	Decimals uint8    `json:"decimals,omitempty"`
	Text     string   `json:"text,omitempty"`
}

var (
	keyPattern    = regexp.MustCompile(`^[a-z][A-Za-z0-9]{0,31}$`)
	symbolPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.-]{0,15}$`)
	namePattern   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$`)
)

// Bps is a ratio field in basis points.
func Bps(key string, v int64) Field { return Field{Key: key, Kind: KindBps, Int: v} }

// Count is a whole-number field.
func Count(key string, v int64) Field { return Field{Key: key, Kind: KindCount, Int: v} }

// Seconds is a duration field.
func Seconds(key string, d time.Duration) Field {
	return Field{Key: key, Kind: KindSeconds, Int: int64(d / time.Second)}
}

// At is a time field.
func At(key string, t time.Time) Field { return Field{Key: key, Kind: KindTime, Int: t.Unix()} }

// PriceE8 is a USD price field with 8 decimals.
func PriceE8(key string, v int64) Field { return Field{Key: key, Kind: KindPriceE8, Int: v} }

// Amount is a token amount field.
func Amount(key string, raw *big.Int, decimals uint8, symbol string) Field {
	return Field{Key: key, Kind: KindAmount, Raw: cloneInt(raw), Decimals: decimals, Text: symbol}
}

// Prob is a probability field from p in [0, 1], held in basis points (see ProbBps).
func Prob(key string, p float64) Field { return Field{Key: key, Kind: KindProb, Int: ProbBps(p)} }

// ProbBps converts a probability to whole basis points of 1, rounding down so a value just under a bar never reads
// as the bar. Values outside [0, 1] are clamped and NaN is 0.
func ProbBps(p float64) int64 {
	if math.IsNaN(p) {
		return 0
	}
	// The epsilon absorbs binary representation error, such as 0.29 * 10000 = 2899.9999999999995.
	return int64(math.Floor(min(max(p, 0), 1)*10_000 + 1e-7))
}

// Symbol is a token or market symbol field.
func Symbol(key, s string) Field { return Field{Key: key, Kind: KindSymbol, Text: s} }

// Name is a code-defined identifier field.
func Name(key, s string) Field { return Field{Key: key, Kind: KindName, Text: s} }

// Validate checks the field's key and that its value matches its kind.
func (f Field) Validate() error {
	if !keyPattern.MatchString(f.Key) {
		return errors.New("invalid field key")
	}
	switch f.Kind {
	case KindBps, KindCount, KindSeconds, KindTime, KindPriceE8, KindProb:
		if f.Raw != nil || f.Text != "" || f.Decimals != 0 {
			return errors.New("an integer field carries another value")
		}
		if f.Kind != KindBps && f.Int < 0 {
			return errors.New("a count, duration, time, price, or probability is negative")
		}
		if f.Kind == KindProb && f.Int > 10_000 {
			return errors.New("a probability is above 1")
		}
	case KindAmount:
		if f.Raw == nil || f.Raw.Sign() < 0 || f.Raw.BitLen() > 256 || f.Decimals > 36 || f.Int != 0 {
			return errors.New("invalid amount field")
		}
		if !symbolPattern.MatchString(f.Text) {
			return errors.New("invalid amount symbol")
		}
	case KindSymbol:
		if !symbolPattern.MatchString(f.Text) || f.Raw != nil || f.Int != 0 {
			return errors.New("invalid symbol field")
		}
	case KindName:
		if !namePattern.MatchString(f.Text) || f.Raw != nil || f.Int != 0 {
			return errors.New("invalid name field")
		}
	default:
		return errors.New("unknown field kind")
	}
	return nil
}

// MaxReasonFields bounds the fields in one reason.
const MaxReasonFields = 12

// Reason is a typed code plus typed fields. It carries no free text.
type Reason struct {
	Code   Code    `json:"code"`
	Fields []Field `json:"fields,omitempty"`
}

// R builds a reason.
func R(code Code, fields ...Field) Reason { return Reason{Code: code, Fields: fields} }

// Validate checks the code, the field count, unique keys, and every field.
func (r Reason) Validate() error {
	if !r.Code.Valid() {
		return errors.New("invalid reason code")
	}
	if len(r.Fields) > MaxReasonFields {
		return fmt.Errorf("reason %s has more than %d fields", r.Code, MaxReasonFields)
	}
	seen := map[string]bool{}
	for _, f := range r.Fields {
		if err := f.Validate(); err != nil {
			return fmt.Errorf("reason %s: %w", r.Code, err)
		}
		if seen[f.Key] {
			return fmt.Errorf("reason %s repeats field %s", r.Code, f.Key)
		}
		seen[f.Key] = true
	}
	return nil
}

// Field returns the field with the given key.
func (r Reason) Field(key string) (Field, bool) {
	for _, f := range r.Fields {
		if f.Key == key {
			return f, true
		}
	}
	return Field{}, false
}

func (r Reason) clone() Reason {
	out := Reason{Code: r.Code, Fields: make([]Field, len(r.Fields))}
	for i, f := range r.Fields {
		f.Raw = cloneInt(f.Raw)
		out.Fields[i] = f
	}
	if len(r.Fields) == 0 {
		out.Fields = nil
	}
	return out
}

// MaxReasons bounds the reasons one decision may carry.
const MaxReasons = 8

func validateReasons(rs []Reason) error {
	if len(rs) == 0 {
		return errors.New("a decision needs at least one reason")
	}
	if len(rs) > MaxReasons {
		return fmt.Errorf("more than %d reasons", MaxReasons)
	}
	for _, r := range rs {
		if err := r.Validate(); err != nil {
			return err
		}
	}
	return nil
}
