package agent

import (
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strconv"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// Indexer answers are untrusted. Every value the agent copies into a tool result is decoded into one of the types
// below, whose UnmarshalJSON accepts only the format it names: a decimal integer, a lowercase address or 32-byte
// hash, a catalog code, or a member of a closed set. A value of any other shape fails the whole answer, which the
// tool then reports as indexer-invalid. No indexer string reaches a result unchecked, and no raw JSON is passed on.

// errInvalid marks an indexer answer that did not match the read API's types.
var errInvalid = errors.New("indexer answer has an invalid value")

var (
	uintPattern     = regexp.MustCompile(`^(0|[1-9][0-9]{0,77})$`)
	intPattern      = regexp.MustCompile(`^(0|-?[1-9][0-9]{0,77})$`)
	grantIDPattern  = regexp.MustCompile(`^[1-9][0-9]{0,77}$`)
	unixPattern     = regexp.MustCompile(`^(0|[1-9][0-9]{0,12})$`)
	addressPattern  = regexp.MustCompile(`^0x[0-9a-f]{40}$`)
	hashPattern     = regexp.MustCompile(`^0x[0-9a-f]{64}$`)
	reasonPattern   = regexp.MustCompile(`^(x-)?[a-z][a-z0-9]*(-[a-z0-9]+)*$`)
	maxReasonLength = 48
)

func decodeMatching(b []byte, p *regexp.Regexp, maxLen int) (string, error) {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return "", errInvalid
	}
	if (maxLen > 0 && len(s) > maxLen) || !p.MatchString(s) {
		return "", errInvalid
	}
	return s, nil
}

// Uint is an unsigned decimal integer string.
type Uint string

func (v *Uint) UnmarshalJSON(b []byte) error {
	s, err := decodeMatching(b, uintPattern, 0)
	*v = Uint(s)
	return err
}

// Int is a signed decimal integer string.
type Int string

func (v *Int) UnmarshalJSON(b []byte) error {
	s, err := decodeMatching(b, intPattern, 0)
	*v = Int(s)
	return err
}

// GrantID is a positive decimal grant ID.
type GrantID string

func (v *GrantID) UnmarshalJSON(b []byte) error {
	s, err := decodeMatching(b, grantIDPattern, 0)
	*v = GrantID(s)
	return err
}

// UnixTime is unix seconds as a decimal string.
type UnixTime string

func (v *UnixTime) UnmarshalJSON(b []byte) error {
	s, err := decodeMatching(b, unixPattern, 0)
	*v = UnixTime(s)
	return err
}

// Address is a lowercase hex address, as the indexer serves it.
type Address string

func (v *Address) UnmarshalJSON(b []byte) error {
	s, err := decodeMatching(b, addressPattern, 0)
	*v = Address(s)
	return err
}

// Hash is a lowercase hex 32-byte value.
type Hash string

func (v *Hash) UnmarshalJSON(b []byte) error {
	s, err := decodeMatching(b, hashPattern, 0)
	*v = Hash(s)
	return err
}

// ReasonCode is a report reason code: a lowercase hyphenated code of at most 48 characters, x- for an agent's own.
type ReasonCode string

func (v *ReasonCode) UnmarshalJSON(b []byte) error {
	s, err := decodeMatching(b, reasonPattern, maxReasonLength)
	*v = ReasonCode(s)
	return err
}

// enum decodes a string that must be one of allowed.
func enum(b []byte, allowed []string) (string, error) {
	var s string
	if err := json.Unmarshal(b, &s); err != nil || !slices.Contains(allowed, s) {
		return "", errInvalid
	}
	return s, nil
}

// Closed sets from schemas/indexer/summary.v1.schema.json and schemas/reports/catalog.json.
var (
	planKinds      = []string{"hosted", "byo"}
	planStates     = []string{"starting", "running", "parked", "finished"}
	planActivities = []string{"waiting", "holding", "paused", "buying", "selling", "sell-only", "no-cash"}
	planEndReasons = []string{"stopped", "took-profit", "budget-used", "ended-on-date"}
	livenessStates = []string{"first-check-pending", "live", "late", "quiet"}
	// ChainNotes are the catalog's chain-level codes (plan group, chain-*). manifest_test checks them against
	// catalog.json.
	ChainNotes = []string{"chain-no-trading"}
)

