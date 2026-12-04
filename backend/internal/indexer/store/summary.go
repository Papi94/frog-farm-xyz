package store

// The vault summary (PLAN 2.7, B5): GET /v1/vaults/{vault}/summary. It composes three reads that already exist:
//
//   - the plan state machine (Plans, plan.go): the current plan and the earlier ones;
//   - the money facts (MoneyInput, money.go) and the pure money math (money.Summarize);
//   - the plan's own book: costbasis.Compute and costbasis.Evaluate over the plan grants' fills (Fills, fills.go),
//     exactly as GET /v1/vaults/{vault}/fills serves them, so the browser can recompute every book number.
//
// Nothing here is prose. Every amount is a decimal string of an exact integer; codes come from fixed sets.

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"slices"
	"sort"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/money"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// ReasonNativeUnread is a partial pricing reason: the vault's native balance could not be read, so
// nativeExcluded.balanceRaw is 0 for want of a number.
const ReasonNativeUnread = "native-unread"

// Summary limits from summary.v1.
const (
	maxPreviousPlans = 64
	maxOverlapPlans  = 16
	maxPlanAssets    = 16
	maxPlanGrants    = 32
)

// SummaryConfig is what the summary and history reads need besides the store: chain facts from configuration and
// the chain reads at the indexed head that are not in the log.
type SummaryConfig struct {
	Testnet bool
	// ChainNote is a chain-level catalog code (catalog.json plan group chain), or "" for none.
	ChainNote string
	// NativeSymbol names the native coin in money.nativeExcluded. "" means HBAR on Hedera and ETH elsewhere.
	NativeSymbol string
	// BlockTime returns a block's timestamp. When it is nil or fails, the caller's clock stands in.
	BlockTime func(ctx context.Context, block uint64) (uint64, error)
	// Balances returns balanceOf(vault) for tokens and the vault's native balance at block. When it is nil or fails,
	// the replayed balances stand in (balance-unread) and the native balance is unread (native-unread).
	Balances func(ctx context.Context, vault common.Address, tokens []common.Address, block uint64) (map[common.Address]*big.Int, *big.Int, error)
}

// BlockTime is a block and its time, summary.v1 blockTime.
type BlockTime struct {
	Block uint64 `json:"block"`
	Time  string `json:"time"`
}

// Summary is summary.v1.
type Summary struct {
	ChainID       uint64            `json:"chainId"`
	Testnet       bool              `json:"testnet"`
	Vault         string            `json:"vault"`
	Owner         string            `json:"owner"`
	AsOf          BlockTime         `json:"asOf"`
	ChainNote     *string           `json:"chainNote"`
	Money         money.Money       `json:"money"`
	Plan          *SummaryPlan      `json:"plan"`
	PreviousPlans []SummaryPrevious `json:"previousPlans"`
	Overlap       *SummaryOverlap   `json:"overlap"`
}

// SummaryPlan is summary.v1 plan.
type SummaryPlan struct {
	PlanID   string  `json:"planId"`
	Kind     string  `json:"kind"`
	Farmhand *string `json:"farmhand"`
	Operator string  `json:"operator"`
	// SettingsStatus is verified, missing, or invalid for a hosted plan, and null for BYO. SettingsInvalidCode is the
	// settings verifier's code when invalid. Farmhand and Settings are set only when verified.
	SettingsStatus      *string           `json:"settingsStatus"`
	SettingsInvalidCode *string           `json:"settingsInvalidCode"`
	Settings            *SummarySettings  `json:"settings"`
	HiredAt             BlockTime         `json:"hiredAt"`
	State               string            `json:"state"`
	Activity            *string           `json:"activity"`
	EndReason           *string           `json:"endReason"`
	EndsAt              *string           `json:"endsAt"`
	Liveness            HeartbeatLiveness `json:"liveness"`
	Latest              *SummaryLatest    `json:"latest"`
	Grants              []SummaryGrant    `json:"grants"`
	Assets              []SummaryAsset    `json:"assets"`
}

// SummarySettings is the plan's verified settings: the schema id, the settingsHash, and the exit (Trench Digger) or
// onPark (Weathervane v2) echoed verbatim.
type SummarySettings struct {
	Schema string        `json:"schema"`
	Hash   string        `json:"hash"`
	Exit   *SettingsExit `json:"exit,omitempty"`
	OnPark string        `json:"onPark,omitempty"`
}

