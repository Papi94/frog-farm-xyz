// Package schedulebuyer is the schedule buyer: Hopper, the Steady Buyer, ported onto the Farmhand SDK as its simplest
// example. It buys a fixed amount on a fixed cadence and never sells. It stays registered so builders can read and run
// it, but it is not on the default roster: Trench Digger replaced it there.
//
// The SDK engine already does what Hopper's safety gate did with chain facts: the permit is live and unexpired, the
// budget and the rate window have room, and the vault's price feeds are usable. The runner's preflights cover operator
// gas and adapter inventory. What is left is Hopper's own rulebook:
//
//   - R26: a buy is due cadenceHours after the last buy; a missed buy is skipped, never doubled (not-due);
//   - R7: the vault's oracle price must be within 1.5% of the Coinbase reference price (ref-gap);
//   - stopAfter: an optional number of buys after which it rests (stopped).
//
// The size is amountPerBuy, clamped to the permit by the engine.
package schedulebuyer

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/guards"
)

// Registry key, version, rulebook, and settings schema id.
const (
	Name           = "schedule-buyer"
	Version        = "1.0.0"
	Rulebook       = "schedule-buyer-1.0.0"
	SettingsSchema = "schedule-buyer.v1"
	// MaxRefGapBps is Hopper's R7 limit.
	MaxRefGapBps = 150
)

// Reason codes.
const (
	CodeDue     sdk.Code = "due"
	CodeNotDue  sdk.Code = "not-due"
	CodeRefGap  sdk.Code = "ref-gap"
	CodeStopped sdk.Code = "stopped"
	CodeNoBook  sdk.Code = "book-unreadable"
	CodeWrong   sdk.Code = "settings-mismatch"
)

var journal = map[sdk.Code]string{
	CodeDue:     "Bought {amount} of {asset} on schedule, every {every}.",
	CodeNotDue:  "Held. The next scheduled buy is after {next}.",
	CodeRefGap:  "Held. The vault price for {asset} is {gap} away from the market price, more than the {limit} allowed.",
	CodeStopped: "Held. It has made the {count} buys it was set to make.",
	CodeNoBook:  "Held. Past buys could not be read, so the schedule cannot be checked.",
	CodeWrong:   "Held. The settings do not match this vault, chain or asset.",
}

// Settings are the schedule buyer's settings (schedule-buyer.v1).
type Settings struct {
	SchemaVersion string `json:"schemaVersion"`
	Farmhand      string `json:"farmhand"`
	Rulebook      string `json:"rulebook"`
	ChainID       uint64 `json:"chainId"`
	Stable        string `json:"stable"`
	Asset         string `json:"asset"`
	AmountPerBuy  string `json:"amountPerBuy"`
	CadenceHours  int    `json:"cadenceHours"`
	// StopAfter rests after this many buys; zero means no limit.
	StopAfter int `json:"stopAfter,omitempty"`
}

var (
	addressPattern = regexp.MustCompile(`^0x[0-9a-f]{40}$`)
	amountPattern  = regexp.MustCompile(`^(0|[1-9][0-9]{0,11})(\.[0-9]{0,17}[1-9])?$`)
)

// DecodeSettings strictly decodes and validates schedule-buyer.v1.
func DecodeSettings(raw []byte) (Settings, error) {
	var s Settings
	if err := sdk.DecodeStrict(raw, &s); err != nil {
		return Settings{}, err
	}
	switch {
	case s.SchemaVersion != "1" || s.Farmhand != Name || s.Rulebook != Rulebook:
		return Settings{}, fmt.Errorf("need schemaVersion 1, farmhand %s, rulebook %s", Name, Rulebook)
	case s.ChainID == 0 || s.ChainID > 4294967295:
		return Settings{}, errors.New("chainId out of range")
	case !addressPattern.MatchString(s.Stable) || !addressPattern.MatchString(s.Asset) || s.Stable == s.Asset:
		return Settings{}, errors.New("stable and asset must be different lowercase 0x addresses")
	case s.AmountPerBuy == "0" || len(s.AmountPerBuy) > 31 || !amountPattern.MatchString(s.AmountPerBuy):
		return Settings{}, errors.New("amountPerBuy must be a positive decimal string")
	case s.CadenceHours < 6 || s.CadenceHours > 168:
		return Settings{}, errors.New("cadenceHours must be within 6 and 168")
	case s.StopAfter < 0 || s.StopAfter > 1000:
		return Settings{}, errors.New("stopAfter must be within 0 and 1000")
	}
	return s, nil
}

