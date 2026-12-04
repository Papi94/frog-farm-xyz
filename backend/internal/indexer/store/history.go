package store

// The vault value history (PLAN 2.7, B5): GET /v1/vaults/{vault}/history. Points come from money.Series on an even
// time grid; markers are the vault's deposits, withdrawals, plan trades, hires and stops in the range, each with the
// numbers the UI needs to say it and no words.

import (
	"context"
	"errors"
	"sort"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/money"
)

// History ranges and their lengths in seconds. RangeAll starts at the vault's creation.
const (
	Range24h = "24h"
	Range7d  = "7d"
	Range30d = "30d"
	RangeAll = "all"
)

var rangeSeconds = map[string]uint64{Range24h: 86400, Range7d: 7 * 86400, Range30d: 30 * 86400, RangeAll: 0}

// ValidRange reports whether r is a history range.
func ValidRange(r string) bool {
	_, ok := rangeSeconds[r]
	return ok
}

// History limits from history.v1.
const (
	maxHistoryMarkers = 500
	maxHistoryFeeds   = 32
)

// Marker kinds.
const (
	MarkerDeposit  = "deposit"
	MarkerWithdraw = "withdraw"
	MarkerBuy      = "buy"
	MarkerSell     = "sell"
	MarkerHire     = "hire"
	MarkerStop     = "stop"
)

// History is history.v1.
type History struct {
	ChainID  uint64          `json:"chainId"`
	Vault    string          `json:"vault"`
	Range    string          `json:"range"`
	FromTime string          `json:"fromTime"`
	ToTime   string          `json:"toTime"`
	Feeds    []HistoryFeed   `json:"feeds"`
	Points   []money.Point   `json:"points"`
	Markers  []HistoryMarker `json:"markers"`
	// PartialReasons are money.Series' codes for the partial points, sorted. history.v1 has no member for them yet,
	// so they are not served.
	PartialReasons []string `json:"-"`
}

// HistoryFeed is a priced token's feed.
type HistoryFeed struct {
	Token        string `json:"token"`
	Symbol       string `json:"symbol"`
	Feed         string `json:"feed"`
	MaxStaleness uint64 `json:"maxStaleness"`
}

// HistoryMarker is one event on the chart. Deposit and withdraw markers carry token, amountRaw, priceE8 and roundId
// (the token's round at the flow); buy and sell markers carry the trade and the asset's round; hire markers carry
// the Farmhand. VaultValueUsdE6 is the vault's value right after the event, null when it cannot be priced.
type HistoryMarker struct {
	T               string  `json:"t"`
	Kind            string  `json:"kind"`
	TxHash          string  `json:"txHash"`
	Block           uint64  `json:"block"`
	VaultValueUsdE6 *string `json:"vaultValueUsdE6"`
	Farmhand        *string `json:"farmhand,omitempty"`
	GrantID         string  `json:"grantId,omitempty"`
	Token           string  `json:"token,omitempty"`
	AmountRaw       string  `json:"amountRaw,omitempty"`
	TokenIn         string  `json:"tokenIn,omitempty"`
	TokenOut        string  `json:"tokenOut,omitempty"`
	AmountIn        string  `json:"amountIn,omitempty"`
	AmountOut       string  `json:"amountOut,omitempty"`
	PriceE8         string  `json:"priceE8,omitempty"`
	RoundID         string  `json:"roundId,omitempty"`

	t        uint64
	logIndex uint
}

// HistoryTimes is the point grid from from to to inclusive: at most money.MaxPoints strictly increasing times,
// evenly spaced by ceil((to − from) / (MaxPoints − 1)) seconds from from, and always ending at to.
func HistoryTimes(from, to uint64) []uint64 {
	if to <= from {
		return []uint64{to}
	}
	span := to - from
	step := (span + money.MaxPoints - 2) / (money.MaxPoints - 1)
	var out []uint64
	for t := from; t < to; t += step {
		out = append(out, t)
	}
	return append(out, to)
}