// SettingsExit is trench-digger.v2 exit (PLAN D4).
type SettingsExit struct {
	Mode         string `json:"mode"`
	UpPct        *int64 `json:"upPct,omitempty"`
	SellSharePct *int64 `json:"sellSharePct,omitempty"`
	After        string `json:"after,omitempty"`
}

// SummaryLatest is the newest v2 report that drives the plan state.
type SummaryLatest struct {
	GrantID    string `json:"grantId"`
	Sequence   string `json:"sequence"`
	ReasonCode string `json:"reasonCode"`
}

// SummaryGrant is one plan grant with its fixed-window use now.
type SummaryGrant struct {
	GrantID              string        `json:"grantId"`
	Role                 string        `json:"role"`
	TokenIn              string        `json:"tokenIn"`
	TokenOut             string        `json:"tokenOut"`
	MaxAmountPerTradeRaw string        `json:"maxAmountPerTradeRaw"`
	TotalBudgetRaw       string        `json:"totalBudgetRaw"`
	SpentRaw             string        `json:"spentRaw"`
	Expiry               string        `json:"expiry"`
	Revoked              bool          `json:"revoked"`
	Window               SummaryWindow `json:"window"`
}

// SummaryWindow is a grant's rate window: its limit, its length, the executions counted in the window open now, and
// when that window ends (null when none is open). It replays FrogVault._consumeExecution over the grant's fills.
type SummaryWindow struct {
	Max      uint32  `json:"max"`
	Seconds  uint32  `json:"seconds"`
	UsedNow  uint32  `json:"usedNow"`
	ResetsAt *string `json:"resetsAt"`
}

// TokenRef is a token with its symbol and decimals.
type TokenRef struct {
	Address  string `json:"address"`
	Symbol   string `json:"symbol"`
	Decimals uint8  `json:"decimals"`
}

// SummaryAsset is one asset the plan trades against its stable.
type SummaryAsset struct {
	Asset      TokenRef           `json:"asset"`
	Stable     TokenRef           `json:"stable"`
	Book       *SummaryBook       `json:"book"`
	TakeProfit *SummaryTakeProfit `json:"takeProfit"`
	Price      *SummaryPrice      `json:"price"`
}

// SummaryBook is the plan's own position in one asset: costbasis.Compute and costbasis.Evaluate over the plan
// grants' fills of that asset, plus the oversell-safe result since hire (money.PlanResult).
type SummaryBook struct {
	Fills       int    `json:"fills"`
	Fingerprint string `json:"fingerprint"`
	Units       string `json:"units"`
	Cost        string `json:"cost"`
	Bought      string `json:"bought"`
	Sold        string `json:"sold"`
	Realized    string `json:"realized"`
	// AvgCostE8, BasisE8 and UpBps are null on an oversold book; AvgCostE8 and UpBps also with no position.
	AvgCostE8            *string `json:"avgCostE8"`
	BasisE8              *string `json:"basisE8"`
	ValueE8              *string `json:"valueE8"`
	UpBps                *string `json:"upBps"`
	ResultSinceHireUsdE6 string  `json:"resultSinceHireUsdE6"`
	VaultHoldsRaw        string  `json:"vaultHoldsRaw"`
	Oversell             bool    `json:"oversell"`
}

// SummaryTakeProfit is the take-profit line of a Trench Digger takeProfit plan.
type SummaryTakeProfit struct {
	UpPct         int64  `json:"upPct"`
	TargetBps     string `json:"targetBps"`
	Reached       bool   `json:"reached"`
	SellAmountRaw string `json:"sellAmountRaw"`
	Finished      bool   `json:"finished"`
}

// SummaryPrice is the asset's and the stable's Chainlink round at asOf.time; RoundID and UpdatedAt are the asset's.
type SummaryPrice struct {
	AssetE8   string `json:"assetE8"`
	StableE8  string `json:"stableE8"`
	RoundID   string `json:"roundId"`
	UpdatedAt string `json:"updatedAt"`
}

// SummaryPrevious is one earlier plan.
type SummaryPrevious struct {
	PlanID               string    `json:"planId"`
	Kind                 string    `json:"kind"`
	Farmhand             *string   `json:"farmhand"`
	SettingsStatus       *string   `json:"settingsStatus"`
	HiredAt              BlockTime `json:"hiredAt"`
	EndedAt              BlockTime `json:"endedAt"`
	EndReason            string    `json:"endReason"`
	ResultSinceHireUsdE6 *string   `json:"resultSinceHireUsdE6"`
}

