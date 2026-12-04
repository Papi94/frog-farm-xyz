package sdk

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"sort"
	"sync"
)

// Strategy decides one tick. Decide must be a pure function of the snapshot: no network, no files, no clock, no
// randomness. It returns an intent and at least one reason. A hold's first reason is the reason for holding; a
// trade's reasons say why it trades. Decide must not panic; if it does, the engine holds with strategy-error.
type Strategy interface {
	// Name is the registry key, such as "trench-digger".
	Name() string
	// Version is the strategy's semantic version, such as "1.0.0".
	Version() string
	Decide(ctx context.Context, s Snapshot) (Intent, []Reason)
}

// Check is a guard's answer. The zero value passes. A veto holds the tick with its reason. A cap lowers the trade
// size to at most CapIn; a cap can never raise a size, because the engine takes the minimum of every limit.
type Check struct {
	Veto  *Reason
	CapIn *big.Int
	// CapReason explains a cap in the audit record.
	CapReason *Reason
}

// Pass lets the tick continue.
func Pass() Check { return Check{} }

// Veto holds the tick with reason.
func Veto(reason Reason) Check { return Check{Veto: &reason} }

// Cap lowers the trade size to at most amountIn raw units of the token spent.
func Cap(amountIn *big.Int, reason Reason) Check {
	return Check{CapIn: cloneInt(amountIn), CapReason: &reason}
}

// Guard is a check before and after the strategy. Pre runs before Decide, on every tick; Post runs on a sized order.
// Guards can only veto or lower the size. A guard that has nothing to check on one side returns Pass.
type Guard interface {
	Name() string
	Pre(ctx context.Context, s Snapshot) Check
	Post(ctx context.Context, s Snapshot, o Order) Check
}

// Sizer turns a trade intent into an amount. The engine then takes the smaller of the sizer's amount and the
// intent's request, so a sizer can only lower a request. A nil or non-positive amount holds with too-small.
type Sizer interface {
	Name() string
	Size(ctx context.Context, s Snapshot, in Intent) (*big.Int, []Reason)
}

// RequestSizer uses the intent's own size request. It is the default sizer.
type RequestSizer struct{}

func (RequestSizer) Name() string { return "request" }
func (RequestSizer) Size(_ context.Context, _ Snapshot, in Intent) (*big.Int, []Reason) {
	return cloneInt(in.AmountIn), nil
}

// OverCap says what the engine does when a size request is above what the permit and balance allow.
type OverCap string

const (
	// OverCapClamp trades the largest size the permit and balance allow. It is the default.
	OverCapClamp OverCap = "clamp"
	// OverCapHold holds with over-cap instead, for strategies whose request is all or nothing.
	OverCapHold OverCap = "hold"
)

// SignalNeed declares one signal a strategy reads.
type SignalNeed struct {
	// Role is the source role, such as RoleCoinbaseTicker.
	Role string `json:"role"`
	// PerAsset needs one source per asset market, named SignalKey(Role, asset.Market). Otherwise the source is named
	// Role.
	PerAsset bool `json:"perAsset"`
	// Required holds the tick with source-stale, before the strategy runs, when the signal is missing or stale.
	Required bool `json:"required"`
}

// Key is the signal name for this need and market.
func (n SignalNeed) Key(market string) string {
	if n.PerAsset {
		return SignalKey(n.Role, market)
	}
	return n.Role
}

// Parts are what a Spec builds from decoded settings.
type Parts struct {
	Strategy Strategy
	// Guards run in order after the engine's built-in permit, oracle, and signal checks.
	Guards []Guard
	// Sizer is optional; nil uses RequestSizer.
	Sizer Sizer
	// Signals are signals the built parts read beyond Spec.Signals, such as a guard the settings turn on. The runner
	// fetches them only for engines whose parts list them.
	Signals []SignalNeed
}

// Spec describes a registered strategy.
type Spec struct {
	// Name is the registry key and the strategy name in decisions and reports: lowercase words joined by hyphens.
	Name string
	// Title is the display name, such as "Trench Digger".
	Title string
	// Version is the strategy's semantic version.
	Version string
	// Rulebook identifies the exact rules in reports, such as "trench-digger-1.0.0".
	Rulebook string
	// Settings decodes the strategy's settings schema.
	Settings SettingsCodec
	// Signals lists the signals the strategy reads.
	Signals []SignalNeed
	// Sells is false for buy-only strategies; the engine refuses a sell intent from them.
	Sells bool
	// SellsWhen, when set, narrows Sells to the settings that ask for sells: with settings for which it returns false
	// the strategy is buy-only, the engine refuses a sell intent, and the runner looks for no sell grant. Nil means
	// Sells alone decides.
	SellsWhen func(settings any) bool
	// VerifyBasis marks a strategy whose sells depend on the cost basis of its own book. The runner reconciles the
	// book's fills with on-chain Executed events before every sell and holds with CodeBasisUnverified when they do
	// not agree exactly or cannot be checked.
	VerifyBasis bool
	// Roster marks a strategy on the default roster that owners can hire. Examples and templates leave it false.
	Roster bool
	// OverCap chooses clamp (the default) or hold for size requests above the permit.
	OverCap OverCap
	// Codes lists every reason code the strategy, its guards, and its sizer can emit, and Journal has a plain-language
	// template for each (see Render). The engine's own codes have built-in templates.
	Codes   []Code
	Journal map[Code]string
	// Parks lists the codes that park the Farmhand: once an outcome's hold code or first reason is one of them, the
	// runner sets Book.Parked until the owner sends new settings. Each must be in Codes.
	Parks []Code
	// States maps hold codes to the state a report shows, such as cooldown to paused or a park code to parked. A
	// hold whose deciding code is not listed is waiting; a trade is buying or selling. Each code must be declared or
	// built in, and each state a hold state (see State).
	States map[Code]State
	// Build makes the strategy and its guards and sizer from the decoded settings value.
	Build func(settings any) (Parts, error)
	// Reviewer optionally makes the buy reviewer (see ReviewBuy) from the decoded settings and the runner's decision
	// model, which is nil when none is configured. It returns nil for no review, and an error when the settings need a
	// model the runner does not have, so the Farmhand refuses to start rather than trade without its check.
	Reviewer func(settings any, model DecisionModel) (Reviewer, error)
}