// PlanKind is summary.v1 plan.kind.
type PlanKind string

func (v *PlanKind) UnmarshalJSON(b []byte) error {
	s, err := enum(b, planKinds)
	*v = PlanKind(s)
	return err
}

// PlanState is summary.v1 plan.state.
type PlanState string

func (v *PlanState) UnmarshalJSON(b []byte) error {
	s, err := enum(b, planStates)
	*v = PlanState(s)
	return err
}

// PlanActivity is summary.v1 plan.activity.
type PlanActivity string

func (v *PlanActivity) UnmarshalJSON(b []byte) error {
	s, err := enum(b, planActivities)
	*v = PlanActivity(s)
	return err
}

// EndReason is summary.v1 plan.endReason.
type EndReason string

func (v *EndReason) UnmarshalJSON(b []byte) error {
	s, err := enum(b, planEndReasons)
	*v = EndReason(s)
	return err
}

// LivenessStatus is summary.v1 plan.liveness.status.
type LivenessStatus string

func (v *LivenessStatus) UnmarshalJSON(b []byte) error {
	s, err := enum(b, livenessStates)
	*v = LivenessStatus(s)
	return err
}

// ChainNote is a catalog chain code.
type ChainNote string

func (v *ChainNote) UnmarshalJSON(b []byte) error {
	s, err := enum(b, ChainNotes)
	*v = ChainNote(s)
	return err
}

// Farmhand is a hosted Farmhand name the settings package knows.
type Farmhand string

func (v *Farmhand) UnmarshalJSON(b []byte) error {
	s, err := enum(b, settings.Farmhands)
	*v = Farmhand(s)
	return err
}

// Settings statuses and the settings verifier codes the summary may name (summary.v1 plan.settingsStatus and
// plan.settingsInvalidCode). manifest_test checks SettingsInvalidCodes against catalog.json.
var (
	settingsStatuses = []string{"verified", "missing", "invalid"}
	// SettingsInvalidCodes are the catalog's plan-group codes other than plan-*, liveness-* and settings-*.
	SettingsInvalidCodes = []string{
		"grant-invalidated",
		"vault-oracle-required",
		"amount-above-cap", "amount-precision", "asset-is-stable", "bad-json", "bad-magic", "band-outside-range",
		"basket-duplicate-asset", "basket-sum", "basket-target-total", "buy-not-granted", "calldata-malformed",
		"chain-mismatch", "duplicate-key", "execution-unavailable", "feed-answer-invalid", "feed-stale",
		"max-buys-above-rate", "no-owner-event", "not-canonical", "not-owner", "oracle-check-disabled",
		"schema-invalid", "sell-not-granted", "spread-above-default", "staleness-above-default", "suffix-missing",
		"token-not-allowed", "too-large", "trailing-bytes", "trigger-duplicate", "trim-not-above-target", "truncated",
		"tx-failed", "unbounded-price", "wrong-target",
	}
)

// SettingsStatus is summary.v1 plan.settingsStatus.
type SettingsStatus string

func (v *SettingsStatus) UnmarshalJSON(b []byte) error {
	s, err := enum(b, settingsStatuses)
	*v = SettingsStatus(s)
	return err
}

// SettingsInvalidCode is summary.v1 plan.settingsInvalidCode.
type SettingsInvalidCode string

func (v *SettingsInvalidCode) UnmarshalJSON(b []byte) error {
	s, err := enum(b, SettingsInvalidCodes)
	*v = SettingsInvalidCode(s)
	return err
}

// planSettings records that plan.settings was a JSON object, for the schema's pairing rules, and reads exactly one
// member: maxSlippageBps, the owner's slippage limit, an integer from 1 to 500 when present. The agent never passes
// the settings on. The indexer is untrusted, so the agent only ever uses this value to tighten its own default
// (ownerSlippageBps).
type planSettings struct {
	MaxSlippageBps *int64
}

func (v *planSettings) UnmarshalJSON(b []byte) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(b, &m); err != nil || m == nil {
		return errInvalid
	}
	raw, ok := m["maxSlippageBps"]
	if !ok {
		return nil
	}
	n, err := strconv.ParseInt(string(raw), 10, 64)
	if err != nil || n < 1 || n > sdk.MaxSlippageBpsLimit {
		return errInvalid
	}
	v.MaxSlippageBps = &n
	return nil
}