// SummaryOverlap lists every live plan of a legacy vault with stacked plans.
type SummaryOverlap struct {
	Plans []OverlapPlan `json:"plans"`
}

// OverlapPlan is one live plan in an overlap.
type OverlapPlan struct {
	PlanID         string   `json:"planId"`
	Kind           string   `json:"kind"`
	Farmhand       *string  `json:"farmhand"`
	SettingsStatus *string  `json:"settingsStatus"`
	Operator       string   `json:"operator"`
	Grants         []string `json:"grants"`
}

// settingsStatusOf is a plan's settingsStatus: B3's status for a hosted plan, null for BYO.
func settingsStatusOf(p *Plan) *string {
	if p.Kind != PlanHosted || p.SettingsStatus == "" {
		return nil
	}
	s := p.SettingsStatus
	return &s
}

// summarySnap is what the summary and history copy from the store under one read lock.
type summarySnap struct {
	chainID   uint64
	vault     Vault
	cursor    uint64
	hasCursor bool
	// tokens are the vault's TokenSet tokens, then its grants' tokens, without duplicates.
	tokens []common.Address
	grants map[string]Grant
	execs  map[string][]Execution
	// settings are the valid settings records.
	settings []settings.Record
	meta     map[common.Address]TokenMeta
	priced   map[common.Address]PricedToken
}

func (s *Store) snapshot(addr common.Address) (*summarySnap, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return nil, false
	}
	sn := &summarySnap{chainID: s.meta.ChainID, vault: v.Vault, grants: map[string]Grant{}, execs: map[string][]Execution{},
		meta: map[common.Address]TokenMeta{}, priced: map[common.Address]PricedToken{}}
	if s.st.cursor != nil {
		sn.cursor, sn.hasCursor = s.st.cursor.Block, true
	}
	seen := map[common.Address]bool{}
	add := func(a common.Address) {
		if a != (common.Address{}) && !seen[a] {
			seen[a] = true
			sn.tokens = append(sn.tokens, a)
		}
	}
	for _, t := range v.tokenOrder {
		add(t)
	}
	for _, id := range v.grantOrder {
		g := v.grants[id]
		sn.grants[id] = g.Grant
		add(g.TokenIn)
		add(g.TokenOut)
	}
	for _, e := range v.executions {
		sn.execs[e.GrantID] = append(sn.execs[e.GrantID], e)
	}
	for _, rec := range v.settings.history {
		if rec.Status == settings.StatusValid && rec.SettingsHash != nil {
			sn.settings = append(sn.settings, rec)
		}
	}
	for a, m := range s.st.money.meta {
		sn.meta[a] = m
	}
	for a, p := range s.st.money.priced {
		sn.priced[a] = p
	}
	return sn, true
}

// token is a token's money metadata: its symbol, decimals, and feed. It is false without readable metadata.
func (sn *summarySnap) token(a common.Address) (money.Token, bool) {
	m, ok := sn.meta[a]
	if !ok || m.Status != MetaOK {
		return money.Token{}, false
	}
	t := money.Token{Address: a, Symbol: m.Symbol, Decimals: m.Decimals}
	if p, ok := sn.priced[a]; ok {
		feed := p.Feed
		t.Feed, t.MaxStaleness = &feed, p.MaxStaleness
	}
	return t, true
}

func tokenRef(t money.Token) TokenRef {
	return TokenRef{Address: lowerAddr(t.Address), Symbol: t.Symbol, Decimals: t.Decimals}
}

// priceBook indexes the cached rounds of every priced feed.
func (s *Store) priceBook(sn *summarySnap) (*money.PriceBook, error) {
	feeds := map[common.Address]bool{}
	for _, p := range sn.priced {
		feeds[p.Feed] = true
	}
	list := make([]common.Address, 0, len(feeds))
	for f := range feeds {
		list = append(list, f)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Cmp(list[j]) < 0 })
	var rounds []money.Round
	for _, f := range list {
		rounds = append(rounds, s.Rounds(f)...)
	}
	return money.NewPriceBook(rounds)
}

// head is the indexed head as the summary sees it.
type head struct {
	block    uint64
	time     uint64
	balances map[common.Address]*big.Int
	native   *big.Int
}

