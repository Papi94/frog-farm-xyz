package rangeorder

import (
	"encoding/json"
	"errors"
	"math/big"
	"regexp"
	"strconv"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// Signed report payloads for range orders, built only from typed fields. Every payload is checked with
// report.ValidatePayload before it is returned, so a payload that would fail the schema is never signed.

type rpAnchor struct {
	Src     string `json:"src"`
	PriceE8 string `json:"priceE8"`
}

type rpOracle struct {
	Feed    string `json:"feed"`
	RoundID string `json:"roundId"`
	PriceE8 string `json:"priceE8"`
}

type rpRef struct {
	PriceE8 string `json:"priceE8"`
	AgeS    int64  `json:"ageS"`
}

type orderPlacedV1 struct {
	SchemaVersion    string      `json:"schemaVersion"`
	TxHash           string      `json:"txHash"`
	PositionID       string      `json:"positionId"`
	DecisionSequence string      `json:"decisionSequence"`
	Side             string      `json:"side"`
	Venue            string      `json:"venue"`
	PoolID           string      `json:"poolId"`
	FeePips          uint32      `json:"feePips"`
	TickLower        int32       `json:"tickLower"`
	TickUpper        int32       `json:"tickUpper"`
	BandLowE8        string      `json:"bandLowE8"`
	BandHighE8       string      `json:"bandHighE8"`
	Anchor           rpAnchor    `json:"anchor"`
	Oracle           rpOracle    `json:"oracle"`
	Ref              rpRef       `json:"ref"`
	PoolGapBps       int64       `json:"poolGapBps"`
	NearOffsetBps    int64       `json:"nearOffsetBps"`
	WidthBps         int64       `json:"widthBps"`
	AmountIn         string      `json:"amountIn"`
	NotionalE6       string      `json:"notionalE6"`
	TTLS             int64       `json:"ttlS"`
	CancelAt         int64       `json:"cancelAt"`
	GasEstE6         string      `json:"gasEstE6"`
	ParamsHash       string      `json:"paramsHash"`
	Rules            []RuleCheck `json:"rules"`
}

type orderFilledV1 struct {
	SchemaVersion   string `json:"schemaVersion"`
	TxHash          string `json:"txHash"`
	PositionID      string `json:"positionId"`
	FillBps         uint16 `json:"fillBps"`
	CrossedAtBlock  string `json:"crossedAtBlock"`
	DetectedAtBlock string `json:"detectedAtBlock"`
	ClosedAtBlock   string `json:"closedAtBlock"`
	LatencyS        int64  `json:"latencyS"`
	ClosedBy        string `json:"closedBy"`
	AvgFillE8       string `json:"avgFillE8,omitempty"`
	Recrossed       bool   `json:"recrossed"`
	SLAMet          bool   `json:"slaMet"`
}

type orderCancelledV1 struct {
	SchemaVersion string `json:"schemaVersion"`
	TxHash        string `json:"txHash"`
	PositionID    string `json:"positionId"`
	Reason        string `json:"reason"`
	DecidedBy     string `json:"decidedBy,omitempty"`
	FillBps       uint16 `json:"fillBps"`
	ClosedBy      string `json:"closedBy"`
}

type feesCollectedV1 struct {
	SchemaVersion string `json:"schemaVersion"`
	TxHash        string `json:"txHash"`
	PositionID    string `json:"positionId"`
	AssetFees     string `json:"assetFees"`
	QuoteFees     string `json:"quoteFees"`
	FeesE6        string `json:"feesE6,omitempty"`
	During        string `json:"during"`
}

// ErrNoReport means the event has no signed report kind: dry runs, holds, failed opens, and in-band or crossed
// updates are journalled but not signed as range-order reports.
var ErrNoReport = errors.New("event has no range-order report")

var decidedByRe = regexp.MustCompile(`^[A-Z][A-Z0-9]{0,15}$`)

func hexLower(h common.Hash) string { return h.Hex() }

func dec(b *big.Int) string {
	if b == nil {
		return "0"
	}
	return b.String()
}

// ReportPayload returns the signed-report kind and payload bytes for an event. gc gives the token decimals for the
// average fill price; collectWithin is the SLA (Q6).
func ReportPayload(e Event, gc GrantConfig, collectWithin time.Duration) (string, []byte, error) {
	if e.DryRun || e.TxHash == (common.Hash{}) || e.Order.PositionID == nil {
		return "", nil, ErrNoReport
	}
	o := e.Order
	var (
		kind string
		v    any
	)
	switch e.Kind {
	case EventPlaced:
		p := e.Plan
		if p == nil || p.OracleRoundID == nil || p.DecisionSequence == 0 {
			return "", nil, ErrNoReport
		}
		kind = report.KindOrderPlaced
		v = orderPlacedV1{
			SchemaVersion: "1", TxHash: hexLower(e.TxHash), PositionID: o.PositionID.String(),
			DecisionSequence: strconv.FormatUint(p.DecisionSequence, 10), Side: p.Side.String(), Venue: p.Venue.String(),
			PoolID: hexLower(p.PoolID), FeePips: p.FeePips, TickLower: p.TickLower, TickUpper: p.TickUpper,
			BandLowE8: dec(p.BandLowE8), BandHighE8: dec(p.BandHighE8),
			Anchor:     rpAnchor{Src: p.Anchor.Src, PriceE8: dec(p.Anchor.PriceE8)},
			Oracle:     rpOracle{Feed: p.OracleFeed.Hex(), RoundID: dec(p.OracleRoundID), PriceE8: dec(p.OraclePriceE8)},
			Ref:        rpRef{PriceE8: dec(p.RefPriceE8), AgeS: p.RefAgeS},
			PoolGapBps: p.PoolGapBps, NearOffsetBps: p.NearOffsetBps, WidthBps: p.WidthBps,
			AmountIn: dec(p.AmountIn), NotionalE6: dec(p.NotionalE6), TTLS: int64(p.TTL / time.Second),
			CancelAt: p.CancelAt.Unix(), GasEstE6: dec(p.GasEstE6), ParamsHash: hexLower(p.ParamsHash), Rules: p.Rules,
		}
	case EventFees:
		kind = report.KindFeesCollected
		// Only this transaction's fees: an order's earlier collects were reported with their own transactions.
		if e.AssetFees == nil && e.QuoteFees == nil {
			return "", nil, ErrNoReport
		}
		v = feesCollectedV1{SchemaVersion: "1", TxHash: hexLower(e.TxHash), PositionID: o.PositionID.String(),
			AssetFees: dec(e.AssetFees), QuoteFees: dec(e.QuoteFees), During: e.During}
	case EventFilled, EventReversed, EventUnwound, EventCancelled, EventOwnerClosed:
		if (e.Kind == EventFilled || e.Kind == EventReversed || e.Kind == EventUnwound) && o.SeenCrossed &&
			(o.FillBps >= 10_000 || e.Kind == EventReversed) {
			kind = report.KindOrderFilled
			v = filledPayload(e, gc, collectWithin)
			break
		}
		kind = report.KindOrderCancelled
		v = cancelledPayload(e)
	default:
		return "", nil, ErrNoReport
	}
	b, err := json.Marshal(v)
	if err != nil {
		return "", nil, err
	}
	if err := report.ValidatePayload(kind, b); err != nil {
		return "", nil, err
	}
	return kind, b, nil
}

func filledPayload(e Event, gc GrantConfig, collectWithin time.Duration) orderFilledV1 {
	o := e.Order
	detected := o.CrossedAtBlock
	if detected == 0 {
		detected = o.ClosedBlock
	}
	crossed := detected
	if o.LastUncrossedBlock > 0 && o.LastUncrossedBlock < detected {
		crossed = o.LastUncrossedBlock + 1
	}
	latency := int64(0)
	if !o.CrossedAt.IsZero() && o.ClosedAt.After(o.CrossedAt) {
		latency = int64(o.ClosedAt.Sub(o.CrossedAt) / time.Second)
	}
	p := orderFilledV1{
		SchemaVersion: "1", TxHash: hexLower(e.TxHash), PositionID: o.PositionID.String(), FillBps: o.FillBps,
		CrossedAtBlock: strconv.FormatUint(crossed, 10), DetectedAtBlock: strconv.FormatUint(detected, 10),
		ClosedAtBlock: strconv.FormatUint(o.ClosedBlock, 10), LatencyS: latency, ClosedBy: o.ClosedBy,
		Recrossed: e.Kind == EventReversed,
		SLAMet:    !o.SLABreached && time.Duration(latency)*time.Second <= collectWithin && e.Kind != EventReversed,
	}
	if avg := AvgFillE8(o, gc.AssetDecimals, gc.QuoteDecimals); avg != nil {
		p.AvgFillE8 = avg.String()
	}
	return p
}

func cancelledPayload(e Event) orderCancelledV1 {
	o := e.Order
	reason, by := o.CloseReason, o.CloseBy
	switch {
	case o.ClosedBy == "owner":
		reason, by = "owner", ""
	case e.Kind == EventUnwound:
		reason, by = "keeper-unwind", ""
	case reason == "":
		reason = "restart"
	}
	if !decidedByRe.MatchString(by) {
		by = ""
	}
	return orderCancelledV1{SchemaVersion: "1", TxHash: hexLower(e.TxHash), PositionID: o.PositionID.String(),
		Reason: reason, DecidedBy: by, FillBps: o.FillBps, ClosedBy: o.ClosedBy}
}

// AvgFillE8 is the average fill price in quote per asset, scaled by 1e8, from the deposit and the principal the
// close returned. It is nil when nothing filled.
func AvgFillE8(o Order, assetDecimals, quoteDecimals uint8) *big.Int {
	if o.AmountIn == nil || o.AssetOut == nil || o.QuoteOut == nil {
		return nil
	}
	var quote, asset *big.Int
	if o.Side == SideBuy {
		quote, asset = new(big.Int).Sub(o.AmountIn, o.QuoteOut), o.AssetOut
	} else {
		quote, asset = o.QuoteOut, new(big.Int).Sub(o.AmountIn, o.AssetOut)
	}
	if quote.Sign() <= 0 || asset.Sign() <= 0 {
		return nil
	}
	v := new(big.Int).Mul(quote, big.NewInt(E8))
	v.Mul(v, pow10(assetDecimals))
	v.Quo(v, new(big.Int).Mul(asset, pow10(quoteDecimals)))
	if v.Sign() <= 0 {
		return nil
	}
	return v
}
