// Package decision defines the validated decision the orchestrator acts on (schemas/decisions/decision.v1).
//
// Decode is strict: it rejects unknown fields, trailing data, wrong types, unknown kinds, swap fields on a hold,
// out-of-range values, and expired decisions. Only a decoded and validated Decision reaches simulation and signing.
package decision

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/modelid"
	"github.com/Papi94/frog-farm-xyz/backend/internal/units"
)

// SchemaVersion is the decision schema version this package implements.
const SchemaVersion = "1"

const (
	// MaxEncodedBytes bounds a decision document.
	MaxEncodedBytes = 16 << 10
	// MaxRouteBytes bounds the adapter route.
	MaxRouteBytes = 2048
	// MaxTTL bounds how far in the future a decision may expire.
	MaxTTL = 15 * time.Minute
	// MaxDeadline bounds how far in the future a swap deadline may be.
	MaxDeadline = time.Hour
	maxUnix     = 1<<40 - 1
	maxReason   = 200
)

// Kind is the decision type.
type Kind string

const (
	KindHold Kind = "hold"
	KindSwap Kind = "swap"
)

// Choice is the provider's categorical answer.
type Choice string

const (
	ChoiceHold Choice = "hold"
	ChoiceBuy  Choice = "buy"
	ChoiceSell Choice = "sell"
)

// Valid reports whether c is a supported choice.
func (c Choice) Valid() bool { return c == ChoiceHold || c == ChoiceBuy || c == ChoiceSell }

// Answer is the provider's categorical answer and confidence. It never carries sizes or prices.
type Answer struct {
	Choice     Choice  `json:"choice"`
	Confidence float64 `json:"confidence"`
}

// Provider identifies who answered and what they answered.
type Provider struct {
	Name   string `json:"name"`
	Model  string `json:"model"`
	Answer Answer `json:"answer"`
}

// Strategy identifies the Farmhand template and its version.
type Strategy struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// Decision is a validated hold or swap. Swap fields map onto FrogVault.execute.
type Decision struct {
	Kind         Kind
	ChainID      uint64
	Vault        common.Address
	GrantID      *big.Int
	AmountIn     *big.Int
	MinAmountOut *big.Int
	Route        []byte
	Deadline     int64
	ExpiresAt    int64
	Reason       string
	Provider     *Provider
	Strategy     Strategy
}

// wire mirrors decision.v1 exactly. Pointers distinguish absent from zero values.
type wire struct {
	SchemaVersion *string   `json:"schemaVersion"`
	Kind          *string   `json:"kind"`
	ChainID       *uint64   `json:"chainId"`
	Vault         *string   `json:"vault"`
	GrantID       *string   `json:"grantId,omitempty"`
	AmountIn      *string   `json:"amountIn,omitempty"`
	MinAmountOut  *string   `json:"minAmountOut,omitempty"`
	Route         *string   `json:"route,omitempty"`
	Deadline      *int64    `json:"deadline,omitempty"`
	ExpiresAt     *int64    `json:"expiresAt"`
	Reason        *string   `json:"reason,omitempty"`
	Provider      *Provider `json:"provider,omitempty"`
	Strategy      *Strategy `json:"strategy"`
}

var (
	// ErrExpired marks a decision whose expiry has passed.
	ErrExpired = errors.New("decision expired")

	addressPattern  = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	positivePattern = regexp.MustCompile(`^[1-9][0-9]{0,77}$`)
	routePattern    = regexp.MustCompile(`^0x([0-9a-fA-F]{2})+$`)
	strategyPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
	versionPattern  = regexp.MustCompile(`^[0-9]+(\.[0-9]+){0,2}$`)
)