// readHead reads the head block's time and, with balances, the vault's balances there. Failures fall back as
// SummaryConfig describes.
func readHead(ctx context.Context, sn *summarySnap, cfg SummaryConfig, now uint64, balances bool) head {
	h := head{block: sn.cursor, time: now}
	if !sn.hasCursor {
		return h
	}
	if cfg.BlockTime != nil {
		if t, err := cfg.BlockTime(ctx, sn.cursor); err == nil && t > 0 {
			h.time = t
		}
	}
	if balances && cfg.Balances != nil {
		if b, n, err := cfg.Balances(ctx, sn.vault.Address, sn.tokens, sn.cursor); err == nil {
			h.balances, h.native = b, n
		}
	}
	return h
}

func nativeSymbol(cfg SummaryConfig, chainID uint64) string {
	switch {
	case cfg.NativeSymbol != "":
		return cfg.NativeSymbol
	case settings.IsHedera(chainID):
		return "HBAR"
	}
	return "ETH"
}

// Summary returns the vault's summary.v1 at now (unix seconds, the plan state's clock). Money is valued at the
// indexed head's block time. It returns false for an unknown vault.
func (s *Store) Summary(ctx context.Context, vault common.Address, now uint64, cfg SummaryConfig) (Summary, bool, error) {
	sn, ok := s.snapshot(vault)
	if !ok {
		return Summary{}, false, nil
	}
	hd := readHead(ctx, sn, cfg, now, true)
	plans, ok := s.Plans(vault, now)
	if !ok {
		return Summary{}, false, nil
	}
	native := money.Native{Symbol: nativeSymbol(cfg, sn.chainID), BalanceRaw: "0"}
	if hd.native != nil {
		native.BalanceRaw = hd.native.String()
	}
	in, ok := s.MoneyInput(vault, MoneyParams{Balances: hd.balances, Native: native, Now: hd.time})
	if !ok {
		return Summary{}, false, nil
	}
	if hd.native == nil {
		in.ExtraPartialReasons = append(in.ExtraPartialReasons, ReasonNativeUnread)
		sort.Strings(in.ExtraPartialReasons)
	}
	m, err := money.Summarize(in)
	if err != nil {
		return Summary{}, true, err
	}
	pb, err := s.priceBook(sn)
	if err != nil {
		return Summary{}, true, err
	}
	out := Summary{ChainID: sn.chainID, Testnet: cfg.Testnet, Vault: lowerAddr(vault), Owner: lowerAddr(sn.vault.Owner),
		AsOf: BlockTime{Block: hd.block, Time: u64s(hd.time)}, Money: m, PreviousPlans: []SummaryPrevious{}}
	if cfg.ChainNote != "" {
		note := cfg.ChainNote
		out.ChainNote = &note
	}
	holds := map[common.Address]string{}
	for _, row := range m.ByToken {
		holds[common.HexToAddress(row.Token)] = row.BalanceNowRaw
	}
	b := &bookCtx{s: s, sn: sn, pb: pb, holds: holds, head: hd}
	if p := plans.Current; p != nil {
		out.Plan = b.plan(p, now)
	}
	for i := range plans.Previous {
		if len(out.PreviousPlans) == maxPreviousPlans {
			break
		}
		out.PreviousPlans = append(out.PreviousPlans, b.previous(&plans.Previous[i]))
	}
	out.Overlap = overlap(plans)
	return out, true, nil
}

// bookCtx carries what the plan views read.
type bookCtx struct {
	s     *Store
	sn    *summarySnap
	pb    *money.PriceBook
	holds map[common.Address]string
	head  head
}

