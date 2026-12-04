// Package template is a minimal Farmhand built on the SDK, meant to be copied. It is "Price Line": it buys a fixed
// amount whenever the market price is at or below a line the owner sets, at most once per cooldown, and never sells.
//
// Copy this directory, rename the package and the constants below, change Decide, and register your copy in
// cmd/farmhand/plugins.go. The README in this directory walks through it.
package template

import (
	"context"
	"errors"
	"regexp"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/guards"
)

// 1. Name your Farmhand. Name is the registry key and appears in decisions and reports, so use lowercase words joined
// by hyphens. Bump Version and Rulebook whenever the rules change.
const (
	Name           = "price-line"
	Version        = "0.1.0"
	Rulebook       = "price-line-0.1.0"
	SettingsSchema = "price-line.v1" // matches settings.schema.json
)

// 2. Name every reason your Farmhand can give. Codes are lowercase words joined by hyphens. Each one needs a journal
// template below.
const (
	CodeBelowLine sdk.Code = "below-line"
	CodeAboveLine sdk.Code = "above-line"
	CodeCooldown  sdk.Code = "cooldown"
)

// 3. Write one plain sentence or two per code. {placeholders} name fields of the reason, plus asset, stable, and on a
// trade amount. No parentheses and no em dashes: the engine refuses them.
var journal = map[sdk.Code]string{
	CodeBelowLine: "Bought {amount} of {asset}. The price {price} is at or below your line of {line}.",
	CodeAboveLine: "Held. The price {price} is above your line of {line}.",
	CodeCooldown:  "Held. The last buy was less than {every} ago. Next buy can happen after {next}.",
}

// 4. Define your settings: the owner's routine. Keep them small and strict. They can only make the Farmhand do less
// than the on-chain permit allows; the runner enforces the permit whatever they say.
type Settings struct {
	SchemaVersion string `json:"schemaVersion"`
	Farmhand      string `json:"farmhand"`
	// BuyBelowUSD is the price line in dollars, such as "60000".
	BuyBelowUSD string `json:"buyBelowUsd"`
	// BuySize is the stable amount per buy, such as "10".
	BuySize       string `json:"buySize"`
	CooldownHours int    `json:"cooldownHours"`
}

var decimal = regexp.MustCompile(`^(0|[1-9][0-9]{0,11})(\.[0-9]{0,17}[1-9])?$`)

// DecodeSettings is strict: unknown fields, repeated fields, wrong types, and out-of-range values are errors.
func DecodeSettings(raw []byte) (Settings, error) {
	var s Settings
	if err := sdk.DecodeStrict(raw, &s); err != nil {
		return Settings{}, err
	}
	if s.SchemaVersion != "1" || s.Farmhand != Name {
		return Settings{}, errors.New(`need schemaVersion "1" and farmhand "` + Name + `"`)
	}
	if !decimal.MatchString(s.BuyBelowUSD) || !decimal.MatchString(s.BuySize) || s.BuySize == "0" || s.BuyBelowUSD == "0" {
		return Settings{}, errors.New("buyBelowUsd and buySize must be positive decimal strings")
	}
	if s.CooldownHours < 1 || s.CooldownHours > 168 {
		return Settings{}, errors.New("cooldownHours must be within 1 and 168")
	}
	return s, nil
}

// 5. Describe the Farmhand to the registry: what it reads, whether it sells, its codes and templates, and how to build
// it from settings. Register panics on a bad spec, so mistakes show up when the binary starts.
func Spec() sdk.Spec {
	return sdk.Spec{
		Name: Name, Title: "Price Line", Version: Version, Rulebook: Rulebook,
		Settings: sdk.CodecFunc(SettingsSchema, DecodeSettings),
		// The Coinbase ticker for the asset's market. Required: if it is missing or stale, the engine holds with
		// source-stale before Decide runs.
		Signals: []sdk.SignalNeed{{Role: sdk.RoleCoinbaseTicker, PerAsset: true, Required: true}},
		Sells:   false, // buy-only: the engine refuses a sell intent
		Roster:  false, // examples stay off the default roster
		Codes:   []sdk.Code{CodeBelowLine, CodeAboveLine, CodeCooldown, sdk.CodeConfigError},
		Journal: journal,
		Build: func(v any) (sdk.Parts, error) {
			s, ok := v.(Settings)
			if !ok {
				return sdk.Parts{}, errors.New("settings are not " + SettingsSchema)
			}
			return sdk.Parts{
				Strategy: &Strategy{s: s},
				// Reuse an SDK guard for pacing. Guards can only veto or lower a size.
				Guards: []sdk.Guard{guards.Cooldown{Side: sdk.ActionBuy, Every: time.Duration(s.CooldownHours) * time.Hour, Code: CodeCooldown}},
			}, nil
		},
	}
}

// Compile-time registration. The farmhand binary links this package in with a blank import.
func init() { sdk.Register(Spec()) }

// Strategy is the decision rule.
type Strategy struct{ s Settings }

func (p *Strategy) Name() string    { return Name }
func (p *Strategy) Version() string { return Version }

// 6. Decide. Read only the snapshot: no network, no files, no clock (use snap.Now). Return an intent and at least one
// reason. You never set a minimum output, a route, or a deadline, and your size is only a request: the engine clamps
// it to the permit's per-trade cap, the budget left, and the vault balance, and the runner sets the minimum output
// from the vault's oracle floor.
func (p *Strategy) Decide(_ context.Context, snap sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	tick, ok := sdk.FreshSignal[sdk.Price](snap, sdk.SignalKey(sdk.RoleCoinbaseTicker, snap.Asset.Market))
	line, err1 := sdk.ParseE8(p.s.BuyBelowUSD)
	size, err2 := sdk.ParseUnits(p.s.BuySize, snap.Stable.Decimals)
	if !ok || err1 != nil || err2 != nil {
		return sdk.Hold(), []sdk.Reason{sdk.R(sdk.CodeConfigError)}
	}
	fields := []sdk.Field{sdk.PriceE8("price", tick.Value.PriceE8), sdk.PriceE8("line", line)}
	if tick.Value.PriceE8 > line {
		return sdk.Hold(), []sdk.Reason{sdk.R(CodeAboveLine, fields...)}
	}
	return sdk.Buy(snap.Asset.Token.Symbol, size), []sdk.Reason{sdk.R(CodeBelowLine, fields...)}
}
