package strategy

import (
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// The model's situation labels. Each bucket follows the same band edges as the almanac point it describes, so the
// model and the almanac read the same cut-points. The labels are the closed sets in provider/situation.go.

// TrendLabel buckets T1's g (bps).
func TrendLabel(g int64) string {
	switch {
	case g <= -500:
		return "falling fast"
	case g <= -150:
		return "falling"
	case g < 150:
		return "flat"
	case g < 500:
		return "rising"
	default:
		return "rising fast"
	}
}

// StretchLabel buckets T2's s (bps).
func StretchLabel(s int64) string {
	switch {
	case s <= -600:
		return "well below"
	case s <= -200:
		return "below"
	case s < 200:
		return "near"
	case s < 600:
		return "above"
	default:
		return "well above"
	}
}

// DayMoveLabel buckets T4's r24 (bps).
func DayMoveLabel(r int64) string {
	switch {
	case r <= -400:
		return "big drop"
	case r <= -150:
		return "drop"
	case r < 150:
		return "flat"
	case r < 400:
		return "rise"
	default:
		return "big rise"
	}
}

// CrowdingLabel buckets T5's funding (hundredths of a bp); unknown stays unknown.
func CrowdingLabel(f8E2 *int64) string {
	if f8E2 == nil {
		return "unknown"
	}
	switch f := *f8E2; {
	case f <= -100:
		return "crowded short"
	case f < 250:
		return "neutral"
	case f < 500:
		return "busy"
	default:
		return "crowded long"
	}
}

// RefGapLabel buckets |X1/REF - 1| (bps). Above 150 R7 holds and the model is not asked.
func RefGapLabel(gap int64) string {
	if gap < 75 {
		return "in line"
	}
	return "drifting"
}

// ShareLabel buckets T3's share against the 40% target (bps).
func ShareLabel(share int64) string {
	switch d := share - 4000; {
	case d <= -1500:
		return "well under target"
	case d <= -500:
		return "under target"
	case d < 500:
		return "on target"
	case d < 1500:
		return "over target"
	default:
		return "well over target"
	}
}

// BandLabel places the share in the 20-60% band (R5).
func BandLabel(share int64) string {
	switch {
	case share >= 6000:
		return "at top"
	case share <= 2000:
		return "at bottom"
	default:
		return "inside"
	}
}

// LastTradeLabel describes the latest fill from the chain.
func LastTradeLabel(now time.Time, lastBuy, lastSell *time.Time) string {
	var last *time.Time
	side := ""
	if lastBuy != nil {
		last, side = lastBuy, "bought"
	}
	if lastSell != nil && (last == nil || lastSell.After(*last)) {
		last, side = lastSell, "sold"
	}
	if last == nil {
		return "none"
	}
	switch age := now.Sub(*last); {
	case age < 12*time.Hour:
		return side + " under 12h"
	case age < 48*time.Hour:
		return side + " 12-48h"
	default:
		return "over 48h"
	}
}

// SituationOf builds the model's bucket-only state from the guide-rule facts and almanac inputs. Weather must be
// known (R1 holds otherwise, and the model is not asked).
func SituationOf(f WxFacts, in AlmanacInputs) provider.Situation {
	return provider.Situation{
		Market: provider.MarketBuckets{
			Trend: TrendLabel(in.TrendBps), Vs7dAvg: StretchLabel(in.StretchBps), DayMove: DayMoveLabel(in.DayMoveBps),
			Weather: string(f.Weather), Crowding: CrowdingLabel(in.FundingE2), RefGap: RefGapLabel(f.FeedRefGap),
		},
		Position: provider.PositionBuckets{
			Share: ShareLabel(in.ShareBps), Band: BandLabel(in.ShareBps), LastTrade: LastTradeLabel(f.Now, f.LastBuyAt, f.LastSellAt),
		},
	}
}