// History returns the vault's history.v1 over rng ending at the indexed head's block time (now when it cannot be
// read). It returns false for an unknown vault.
func (s *Store) History(ctx context.Context, vault common.Address, rng string, now uint64, cfg SummaryConfig) (History, bool, error) {
	span, ok := rangeSeconds[rng]
	if !ok {
		return History{}, true, errors.New("store: unknown history range")
	}
	// One snapshot for points, plans, and markers. History reads no balances, so it never calls the balance reader.
	sn, ok := s.snapshot(vault, now)
	if !ok {
		return History{}, false, nil
	}
	hd := readHead(ctx, sn, cfg, now, nil)
	to := hd.time
	from := sn.vault.CreatedAt
	if span > 0 && to > span && to-span > from {
		from = to - span
	}
	from = min(from, to)
	in := sn.moneyInput(to, nil, money.Native{})
	// money.Series marks the points itself: stale or missing prices, unpriced flows, a negative replayed balance,
	// an unpriceable shadow, and the store's history-incomplete and token-meta-missing, which mark every point.
	points, reasons, err := money.Series(in, HistoryTimes(from, to))
	if err != nil {
		return History{}, true, err
	}
	out := History{ChainID: sn.chainID, Vault: lowerAddr(vault), Range: rng, FromTime: u64s(from), ToTime: u64s(to),
		Feeds: []HistoryFeed{}, Points: points, Markers: []HistoryMarker{}, PartialReasons: reasons}
	for _, t := range in.Tokens {
		if t.Feed != nil && t.MaxStaleness > 0 && len(out.Feeds) < maxHistoryFeeds {
			out.Feeds = append(out.Feeds, HistoryFeed{Token: lowerAddr(t.Address), Symbol: t.Symbol, Feed: lowerAddr(*t.Feed),
				MaxStaleness: t.MaxStaleness})
		}
	}
	markers, err := markers(sn, in, from, to)
	if err != nil {
		return History{}, true, err
	}
	out.Markers = markers
	return out, true, nil
}