func strOrNil(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func (b *bookCtx) plan(p *Plan, now uint64) *SummaryPlan {
	out := &SummaryPlan{
		PlanID: lowerHex(p.PlanID[:]), Kind: p.Kind, Farmhand: strOrNil(p.Farmhand), Operator: lowerAddr(p.Operator),
		HiredAt: BlockTime{Block: p.HiredBlock, Time: u64s(p.HiredAt)}, State: p.State,
		Activity: strOrNil(p.Activity), EndReason: strOrNil(p.EndReason), Liveness: *livenessView(p.Liveness),
		Grants: []SummaryGrant{}, Assets: []SummaryAsset{},
	}
	if p.EndsAt > 0 {
		e := u64s(p.EndsAt)
		out.EndsAt = &e
	}
	if p.Latest != nil {
		out.Latest = &SummaryLatest{GrantID: p.Latest.GrantID, Sequence: u64s(p.Latest.Sequence), ReasonCode: p.Latest.ReasonCode}
	}
	// settingsStatus and settingsInvalidCode are B3's (Store.Plans); only a verified plan has a Farmhand and settings.
	var set *planSettings
	if p.Kind == PlanHosted {
		out.SettingsStatus = settingsStatusOf(p)
		if p.SettingsStatus == SettingsInvalid {
			code := p.SettingsInvalidCode
			out.SettingsInvalidCode = &code
		}
		if p.SettingsStatus == SettingsVerified {
			if set = b.settings(p); set != nil {
				out.Settings = &set.view
			}
		}
	}
	for _, g := range p.Grants {
		if len(out.Grants) == maxPlanGrants {
			break
		}
		out.Grants = append(out.Grants, b.grant(g, now))
	}
	for _, a := range planAssets(p) {
		if len(out.Assets) == maxPlanAssets {
			break
		}
		if av, ok := b.asset(p, a, set, b.head.time); ok {
			out.Assets = append(out.Assets, av.view)
		}
	}
	return out
}

// planSettings is the plan's current verified settings record, read.
type planSettings struct {
	view SummarySettings
	// at is the record's block time: a take-profit sale counts from it, as the runner's book does from ResetAt.
	at time.Time
	// takeProfit is set for a Trench Digger exit in takeProfit mode.
	takeProfit *tpRule
}

type tpRule struct {
	upPct, sharePct int64
	stop            bool
}

// settings finds the record behind p.SettingsHash: the newest valid record with that hash for the plan's Farmhand at
// or after the hire. It echoes exit and onPark from the document.
func (b *bookCtx) settings(p *Plan) *planSettings {
	if p.SettingsHash == nil || p.SettingsSchema == "" {
		return nil
	}
	var rec *settings.Record
	for i := range b.sn.settings {
		r := &b.sn.settings[i]
		if r.Farmhand == p.Farmhand && *r.SettingsHash == *p.SettingsHash && r.Block >= p.HiredBlock {
			rec = r
		}
	}
	if rec == nil {
		return nil
	}
	out := &planSettings{view: SummarySettings{Schema: p.SettingsSchema, Hash: lowerHex(p.SettingsHash[:])},
		at: time.Unix(int64(rec.BlockTime), 0)}
	var doc struct {
		Exit *struct {
			Mode         string `json:"mode"`
			UpPct        *int64 `json:"upPct"`
			SellSharePct *int64 `json:"sellSharePct"`
			After        string `json:"after"`
		} `json:"exit"`
		OnPark string `json:"onPark"`
	}
	if json.Unmarshal(rec.Settings, &doc) != nil {
		return out
	}
	switch p.SettingsSchema {
	case "trench-digger.v2":
		if e := doc.Exit; e != nil && (e.Mode == "hold" || e.Mode == "takeProfit") {
			x := &SettingsExit{Mode: e.Mode}
			if e.Mode == "takeProfit" && e.UpPct != nil && e.SellSharePct != nil && (e.After == "stop" || e.After == "repeat") {
				x.UpPct, x.SellSharePct, x.After = e.UpPct, e.SellSharePct, e.After
				out.takeProfit = &tpRule{upPct: *e.UpPct, sharePct: *e.SellSharePct, stop: e.After == "stop"}
			} else if e.Mode == "takeProfit" {
				x = nil
			}
			out.view.Exit = x
		}
	case "weathervane.v2":
		if doc.OnPark == "hold" || doc.OnPark == "exit-to-cash" {
			out.view.OnPark = doc.OnPark
		}
	}
	return out
}

// grant is a plan grant with its rate window replayed at now: a window opens at the first execution at or after the
// previous window's end and counts executions until windowStart + windowSeconds.
func (b *bookCtx) grant(g PlanGrant, now uint64) SummaryGrant {
	full := b.sn.grants[g.GrantID]
	out := SummaryGrant{
		GrantID: g.GrantID, Role: g.Role, TokenIn: lowerAddr(g.TokenIn), TokenOut: lowerAddr(g.TokenOut),
		MaxAmountPerTradeRaw: full.MaxAmountPerTrade, TotalBudgetRaw: full.TotalBudget, SpentRaw: g.Spent.String(),
		Expiry: u64s(g.Expiry), Revoked: g.Revoked,
		Window: SummaryWindow{Max: full.MaxExecutionsPerWindow, Seconds: full.WindowSeconds},
	}
	var start, used uint64
	for _, e := range b.sn.execs[g.GrantID] {
		if e.BlockTime >= start+uint64(full.WindowSeconds) {
			start, used = e.BlockTime, 0
		}
		used++
	}
	if end := start + uint64(full.WindowSeconds); used > 0 && now < end {
		out.Window.UsedNow = uint32(min(used, uint64(^uint32(0))))
		r := u64s(end)
		out.Window.ResetsAt = &r
	}
	return out
}

// planAssets lists the plan's assets in grant order.
func planAssets(p *Plan) []common.Address {
	var out []common.Address
	for _, g := range p.Grants {
		if !slices.Contains(out, g.Asset) {
			out = append(out, g.Asset)
		}
	}
	return out
}

// assetView is one asset's view plus the numbers the previous-plan result reads.
type assetView struct {
	view   SummaryAsset
	result *big.Int
	// unpriced is true when the asset has fills but no book: a price or the arithmetic was missing.
	unpriced bool
}

// asset builds the asset's view, with the book and prices at time t. It is false when the plan has no stable, the
// asset is the stable, or either token has no readable metadata.
func (b *bookCtx) asset(p *Plan, asset common.Address, set *planSettings, t uint64) (assetView, bool) {
	if p.Stable == nil || asset == *p.Stable {
		return assetView{}, false
	}
	at, okA := b.sn.token(asset)
	st, okS := b.sn.token(*p.Stable)
	if !okA || !okS {
		return assetView{}, false
	}
	out := assetView{view: SummaryAsset{Asset: tokenRef(at), Stable: tokenRef(st)}}
	pa, ps := b.pb.At(at, t), b.pb.At(st, t)
	priced := pa.Status != money.StatusMissing && ps.Status != money.StatusMissing &&
		pa.E8.IsInt64() && ps.E8.IsInt64()
	if priced {
		out.view.Price = &SummaryPrice{AssetE8: pa.E8.String(), StableE8: ps.E8.String(), RoundID: pa.RoundID,
			UpdatedAt: u64s(pa.UpdatedAt)}
	}
	var tp *tpRule
	if set != nil {
		tp = set.takeProfit
	}
	if tp != nil {
		out.view.TakeProfit = &SummaryTakeProfit{UpPct: tp.upPct, TargetBps: u64s(uint64(tp.upPct) * 100), SellAmountRaw: "0"}
	}
	ledger, found := b.s.Fills(b.sn.vault.Address, grantIDs(p, asset))
	if !found {
		return out, true
	}
	fills := PlanFills(ledger.Fills, asset, *p.Stable)
	if len(fills) == 0 {
		return out, true
	}
	out.unpriced = true
	if !priced {
		return out, true
	}
	pr := costbasis.Prices{AssetE8: pa.E8.Int64(), StableE8: ps.E8.Int64(), AssetDecimals: at.Decimals, StableDecimals: st.Decimals}
	var upPct int64
	if tp != nil {
		upPct = tp.upPct
	}
	bk, pos, prog, err := Book(fills, pr, upPct)
	if err != nil {
		return out, true
	}
	bk.Fills, bk.Fingerprint = ledger.Count, lowerHex(ledger.Fingerprint[:])
	bk.VaultHoldsRaw = "0"
	if h, ok := b.holds[asset]; ok {
		bk.VaultHoldsRaw = h
	}
	out.view.Book, out.unpriced = bk, false
	out.result, _ = new(big.Int).SetString(bk.ResultSinceHireUsdE6, 10)
	if tp != nil && !bk.Oversell {
		v := out.view.TakeProfit
		v.Reached = prog.Reached
		v.SellAmountRaw = costbasis.SellAmount(pos.Units, tp.sharePct).String()
		if run, err := costbasis.ExitOf(fills, tp.sharePct, set.at); err == nil && run.Open {
			switch {
			case run.Remaining.Sign() > 0:
				v.SellAmountRaw = run.Remaining.String()
			case tp.stop:
				v.Finished, v.SellAmountRaw = true, "0"
			}
		}
	}
	return out, true
}

// PlanFills turns a ledger's fills into costbasis fills against stable: a fill that pays stable for asset is a buy,
// one that pays asset for stable a sell. Other fills are not part of the asset's book.
func PlanFills(ledger []costbasis.LedgerFill, asset, stable common.Address) []costbasis.Fill {
	var out []costbasis.Fill
	for _, f := range ledger {
		side := costbasis.Side("")
		switch {
		case f.TokenIn == stable && f.TokenOut == asset:
			side = costbasis.Buy
		case f.TokenIn == asset && f.TokenOut == stable:
			side = costbasis.Sell
		default:
			continue
		}
		paid, _ := new(big.Int).SetString(f.AmountIn, 10)
		got, _ := new(big.Int).SetString(f.AmountOut, 10)
		out = append(out, costbasis.Fill{Side: side, Paid: paid, Got: got, TxHash: lowerHex(f.TxHash[:]), Block: f.Block,
			At: time.Unix(int64(f.BlockTime), 0)})
	}
	return out
}

// Book computes a plan book from its fills, oldest first, at prices pr, against a take-profit line of upPct (0 for
// none). Fills, Fingerprint and VaultHoldsRaw are left for the caller.
//
// Units, Cost, Bought, Sold and Realized are costbasis.Compute's; AvgCostE8, BasisE8, ValueE8 and UpBps are
// costbasis.Evaluate's. An oversold book (a sell larger than the plan's own position, which costbasis.Compute
// rejects; Weathervane can sell tokens it did not buy) is folded with each sell clamped to the position: the
// position never goes below zero, the sell removes the whole cost when it exceeds the position, and Realized counts
// its full proceeds against that cost. Oversell is then true and AvgCostE8, BasisE8 and UpBps are null.
//
// ResultSinceHireUsdE6 is money.PlanResult (DMS 8b): Σ stable received − Σ stable paid + (Σ asset bought −
// Σ asset sold) × price, defined for any fills.
func Book(fills []costbasis.Fill, pr costbasis.Prices, upPct int64) (*SummaryBook, costbasis.Position, costbasis.Progress, error) {
	pos, err := costbasis.Compute(fills)
	oversell := errors.Is(err, costbasis.ErrOversell)
	switch {
	case oversell:
		pos = clampedPosition(fills)
	case err != nil:
		return nil, costbasis.Position{}, costbasis.Progress{}, err
	}
	prog, err := costbasis.Evaluate(pos, pr, upPct)
	if err != nil {
		return nil, costbasis.Position{}, costbasis.Progress{}, err
	}
	var mf []money.Fill
	for _, f := range fills {
		mf = append(mf, money.Fill{Side: string(f.Side), Paid: f.Paid.String(), Got: f.Got.String()})
	}
	res, err := money.PlanResult(money.ResultInput{Fills: mf, AssetDecimals: pr.AssetDecimals, StableDecimals: pr.StableDecimals,
		AssetE8: big.NewInt(pr.AssetE8).String(), StableE8: big.NewInt(pr.StableE8).String()})
	if err != nil {
		return nil, costbasis.Position{}, costbasis.Progress{}, err
	}
	i64 := func(v int64) *string { s := big.NewInt(v).String(); return &s }
	bk := &SummaryBook{
		Units: pos.Units.String(), Cost: pos.Cost.String(), Bought: pos.Bought.String(), Sold: pos.Sold.String(),
		Realized: pos.Realized.String(), ValueE8: i64(prog.ValueE8), ResultSinceHireUsdE6: res.ResultSinceHireUsdE6,
		Oversell: oversell,
	}
	if !oversell {
		bk.BasisE8 = i64(prog.BasisE8)
		if prog.HasPosition {
			bk.AvgCostE8, bk.UpBps = i64(prog.AvgCostE8), i64(prog.UpBps)
		}
	}
	return bk, pos, prog, nil
}

// clampedPosition is costbasis.Compute with each sell clamped to the position for the cost it removes and the units
// it takes. Sold and Proceeds still count the whole sell.
func clampedPosition(fills []costbasis.Fill) costbasis.Position {
	p := costbasis.Position{Units: new(big.Int), Cost: new(big.Int), Bought: new(big.Int), Sold: new(big.Int),
		Paid: new(big.Int), Proceeds: new(big.Int), Realized: new(big.Int)}
	for _, f := range fills {
		if f.Side == costbasis.Buy {
			p.Units.Add(p.Units, f.Got)
			p.Cost.Add(p.Cost, f.Paid)
			p.Bought.Add(p.Bought, f.Got)
			p.Paid.Add(p.Paid, f.Paid)
			p.Buys++
			p.BuysSinceSell++
			continue
		}
		q := f.Paid
		if q.Cmp(p.Units) > 0 {
			q = p.Units
		}
		removed := new(big.Int)
		switch {
		case q.Cmp(p.Units) == 0:
			removed.Set(p.Cost)
		case p.Units.Sign() > 0:
			removed.Mul(p.Cost, q).Quo(removed, p.Units)
		}
		p.Units.Sub(p.Units, q)
		p.Cost.Sub(p.Cost, removed)
		p.Sold.Add(p.Sold, f.Paid)
		p.Proceeds.Add(p.Proceeds, f.Got)
		p.Realized.Add(p.Realized, new(big.Int).Sub(f.Got, removed))
		p.Sells++
		p.BuysSinceSell = 0
	}
	return p
}

// previous is an earlier plan with its end and its result since hire valued at its end.
func (b *bookCtx) previous(p *Plan) SummaryPrevious {
	out := SummaryPrevious{PlanID: lowerHex(p.PlanID[:]), Kind: p.Kind, Farmhand: strOrNil(p.Farmhand),
		SettingsStatus: settingsStatusOf(p),
		HiredAt:        BlockTime{Block: p.HiredBlock, Time: u64s(p.HiredAt)}, EndReason: p.EndReason}
	end := b.endOf(p)
	out.EndedAt = BlockTime{Block: end.block, Time: u64s(end.time)}
	set := b.settings(p)
	total := new(big.Int)
	ok := p.Stable != nil
	for _, a := range planAssets(p) {
		if !ok {
			break
		}
		if a == *p.Stable {
			continue
		}
		av, found := b.asset(p, a, set, end.time)
		switch {
		case !found || av.unpriced:
			ok = false
		case av.result != nil:
			total.Add(total, av.result)
		}
	}
	if ok {
		r := total.String()
		out.ResultSinceHireUsdE6 = &r
	}
	return out
}

func grantIDs(p *Plan, asset common.Address) []string {
	var ids []string
	for _, g := range p.Grants {
		if g.Asset == asset {
			ids = append(ids, g.GrantID)
		}
	}
	return ids
}

type blockAt struct{ block, time uint64 }

// endOf is when an earlier plan ended. Replaced and stopped plans end at the replacing hire or the last revocation
// (EvaluatePlans sets both). A plan that took profit or used its budget ends at its last fill. A plan that ended on
// its date ends at its newest grant expiry, with the newest block of its own facts (hire, fills, revocations) at or
// before that time, so the block is a lower bound.
func (b *bookCtx) endOf(p *Plan) blockAt {
	if p.EndedBlock > 0 {
		return blockAt{p.EndedBlock, p.EndedAt}
	}
	last := blockAt{p.HiredBlock, p.HiredAt}
	limit := ^uint64(0)
	if p.EndReason == EndEndedOnDate || p.EndReason == "" {
		limit = p.EndsAt
	}
	for _, g := range p.Grants {
		for _, e := range b.sn.execs[g.GrantID] {
			if e.BlockTime <= limit && e.Block > last.block {
				last = blockAt{e.Block, e.BlockTime}
			}
		}
		if g.Revoked && g.RevokedAt <= limit && g.RevokedBlock > last.block {
			last = blockAt{g.RevokedBlock, g.RevokedAt}
		}
	}
	if limit != ^uint64(0) {
		last.time = max(limit, last.time)
	}
	return last
}

// overlap lists every live plan when more than one is live: the stacked plans of a legacy vault.
func overlap(vp VaultPlans) *SummaryOverlap {
	var live []*Plan
	if vp.Current != nil && vp.Current.Live {
		live = append(live, vp.Current)
	}
	for i := range vp.Previous {
		if vp.Previous[i].Live {
			live = append(live, &vp.Previous[i])
		}
	}
	if len(live) < 2 {
		return nil
	}
	out := &SummaryOverlap{Plans: []OverlapPlan{}}
	for _, p := range live {
		if len(out.Plans) == maxOverlapPlans {
			break
		}
		op := OverlapPlan{PlanID: lowerHex(p.PlanID[:]), Kind: p.Kind, Farmhand: strOrNil(p.Farmhand), SettingsStatus: settingsStatusOf(p),
			Operator: lowerAddr(p.Operator), Grants: []string{}}
		for _, g := range p.Grants {
			if g.Live {
				op.Grants = append(op.Grants, g.GrantID)
			}
		}
		out.Plans = append(out.Plans, op)
	}
	return out
}
