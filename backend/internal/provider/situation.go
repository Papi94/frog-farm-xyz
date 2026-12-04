package provider

import (
	"errors"
	"fmt"
	"unicode"
	"unicode/utf8"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
)

// MaxModelNotes bounds the owner's notes sent to a decision model, in characters.
const MaxModelNotes = 280

// Situation is a bucket-only market and position view. Every field is a label from a closed set, so the model sees
// no prices, times, addresses, permissions, scores, or news. Code computes the buckets; the labels are plain words
// because the model reads them.
type Situation struct {
	Market   MarketBuckets   `json:"situation"`
	Position PositionBuckets `json:"position"`
}

// MarketBuckets describes the market in labels.
type MarketBuckets struct {
	Trend    string `json:"trend"`
	Vs7dAvg  string `json:"vs_7d_avg"`
	DayMove  string `json:"day_move"`
	Weather  string `json:"weather"`
	Crowding string `json:"crowding"`
	RefGap   string `json:"ref_gap"`
}

// PositionBuckets describes the field in labels.
type PositionBuckets struct {
	Share     string `json:"share"`
	Band      string `json:"band"`
	LastTrade string `json:"last_trade"`
}

// Bucket labels. Unknown is allowed only where a missing input has a defined fail-closed meaning.
var (
	trendLabels     = labels("falling fast", "falling", "flat", "rising", "rising fast")
	vs7dLabels      = labels("well below", "below", "near", "above", "well above")
	dayMoveLabels   = labels("big drop", "drop", "flat", "rise", "big rise")
	weatherLabels   = labels("calm", "normal", "stormy")
	crowdingLabels  = labels("crowded short", "neutral", "busy", "crowded long", "unknown")
	refGapLabels    = labels("in line", "drifting")
	shareLabels     = labels("well under target", "under target", "on target", "over target", "well over target")
	bandLabels      = labels("inside", "at top", "at bottom")
	lastTradeLabels = labels("none", "bought under 12h", "bought 12-48h", "sold under 12h", "sold 12-48h", "over 48h")
)

func labels(vals ...string) map[string]bool {
	m := make(map[string]bool, len(vals))
	for _, v := range vals {
		m[v] = true
	}
	return m
}

// Validate checks every bucket against its closed set.
func (s Situation) Validate() error {
	checks := []struct {
		name, val string
		set       map[string]bool
	}{
		{"trend", s.Market.Trend, trendLabels},
		{"vs_7d_avg", s.Market.Vs7dAvg, vs7dLabels},
		{"day_move", s.Market.DayMove, dayMoveLabels},
		{"weather", s.Market.Weather, weatherLabels},
		{"crowding", s.Market.Crowding, crowdingLabels},
		{"ref_gap", s.Market.RefGap, refGapLabels},
		{"share", s.Position.Share, shareLabels},
		{"band", s.Position.Band, bandLabels},
		{"last_trade", s.Position.LastTrade, lastTradeLabels},
	}
	for _, c := range checks {
		if !c.set[c.val] {
			return fmt.Errorf("situation %s: unknown bucket %q", c.name, c.val)
		}
	}
	return nil
}

// ErrNotes marks owner notes that cannot be sent to a decision model.
var ErrNotes = errors.New("owner notes not allowed for the decision model")

// CheckModelNotes enforces the bound on owner notes sent to a model: at most MaxModelNotes characters of valid UTF-8,
// with no control, bidirectional-override, or zero-width characters that could hide text from the owner.
func CheckModelNotes(s string) error {
	if !utf8.ValidString(s) {
		return fmt.Errorf("%w: invalid UTF-8", ErrNotes)
	}
	if utf8.RuneCountInString(s) > MaxModelNotes {
		return fmt.Errorf("%w: longer than %d characters", ErrNotes, MaxModelNotes)
	}
	for _, r := range s {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Co, r) {
			return fmt.Errorf("%w: hidden or control character U+%04X", ErrNotes, r)
		}
	}
	return nil
}

// AllowedOptions returns the options to offer, always in the order hold, buy, sell. Empty means all three. It rejects
// unknown choices, duplicates, and sets without hold.
func AllowedOptions(in []decision.Choice) ([]decision.Choice, error) {
	all := []decision.Choice{decision.ChoiceHold, decision.ChoiceBuy, decision.ChoiceSell}
	if len(in) == 0 {
		return all, nil
	}
	seen := map[decision.Choice]bool{}
	for _, c := range in {
		if !c.Valid() || seen[c] {
			return nil, fmt.Errorf("invalid allowed set %v", in)
		}
		seen[c] = true
	}
	if !seen[decision.ChoiceHold] {
		return nil, errors.New("allowed set must contain hold")
	}
	out := make([]decision.Choice, 0, len(seen))
	for _, c := range all {
		if seen[c] {
			out = append(out, c)
		}
	}
	return out, nil
}