// markers lists the events in [from, to] in chain order, the newest maxHistoryMarkers of them, each valued with
// money.Series at its block time.
func markers(sn *summarySnap, in money.Input, from, to uint64) ([]HistoryMarker, error) {
	pb, err := money.NewPriceBook(in.Rounds)
	if err != nil {
		return nil, err
	}
	toks := map[common.Address]money.Token{}
	for _, t := range in.Tokens {
		toks[t.Address] = t
	}
	priceAt := func(token common.Address, t uint64) (money.Price, bool) {
		tok, ok := toks[token]
		if !ok {
			return money.Price{}, false
		}
		p := pb.At(tok, t)
		return p, p.Status != money.StatusMissing
	}
	inRange := func(t uint64) bool { return t >= from && t <= to }
	out := []HistoryMarker{}

	flows, err := money.Cashflows(in.Vault, in.Transfers, in.Events)
	if err != nil {
		return nil, err
	}
	for _, c := range flows {
		t := uint64(c.Time)
		if !inRange(t) {
			continue
		}
		// A flow without any round cannot carry the priceE8 and roundId its marker requires; the points already
		// show it as flow-unpriced.
		p, ok := priceAt(c.TokenAddress(), t)
		if !ok {
			continue
		}
		kind := MarkerDeposit
		if c.Kind == money.KindWithdraw {
			kind = MarkerWithdraw
		}
		out = append(out, HistoryMarker{t: t, T: u64s(t), Kind: kind, TxHash: c.TxHash, Block: c.Block, Token: c.Token,
			AmountRaw: c.AmountRaw, PriceE8: p.E8.String(), RoundID: p.RoundID, logIndex: c.LogIndex})
	}

	plans := sn.plans(nil)
	all := append([]Plan{}, plans.Previous...)
	if plans.Current != nil {
		all = append(all, *plans.Current)
	}
	hires := map[common.Hash]bool{}
	planOf := map[string]*Plan{}
	for i := range all {
		p := &all[i]
		hires[p.PlanID] = true
		for _, g := range p.Grants {
			planOf[g.GrantID] = p
		}
		if inRange(p.HiredAt) {
			out = append(out, HistoryMarker{t: p.HiredAt, T: u64s(p.HiredAt), Kind: MarkerHire, TxHash: lowerHex(p.PlanID[:]),
				Block: p.HiredBlock, Farmhand: strOrNil(p.Farmhand), logIndex: sn.hireLog[p.PlanID]})
		}
	}
	// One stop marker per revoking transaction that is not a hire (a Replace revokes inside the new hire).
	stops := map[common.Hash]bool{}
	for i := range all {
		for _, g := range all[i].Grants {
			full := sn.grants[g.GrantID]
			if !full.Revoked || full.RevokedTx == nil || hires[*full.RevokedTx] || stops[*full.RevokedTx] || !inRange(full.RevokedAt) {
				continue
			}
			stops[*full.RevokedTx] = true
			out = append(out, HistoryMarker{t: full.RevokedAt, T: u64s(full.RevokedAt), Kind: MarkerStop, TxHash: lowerHex(full.RevokedTx[:]),
				Block: full.RevokedBlock, Farmhand: strOrNil(all[i].Farmhand), logIndex: sn.revokeLog[*full.RevokedTx]})
		}
	}
	for _, e := range in.Events {
		if e.Kind != money.EventExecuted || !inRange(uint64(e.Time)) {
			continue
		}
		p := planOf[e.GrantID]
		if p == nil || p.Stable == nil {
			continue
		}
		kind, asset := "", common.Address{}
		switch {
		case *e.TokenIn == *p.Stable && *e.TokenOut != *p.Stable:
			kind, asset = MarkerBuy, *e.TokenOut
		case *e.TokenOut == *p.Stable && *e.TokenIn != *p.Stable:
			kind, asset = MarkerSell, *e.TokenIn
		default:
			continue
		}
		pr, ok := priceAt(asset, uint64(e.Time))
		if !ok {
			continue
		}
		out = append(out, HistoryMarker{t: uint64(e.Time), T: u64s(uint64(e.Time)), Kind: kind, TxHash: lowerHex(e.TxHash[:]), Block: e.Block,
			Farmhand: strOrNil(p.Farmhand), GrantID: e.GrantID, TokenIn: lowerAddr(*e.TokenIn), TokenOut: lowerAddr(*e.TokenOut),
			AmountIn: e.AmountIn, AmountOut: e.AmountOut, PriceE8: pr.E8.String(), RoundID: pr.RoundID, logIndex: e.LogIndex})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Block != out[j].Block {
			return out[i].Block < out[j].Block
		}
		return out[i].logIndex < out[j].logIndex
	})
	if len(out) > maxHistoryMarkers {
		out = out[len(out)-maxHistoryMarkers:]
	}
	return out, valueMarkers(in, out)
}

// valueMarkers sets each marker's vault value from money.Series at its time, in chunks of money.MaxPoints distinct
// times.
func valueMarkers(in money.Input, ms []HistoryMarker) error {
	var times []uint64
	seen := map[uint64]bool{}
	for _, m := range ms {
		if !seen[m.t] {
			seen[m.t] = true
			times = append(times, m.t)
		}
	}
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	value := map[uint64]*string{}
	for len(times) > 0 {
		n := min(len(times), money.MaxPoints)
		pts, _, err := money.Series(in, times[:n])
		if err != nil {
			return err
		}
		for _, p := range pts {
			value[uint64(p.T)] = p.VaultValueUsdE6
		}
		times = times[n:]
	}
	for i := range ms {
		ms[i].VaultValueUsdE6 = value[ms[i].t]
	}
	return nil
}