// Decode strictly parses and validates a decision.v1 document at time now.
func Decode(data []byte, now time.Time) (Decision, error) {
	if len(data) > MaxEncodedBytes {
		return Decision{}, fmt.Errorf("decision exceeds %d bytes", MaxEncodedBytes)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var w wire
	if err := dec.Decode(&w); err != nil {
		return Decision{}, fmt.Errorf("decode decision: %w", err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return Decision{}, errors.New("decode decision: trailing data")
	}
	d, err := fromWire(w)
	if err != nil {
		return Decision{}, err
	}
	if err := Validate(d, now); err != nil {
		return Decision{}, err
	}
	return d, nil
}

func fromWire(w wire) (Decision, error) {
	if w.SchemaVersion == nil || *w.SchemaVersion != SchemaVersion {
		return Decision{}, errors.New("schemaVersion must be \"1\"")
	}
	if w.Kind == nil {
		return Decision{}, errors.New("missing kind")
	}
	if w.ChainID == nil || w.Vault == nil || w.ExpiresAt == nil || w.Strategy == nil {
		return Decision{}, errors.New("missing chainId, vault, expiresAt, or strategy")
	}
	if !addressPattern.MatchString(*w.Vault) {
		return Decision{}, fmt.Errorf("invalid vault address %q", *w.Vault)
	}
	d := Decision{
		Kind:      Kind(*w.Kind),
		ChainID:   *w.ChainID,
		Vault:     common.HexToAddress(*w.Vault),
		ExpiresAt: *w.ExpiresAt,
		Provider:  w.Provider,
		Strategy:  *w.Strategy,
	}
	if w.Reason != nil {
		d.Reason = *w.Reason
	}
	swapFields := w.GrantID != nil || w.AmountIn != nil || w.MinAmountOut != nil || w.Route != nil || w.Deadline != nil
	switch d.Kind {
	case KindHold:
		if swapFields {
			return Decision{}, errors.New("hold decision must not carry swap fields")
		}
	case KindSwap:
		if w.GrantID == nil || w.AmountIn == nil || w.MinAmountOut == nil || w.Route == nil || w.Deadline == nil {
			return Decision{}, errors.New("swap decision requires grantId, amountIn, minAmountOut, route, and deadline")
		}
		var err error
		if d.GrantID, err = parsePositive("grantId", *w.GrantID); err != nil {
			return Decision{}, err
		}
		if d.AmountIn, err = parsePositive("amountIn", *w.AmountIn); err != nil {
			return Decision{}, err
		}
		if d.MinAmountOut, err = parsePositive("minAmountOut", *w.MinAmountOut); err != nil {
			return Decision{}, err
		}
		if !routePattern.MatchString(*w.Route) {
			return Decision{}, errors.New("route must be 0x-prefixed hex bytes")
		}
		if d.Route, err = hex.DecodeString(strings.TrimPrefix(*w.Route, "0x")); err != nil {
			return Decision{}, fmt.Errorf("route: %w", err)
		}
		d.Deadline = *w.Deadline
	default:
		return Decision{}, fmt.Errorf("unknown decision kind %q", d.Kind)
	}
	return d, nil
}

func parsePositive(name, s string) (*big.Int, error) {
	if !positivePattern.MatchString(s) {
		return nil, fmt.Errorf("%s must be a positive decimal integer string", name)
	}
	v, err := units.ParseUint(s)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	return v, nil
}

// Validate checks every field of d against decision.v1 and the time bounds at now.
func Validate(d Decision, now time.Time) error {
	if d.ChainID == 0 || d.ChainID > math.MaxUint32 {
		return errors.New("chainId out of range")
	}
	if d.Vault == (common.Address{}) {
		return errors.New("vault is the zero address")
	}
	if !strategyPattern.MatchString(d.Strategy.Name) || !versionPattern.MatchString(d.Strategy.Version) ||
		len(d.Strategy.Version) > 32 {
		return errors.New("invalid strategy name or version")
	}
	if len(d.Reason) > maxReason || hasControl(d.Reason) {
		return errors.New("reason too long or contains control characters")
	}
	if d.Provider != nil {
		if err := validateProvider(*d.Provider); err != nil {
			return err
		}
	}
	if d.ExpiresAt < 1 || d.ExpiresAt > maxUnix {
		return errors.New("expiresAt out of range")
	}
	nowUnix := now.Unix()
	if d.ExpiresAt <= nowUnix {
		return ErrExpired
	}
	if d.ExpiresAt > now.Add(MaxTTL).Unix() {
		return fmt.Errorf("expiresAt is more than %s in the future", MaxTTL)
	}

	switch d.Kind {
	case KindHold:
		if d.GrantID != nil || d.AmountIn != nil || d.MinAmountOut != nil || d.Route != nil || d.Deadline != 0 {
			return errors.New("hold decision must not carry swap fields")
		}
		return nil
	case KindSwap:
	default:
		return fmt.Errorf("unknown decision kind %q", d.Kind)
	}

	for name, v := range map[string]*big.Int{"grantId": d.GrantID, "amountIn": d.AmountIn, "minAmountOut": d.MinAmountOut} {
		if v == nil || v.Sign() <= 0 || v.Cmp(units.MaxUint256) > 0 {
			return fmt.Errorf("%s must be a positive uint256", name)
		}
	}
	if len(d.Route) == 0 || len(d.Route) > MaxRouteBytes {
		return fmt.Errorf("route must be 1 to %d bytes", MaxRouteBytes)
	}
	if d.Deadline < 1 || d.Deadline > maxUnix {
		return errors.New("deadline out of range")
	}
	if d.Deadline < d.ExpiresAt {
		return errors.New("deadline must not be earlier than expiresAt")
	}
	if d.Deadline > now.Add(MaxDeadline).Unix() {
		return fmt.Errorf("deadline is more than %s in the future", MaxDeadline)
	}
	if d.Provider == nil {
		return errors.New("swap decision requires a provider answer")
	}
	if d.Provider.Answer.Choice != ChoiceBuy && d.Provider.Answer.Choice != ChoiceSell {
		return errors.New("swap decision requires a buy or sell answer")
	}
	return nil
}

func validateProvider(p Provider) error {
	if p.Name != "jev" && p.Name != "mock" && p.Name != "openrouter" && p.Name != "rules" {
		return fmt.Errorf("unknown provider %q", p.Name)
	}
	if !modelid.Valid(p.Model) {
		return errors.New("invalid provider model")
	}
	if !p.Answer.Choice.Valid() {
		return fmt.Errorf("unknown provider choice %q", p.Answer.Choice)
	}
	c := p.Answer.Confidence
	if math.IsNaN(c) || c < 0 || c > 1 {
		return errors.New("provider confidence must be within [0, 1]")
	}
	return nil
}

// MaxReasonBytes is the longest reason a decision may carry.
const MaxReasonBytes = maxReason

// BoundReason turns free text into a valid decision reason: control characters become spaces and the text is cut to
// MaxReasonBytes on a UTF-8 boundary. Redact secrets before calling it, so a cut never leaves a partial secret behind.
func BoundReason(s string) string {
	s = strings.ToValidUTF8(s, "?")
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, s)
	if len(s) <= maxReason {
		return s
	}
	const ellipsis = "..."
	cut := maxReason - len(ellipsis)
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + ellipsis
}

func hasControl(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

// MarshalJSON encodes d in the decision.v1 wire format.
func (d Decision) MarshalJSON() ([]byte, error) {
	v := SchemaVersion
	kind := string(d.Kind)
	vault := d.Vault.Hex()
	strategy := d.Strategy
	w := wire{
		SchemaVersion: &v,
		Kind:          &kind,
		ChainID:       &d.ChainID,
		Vault:         &vault,
		ExpiresAt:     &d.ExpiresAt,
		Provider:      d.Provider,
		Strategy:      &strategy,
	}
	if d.Reason != "" {
		w.Reason = &d.Reason
	}
	if d.Kind == KindSwap {
		g, a, m := d.GrantID.String(), d.AmountIn.String(), d.MinAmountOut.String()
		r := "0x" + hex.EncodeToString(d.Route)
		w.GrantID, w.AmountIn, w.MinAmountOut, w.Route, w.Deadline = &g, &a, &m, &r, &d.Deadline
	}
	return json.Marshal(w)
}

// Encode validates d at now and returns its decision.v1 JSON.
func Encode(d Decision, now time.Time) ([]byte, error) {
	if err := Validate(d, now); err != nil {
		return nil, err
	}
	return json.Marshal(d)
}

// RoundTrip encodes and strictly decodes d, so only documents that pass the wire format reach execution.
func RoundTrip(d Decision, now time.Time) (Decision, []byte, error) {
	b, err := Encode(d, now)
	if err != nil {
		return Decision{}, nil, err
	}
	out, err := Decode(b, now)
	if err != nil {
		return Decision{}, nil, err
	}
	return out, b, nil
}