// Spec returns the registry entry.
func Spec() sdk.Spec {
	codes := []sdk.Code{sdk.CodeSourceStale, sdk.CodePriceStale, sdk.CodeCrossCheckSkipped}
	for c := range journal {
		codes = append(codes, c)
	}
	return sdk.Spec{
		Name: Name, Title: "Schedule Buyer", Version: Version, Rulebook: Rulebook,
		Settings: sdk.CodecFunc(SettingsSchema, DecodeSettings),
		Signals:  []sdk.SignalNeed{{Role: sdk.RoleCoinbaseTicker, PerAsset: true, Required: true}},
		Sells:    false,
		Roster:   false,
		Codes:    codes,
		Journal:  journal,
		Build: func(v any) (sdk.Parts, error) {
			s, ok := v.(Settings)
			if !ok {
				return sdk.Parts{}, errors.New("settings are not schedule-buyer.v1")
			}
			return sdk.Parts{
				Strategy: &Strategy{s: s},
				Guards: []sdk.Guard{
					guards.BookReadable{Code: CodeNoBook},
					guards.Cooldown{Side: sdk.ActionBuy, Every: time.Duration(s.CadenceHours) * time.Hour, Code: CodeNotDue},
				},
			}, nil
		},
	}
}

func init() { sdk.Register(Spec()) }

// Strategy is the schedule buyer.
type Strategy struct{ s Settings }

func (b *Strategy) Name() string    { return Name }
func (b *Strategy) Version() string { return Version }

// Decide buys when the cadence guard let the tick through, unless the stop count is reached or the vault price is
// out of line with the market.
func (b *Strategy) Decide(_ context.Context, snap sdk.Snapshot) (sdk.Intent, []sdk.Reason) {
	hold := func(r sdk.Reason) (sdk.Intent, []sdk.Reason) { return sdk.Hold(), []sdk.Reason{r} }
	if snap.ChainID != b.s.ChainID || !strings.EqualFold(snap.Stable.Address, b.s.Stable) ||
		!strings.EqualFold(snap.Asset.Token.Address, b.s.Asset) {
		return hold(sdk.R(CodeWrong))
	}
	if n := snap.Book.CountSince(snap.Asset.Token.Symbol, sdk.ActionBuy, time.Time{}); b.s.StopAfter > 0 && n >= b.s.StopAfter {
		return hold(sdk.R(CodeStopped, sdk.Count("count", int64(n))))
	}
	key := sdk.SignalKey(sdk.RoleCoinbaseTicker, snap.Asset.Market)
	ref, ok := sdk.FreshSignal[sdk.Price](snap, key)
	if !ok {
		return hold(sdk.R(sdk.CodeSourceStale, sdk.Name("source", key)))
	}
	// The reference check uses the vault's feed whenever the asset has a usable one. An asset with no usable feed and
	// its price check off has nothing to check the reference against; the runner's venue quote bounds the fill instead.
	var skipped []sdk.Reason
	if o := snap.Asset.Token.Oracle; o != nil && o.Usable && o.PriceE8 > 0 {
		if gap := sdk.GapBps(o.PriceE8, ref.Value.PriceE8); gap > MaxRefGapBps {
			return hold(sdk.R(CodeRefGap, sdk.Bps("gap", gap), sdk.Bps("limit", MaxRefGapBps)))
		}
	} else if snap.Asset.Token.OracleCheckDisabled {
		skipped = []sdk.Reason{sdk.R(sdk.CodeCrossCheckSkipped, sdk.Symbol("token", snap.Asset.Token.Symbol))}
	} else {
		return hold(sdk.R(sdk.CodePriceStale, sdk.Symbol("token", snap.Asset.Token.Symbol)))
	}
	amount, err := sdk.ParseUnits(b.s.AmountPerBuy, snap.Stable.Decimals)
	if err != nil {
		return hold(sdk.R(CodeWrong))
	}
	return sdk.Buy(snap.Asset.Token.Symbol, amount),
		append([]sdk.Reason{sdk.R(CodeDue, sdk.Seconds("every", time.Duration(b.s.CadenceHours)*time.Hour))}, skipped...)
}