var (
	specNamePattern = regexp.MustCompile(`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`)
	versionPattern  = regexp.MustCompile(`^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$`)
	rulebookPattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,40}-(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$`)
	rolePattern     = regexp.MustCompile(`^[a-z][a-z0-9]*(\.[a-z0-9]+)*$`)
)

// SellsWith reports whether the strategy may sell under the decoded settings value: Sells, narrowed by SellsWhen.
func (s Spec) SellsWith(settings any) bool {
	if !s.Sells {
		return false
	}
	return s.SellsWhen == nil || s.SellsWhen(settings)
}

// Validate checks the spec: names and versions, a settings codec, signals, and a valid template for every code.
func (s Spec) Validate() error {
	if len(s.Name) > 48 || !specNamePattern.MatchString(s.Name) {
		return fmt.Errorf("invalid strategy name %q", s.Name)
	}
	if s.Title == "" || len(s.Title) > 48 {
		return fmt.Errorf("%s: title must be 1 to 48 bytes", s.Name)
	}
	if !versionPattern.MatchString(s.Version) {
		return fmt.Errorf("%s: version %q is not x.y.z", s.Name, s.Version)
	}
	if !rulebookPattern.MatchString(s.Rulebook) {
		return fmt.Errorf("%s: rulebook %q is not name-x.y.z", s.Name, s.Rulebook)
	}
	if s.Settings == nil || !schemaIDPattern.MatchString(s.Settings.Schema()) {
		return fmt.Errorf("%s: needs a settings codec with a schema id such as %s.v1", s.Name, s.Name)
	}
	for _, id := range CodecSchemas(s.Settings) {
		if !schemaIDPattern.MatchString(id) {
			return fmt.Errorf("%s: invalid settings schema id %q", s.Name, id)
		}
	}
	if s.Build == nil {
		return fmt.Errorf("%s: Build is required", s.Name)
	}
	switch s.OverCap {
	case "", OverCapClamp, OverCapHold:
	default:
		return fmt.Errorf("%s: unknown over-cap policy %q", s.Name, s.OverCap)
	}
	if err := checkNeeds(s.Name, s.Signals); err != nil {
		return err
	}
	for _, c := range s.Codes {
		if !c.Valid() {
			return fmt.Errorf("%s: invalid code %q", s.Name, c)
		}
		t, ok := s.Journal[c]
		if !ok {
			if _, builtin := builtinJournal[c]; builtin {
				continue
			}
			return fmt.Errorf("%s: code %s has no journal template", s.Name, c)
		}
		if err := CheckTemplate(t); err != nil {
			return fmt.Errorf("%s: template for %s: %w", s.Name, c, err)
		}
	}
	for _, c := range s.Parks {
		if !s.declares(c) {
			return fmt.Errorf("%s: park code %s is not declared", s.Name, c)
		}
	}
	for c := range s.Journal {
		if !s.declares(c) {
			return fmt.Errorf("%s: journal template for undeclared code %s", s.Name, c)
		}
	}
	return s.checkStates()
}

// checkNeeds checks signal roles: each valid and listed once.
func checkNeeds(name string, needs []SignalNeed) error {
	seen := map[string]bool{}
	for _, n := range needs {
		if !rolePattern.MatchString(n.Role) || len(n.Role) > 48 {
			return fmt.Errorf("%s: invalid signal role %q", name, n.Role)
		}
		if seen[n.Role] {
			return fmt.Errorf("%s: signal role %q listed twice", name, n.Role)
		}
		seen[n.Role] = true
	}
	return nil
}

func (s Spec) declares(c Code) bool {
	for _, d := range s.Codes {
		if d == c {
			return true
		}
	}
	return false
}

var (
	regMu    sync.RWMutex
	registry = map[string]Spec{}
)

// Register adds a strategy to the registry. Call it from an init function; it panics on an invalid spec or a
// duplicate name, so a bad strategy fails at startup rather than on a tick.
func Register(s Spec) {
	if err := s.Validate(); err != nil {
		panic("sdk.Register: " + err.Error())
	}
	regMu.Lock()
	defer regMu.Unlock()
	if _, dup := registry[s.Name]; dup {
		panic("sdk.Register: duplicate strategy " + s.Name)
	}
	registry[s.Name] = s
}

// Lookup returns a registered spec.
func Lookup(name string) (Spec, bool) {
	regMu.RLock()
	defer regMu.RUnlock()
	s, ok := registry[name]
	return s, ok
}

// Names lists every registered strategy, sorted.
func Names() []string {
	regMu.RLock()
	defer regMu.RUnlock()
	out := make([]string, 0, len(registry))
	for n := range registry {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

// Roster lists the registered strategies on the default roster, sorted.
func Roster() []string {
	regMu.RLock()
	defer regMu.RUnlock()
	var out []string
	for n, s := range registry {
		if s.Roster {
			out = append(out, n)
		}
	}
	sort.Strings(out)
	return out
}

// ErrUnknownStrategy marks a name that is not registered.
var ErrUnknownStrategy = errors.New("unknown strategy")
