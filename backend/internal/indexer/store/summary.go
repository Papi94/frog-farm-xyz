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
	"maps"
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
	// IncludeVerification opts into bounded raw inputs from the same snapshot as the summary.
	IncludeVerification bool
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
	ChainID       uint64               `json:"chainId"`
	Testnet       bool                 `json:"testnet"`
	Vault         string               `json:"vault"`
	Owner         string               `json:"owner"`
	AsOf          BlockTime            `json:"asOf"`
	ChainNote     *string              `json:"chainNote"`
	Money         money.Money          `json:"money"`
	Plan          *SummaryPlan         `json:"plan"`
	PreviousPlans []SummaryPrevious    `json:"previousPlans"`
	Overlap       *SummaryOverlap      `json:"overlap"`
	Verification  *SummaryVerification `json:"verification,omitempty"`
}

// SummaryVerification contains chain-derived inputs, including the token selection used by the row cap.
type SummaryVerification struct {
	Input      money.Input              `json:"input"`
	KeptTokens []common.Address         `json:"keptTokens"`
	Plan       *SummaryVerificationPlan `json:"plan"`
}

// SummaryVerificationPlan binds the browser replay to the current plan and its served asset rows.
type SummaryVerificationPlan struct {
	ID     string   `json:"id"`
	Assets []string `json:"assets"`
}

// SummaryVersion identifies the indexed head and changes to the persisted data used by the summary.
type SummaryVersion struct {
	cursor     Cursor
	size       int64
	planCfgGen uint64
}

func (s *Store) SummaryVersion() SummaryVersion {
	s.mu.RLock()
	defer s.mu.RUnlock()
	version := SummaryVersion{size: s.size, planCfgGen: s.planCfgGen}
	if s.st.cursor != nil {
		version.cursor = *s.st.cursor
	}
	return version
}

func summaryVerification(in money.Input, keep []common.Address, prices *money.PriceBook) *SummaryVerification {
	const maxFacts, maxTokens, maxRounds = 1000, 64, 2000
	if len(in.Transfers)+len(in.Events) > maxFacts || len(in.Tokens) > maxTokens {
		return nil
	}
	rounds, ok := prices.VerificationRounds(in, maxRounds)
	if !ok {
		return nil
	}
	in.Rounds = rounds
	in.Tokens = append([]money.Token{}, in.Tokens...)
	in.Transfers = append([]money.Transfer{}, in.Transfers...)
	in.Events = append([]money.Event{}, in.Events...)
	in.Balances = maps.Clone(in.Balances)
	in.ExtraPartialReasons = slices.Clone(in.ExtraPartialReasons)
	return &SummaryVerification{Input: in, KeptTokens: append([]common.Address{}, keep...)}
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

// SummarySettings is the plan's verified settings: the schema id, the settingsHash, the exit (Trench Digger) or
// onPark (Weathervane v2 and v3), maxSlippageBps when the document sets it, echoed verbatim, and for Weathervane v3
// the final-day exit choice, false when the owner omitted it.
type SummarySettings struct {
	Schema           string        `json:"schema"`
	Hash             string        `json:"hash"`
	Exit             *SettingsExit `json:"exit,omitempty"`
	OnPark           string        `json:"onPark,omitempty"`
	MaxSlippageBps   *int64        `json:"maxSlippageBps,omitempty"`
	ExitBeforeExpiry *bool         `json:"exitBeforeExpiry,omitempty"`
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
	Invalidated          bool          `json:"invalidated,omitempty"`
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
	// GasPaidByPlatform is what house operators paid in fees for the book's fills (gas.go, B9).
	GasPaidByPlatform *GasTotal `json:"gasPaidByPlatform,omitempty"`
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

// MaxBalanceTokens caps the tokens a summary reads balanceOf for and lists in byToken (summary.v1 allows 32).
const MaxBalanceTokens = 32

// summarySnap is one consistent copy of everything the summary and history read, taken under one read lock: the
// vault, its grants, fills, and settings, the token metadata and every priced feed's rounds, the plan state machine's
// input, and the money input (without balances). Nothing read afterwards comes from the store, so a chain batch
// committed meanwhile cannot mix two heads into one answer.
type summarySnap struct {
	chainID   uint64
	vault     Vault
	cursor    uint64
	hasCursor bool
	grants    map[string]Grant
	// execs are every fill of the vault in chain order.
	execs []Execution
	// settings are the valid settings records.
	settings []settings.Record
	meta     map[common.Address]TokenMeta
	priced   map[common.Address]PricedToken
	rounds   []money.Round
	planIn   PlanInput
	money    money.Input
	// keep are the tokens the summary reads balanceOf for and lists in byToken, at most MaxBalanceTokens.
	keep []common.Address
	// hireLog and revokeLog are the first GrantCreated and GrantRevoked log index of each transaction, so a marker
	// sorts in its place within a block.
	hireLog, revokeLog map[common.Hash]uint
	// txExecs are the executions per transaction of the vault's fills, across the store (gas.go).
	txExecs map[common.Hash]int
}

func (s *Store) snapshot(addr common.Address, now uint64) (*summarySnap, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.st.vaults[addr]
	if v == nil {
		return nil, false
	}
	sn := &summarySnap{chainID: s.meta.ChainID, vault: v.Vault, grants: map[string]Grant{},
		execs: append([]Execution(nil), v.executions...), meta: map[common.Address]TokenMeta{},
		priced: map[common.Address]PricedToken{}}
	if s.st.cursor != nil {
		sn.cursor, sn.hasCursor = s.st.cursor.Block, true
	}
	for _, id := range v.grantOrder {
		sn.grants[id] = v.grants[id].Grant
	}
	for _, rec := range v.settings.history {
		if rec.Status == settings.StatusValid && rec.SettingsHash != nil {
			sn.settings = append(sn.settings, rec)
		}
	}
	for a, m := range s.st.money.meta {
		sn.meta[a] = m
	}
	feeds := map[common.Address]bool{}
	for a, p := range s.st.money.priced {
		sn.priced[a] = p
		feeds[p.Feed] = true
	}
	list := make([]common.Address, 0, len(feeds))
	for f := range feeds {
		list = append(list, f)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Cmp(list[j]) < 0 })
	for _, f := range list {
		sn.rounds = append(sn.rounds, s.roundsLocked(f)...)
	}
	sn.hireLog, sn.revokeLog = map[common.Hash]uint{}, map[common.Hash]uint{}
	for _, e := range s.st.plan.txEvents[v.Address] {
		m := map[string]map[common.Hash]uint{evGrantCreated: sn.hireLog, evGrantRevoked: sn.revokeLog, evTokenProtectionWeakened: sn.revokeLog}[e.Name]
		if m == nil {
			continue
		}
		if i, ok := m[e.TxHash]; !ok || e.LogIndex < i {
			m[e.TxHash] = e.LogIndex
		}
	}
	sn.txExecs = s.st.gas.counts(sn.execs)
	sn.planIn = s.planInputLocked(v, now)
	// Plan tokens are listed even before they have a fact (a stable whose history is still being backfilled): a
	// placeholder balance puts them in the money input, and moneyInput replaces it with the head read or drops it.
	pin := sn.planIn
	placeholder := map[common.Address]*big.Int{}
	for _, t := range planTokens(groupPlans(&pin)) {
		placeholder[t] = big.NewInt(1)
	}
	sn.money = s.moneyInputLocked(v, MoneyParams{Balances: placeholder})
	sn.keep = keepTokens(sn.money.Tokens, planTokens(groupPlans(&pin)))
	return sn, true
}

// planTokens are the plans' stables and grant tokens, newest plan first.
func planTokens(plans []*Plan) []common.Address {
	var out []common.Address
	for i := len(plans) - 1; i >= 0; i-- {
		p := plans[i]
		if p.Stable != nil {
			out = append(out, *p.Stable)
		}
		for _, g := range p.Grants {
			out = append(out, g.TokenIn, g.TokenOut)
		}
	}
	return out
}

// keepTokens picks at most MaxBalanceTokens of the money input's tokens: the plans' tokens first, then the rest in
// the input's order. With no more than MaxBalanceTokens tokens it keeps all of them.
func keepTokens(tokens []money.Token, first []common.Address) []common.Address {
	in := map[common.Address]bool{}
	for _, t := range tokens {
		in[t.Address] = true
	}
	var out []common.Address
	seen := map[common.Address]bool{}
	add := func(a common.Address) {
		if in[a] && !seen[a] && len(out) < MaxBalanceTokens {
			seen[a] = true
			out = append(out, a)
		}
	}
	if len(tokens) > MaxBalanceTokens {
		for _, a := range first {
			add(a)
		}
	}
	for _, t := range tokens {
		add(t.Address)
	}
	return out
}

// ReasonTokensTruncated is a partial pricing reason: the vault has more than MaxBalanceTokens tokens, so byToken
// and worthTodayUsdE6 cover only the plans' tokens and the first others, and the holding comparison is null.
const ReasonTokensTruncated = "tokens-truncated"

// capMoney keeps only the byToken rows of keep. When it drops a row, worthTodayUsdE6 becomes the sum of the kept
// rows, gainLoss and gainLossBps follow from it, the holding comparison is null, and pricing gains
// tokens-truncated, so every served number still adds up and the summary says it is partial.
func capMoney(m *money.Money, keep []common.Address) {
	kept := map[string]bool{}
	for _, a := range keep {
		kept[lowerAddr(a)] = true
	}
	rows := m.ByToken[:0:0]
	for _, r := range m.ByToken {
		if kept[r.Token] {
			rows = append(rows, r)
		}
	}
	if len(rows) == len(m.ByToken) {
		return
	}
	m.ByToken = rows
	worth := new(big.Int)
	var oldest *money.Unix
	for _, r := range rows {
		if r.WorthTodayUsdE6 == nil {
			continue
		}
		w, _ := new(big.Int).SetString(*r.WorthTodayUsdE6, 10)
		worth.Add(worth, w)
		if w.Sign() > 0 && r.PriceUpdatedAt != nil && (oldest == nil || *r.PriceUpdatedAt < *oldest) {
			u := *r.PriceUpdatedAt
			oldest = &u
		}
	}
	net, _ := new(big.Int).SetString(m.NetDepositedUsdE6, 10)
	gain := new(big.Int).Sub(worth, net)
	m.WorthTodayUsdE6, m.GainLossUsdE6, m.GainLossBps = worth.String(), gain.String(), nil
	if net.Sign() > 0 {
		bps := new(big.Int).Mul(gain, big.NewInt(10000))
		v := bps.Quo(bps, net).String()
		m.GainLossBps = &v
	}
	m.HoldDepositsNowUsdE6, m.MarketMoveUsdE6, m.PlanTradesEffectUsdE6 = nil, nil, nil
	if !slices.Contains(m.Pricing.PartialReasons, ReasonTokensTruncated) {
		m.Pricing.PartialReasons = append(m.Pricing.PartialReasons, ReasonTokensTruncated)
		sort.Strings(m.Pricing.PartialReasons)
	}
	m.Pricing.Partial, m.Pricing.OldestPriceAt = true, oldest
}

// plans evaluates the snapshot's plans. balances are the head balances when read; nil leaves no-cash unknown.
func (sn *summarySnap) plans(balances map[common.Address]*big.Int) VaultPlans {
	in := sn.planIn
	if balances != nil {
		in.Balances = map[common.Address]*big.Int{}
		for t, b := range balances {
			if b != nil {
				in.Balances[t] = new(big.Int).Set(b)
			}
		}
	}
	return EvaluatePlans(in)
}

// moneyInput is the snapshot's money input at time now with the head balances and native balance.
func (sn *summarySnap) moneyInput(now uint64, balances map[common.Address]*big.Int, native money.Native) money.Input {
	in := sn.money
	in.Now, in.Native = money.Unix(now), native
	in.Balances = map[common.Address]string{}
	for _, t := range in.Tokens {
		if b := balances[t.Address]; b != nil {
			in.Balances[t.Address] = b.String()
		}
	}
	in.ExtraPartialReasons = append([]string(nil), sn.money.ExtraPartialReasons...)
	return in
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

// head is the indexed head as the summary sees it.
type head struct {
	block    uint64
	time     uint64
	balances map[common.Address]*big.Int
	native   *big.Int
}

// readHead reads the snapshot block's time and, given tokens, the vault's balances there. It runs without the
// store lock. Failures fall back as SummaryConfig describes.
func readHead(ctx context.Context, sn *summarySnap, cfg SummaryConfig, now uint64, tokens []common.Address) head {
	h := head{block: sn.cursor, time: now}
	if !sn.hasCursor {
		return h
	}
	if cfg.BlockTime != nil {
		if t, err := cfg.BlockTime(ctx, sn.cursor); err == nil && t > 0 {
			h.time = t
		}
	}
	if tokens != nil && cfg.Balances != nil {
		if b, n, err := cfg.Balances(ctx, sn.vault.Address, tokens, sn.cursor); err == nil {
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

// Summary returns the vault's summary.v1 at now (unix seconds, the plan state's clock). Every part is computed from
// one snapshot at the indexed head; money is valued at that head's block time, with balanceOf read at that block.
// It returns false for an unknown vault.
func (s *Store) Summary(ctx context.Context, vault common.Address, now uint64, cfg SummaryConfig) (Summary, bool, error) {
	sn, ok := s.snapshot(vault, now)
	if !ok {
		return Summary{}, false, nil
	}
	hd := readHead(ctx, sn, cfg, now, append([]common.Address{}, sn.keep...))
	plans := sn.plans(hd.balances)
	native := money.Native{Symbol: nativeSymbol(cfg, sn.chainID), BalanceRaw: "0"}
	if hd.native != nil {
		native.BalanceRaw = hd.native.String()
	}
	in := sn.moneyInput(hd.time, hd.balances, native)
	if hd.native == nil {
		in.ExtraPartialReasons = append(in.ExtraPartialReasons, ReasonNativeUnread)
		sort.Strings(in.ExtraPartialReasons)
	}
	m, err := money.Summarize(in)
	if err != nil {
		return Summary{}, true, err
	}
	capMoney(&m, sn.keep)
	pb, err := money.NewPriceBook(sn.rounds)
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
	b := &bookCtx{sn: sn, pb: pb, holds: holds, head: hd, native: native.Symbol}
	if p := plans.Current; p != nil {
		out.Plan = b.plan(p, now)
	}
	// The browser uses the served plan grants to scope its fills. An omitted grant could change a book.
	if cfg.IncludeVerification && (plans.Current == nil || len(plans.Current.Grants) <= maxPlanGrants) {
		out.Verification = summaryVerification(in, sn.keep, pb)
		if out.Verification != nil && out.Plan != nil {
			plan := &SummaryVerificationPlan{ID: out.Plan.PlanID, Assets: make([]string, 0, len(out.Plan.Assets))}
			for _, row := range out.Plan.Assets {
				plan.Assets = append(plan.Assets, row.Asset.Address)
			}
			out.Verification.Plan = plan
		}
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
	sn    *summarySnap
	pb    *money.PriceBook
	holds map[common.Address]string
	head  head
	// native is the native coin's symbol, for the book's gas.
	native string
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
		if av, ok := b.asset(p, a, set, b.head.time, 0); ok {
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
// or after the hire. It echoes exit, onPark, maxSlippageBps, and exitBeforeExpiry from the document.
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
		OnPark           string `json:"onPark"`
		MaxSlippageBps   *int64 `json:"maxSlippageBps"`
		ExitBeforeExpiry bool   `json:"exitBeforeExpiry"`
	}
	if json.Unmarshal(rec.Settings, &doc) != nil {
		return out
	}
	if v := doc.MaxSlippageBps; v != nil && *v >= 1 && *v <= 500 {
		out.view.MaxSlippageBps = v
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
	case "weathervane.v2", "weathervane.v3":
		if doc.OnPark == "hold" || doc.OnPark == "exit-to-cash" {
			out.view.OnPark = doc.OnPark
		}
		if p.SettingsSchema == "weathervane.v3" {
			out.view.ExitBeforeExpiry = &doc.ExitBeforeExpiry
		}
	}
	return out
}

// grant is a plan grant with its rate window replayed at now (ReplayWindow).
func (b *bookCtx) grant(g PlanGrant, now uint64) SummaryGrant {
	full := b.sn.grants[g.GrantID]
	out := SummaryGrant{
		GrantID: g.GrantID, Role: g.Role, TokenIn: lowerAddr(g.TokenIn), TokenOut: lowerAddr(g.TokenOut),
		MaxAmountPerTradeRaw: full.MaxAmountPerTrade, TotalBudgetRaw: full.TotalBudget, SpentRaw: g.Spent.String(),
		Expiry: u64s(g.Expiry), Revoked: g.Revoked, Invalidated: g.Invalidated,
		Window: SummaryWindow{Max: full.MaxExecutionsPerWindow, Seconds: full.WindowSeconds},
	}
	var times []uint64
	for _, e := range b.sn.execs {
		if e.GrantID == g.GrantID {
			times = append(times, e.BlockTime)
		}
	}
	if used, end, open := ReplayWindow(times, full.WindowSeconds, now); open {
		out.Window.UsedNow = uint32(min(used, uint64(^uint32(0))))
		r := u64s(end)
		out.Window.ResetsAt = &r
	}
	return out
}

// ReplayWindow replays FrogVault._consumeExecution over a grant's successful executions (block times, in chain
// order): the first execution opens a window, and an execution at or after windowStart + windowSeconds opens the
// next one. It returns the executions counted in the window open at now and when that window ends; open is false
// when no window is open at now.
func ReplayWindow(times []uint64, windowSeconds uint32, now uint64) (used, end uint64, open bool) {
	var start uint64
	for i, t := range times {
		if i == 0 || t >= start+uint64(windowSeconds) {
			start, used = t, 0
		}
		used++
	}
	end = start + uint64(windowSeconds)
	if used == 0 || now >= end {
		return 0, 0, false
	}
	return used, end, true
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

// asset builds the asset's view, with the book and prices at time t, over the plan's fills of the asset before
// block before (0 for no bound). Its grants are the plan grants that trade the asset against the plan's stable; a
// grant of another pair (a BYO plan may hold one) is listed in plan.grants but is not part of any book. It is false
// when the plan has no stable, no such grant for the asset, or either token has no readable metadata.
func (b *bookCtx) asset(p *Plan, asset common.Address, set *planSettings, t, before uint64) (assetView, bool) {
	ids := bookGrants(p, asset)
	if len(ids) == 0 {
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
	fills, txs := b.sn.planFills(ids, asset, *p.Stable, before)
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
	fp := costbasis.Fingerprint(txs)
	bk.Fills, bk.Fingerprint = len(fills), lowerHex(fp[:])
	bk.VaultHoldsRaw = "0"
	if h, ok := b.holds[asset]; ok {
		bk.VaultHoldsRaw = h
	}
	bk.GasPaidByPlatform = bookGas(b.sn.bookExecs(ids, asset, *p.Stable, before), b.sn.txExecs,
		b.sn.planIn.HouseOperators, b.native)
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

// bookGrants are the plan's grants that trade asset against its stable, in grant order: the grants of the asset's
// book. /v1/vaults/{v}/fills over them serves exactly the book's fills.
func bookGrants(p *Plan, asset common.Address) map[string]bool {
	if p.Stable == nil || asset == *p.Stable {
		return nil
	}
	ids := map[string]bool{}
	for _, g := range p.Grants {
		if (g.TokenIn == *p.Stable && g.TokenOut == asset) || (g.TokenIn == asset && g.TokenOut == *p.Stable) {
			ids[g.GrantID] = true
		}
	}
	return ids
}

// planFills are the fills of grants ids in chain order, before block before when it is not 0, as costbasis fills
// against stable (a fill paying stable for asset is a buy, the reverse a sell), with their transaction hashes for
// the fingerprint.
func (sn *summarySnap) planFills(ids map[string]bool, asset, stable common.Address, before uint64) ([]costbasis.Fill, []common.Hash) {
	var out []costbasis.Fill
	var txs []common.Hash
	for _, e := range sn.execs {
		if !ids[e.GrantID] || (before > 0 && e.Block >= before) {
			continue
		}
		side := costbasis.Buy
		switch {
		case e.TokenIn == stable && e.TokenOut == asset:
		case e.TokenIn == asset && e.TokenOut == stable:
			side = costbasis.Sell
		default:
			continue
		}
		paid, _ := new(big.Int).SetString(e.AmountIn, 10)
		got, _ := new(big.Int).SetString(e.AmountOut, 10)
		out = append(out, costbasis.Fill{Side: side, Paid: paid, Got: got, TxHash: lowerHex(e.TxHash[:]), Block: e.Block,
			At: time.Unix(int64(e.BlockTime), 0)})
		txs = append(txs, e.TxHash)
	}
	return out, txs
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

// previous is an earlier plan with its end and its result since hire valued at its end. A replaced plan counts only
// the fills before the replacing hire's block: on a stacked vault its grants may still trade afterwards, and those
// fills are not part of the result it ended with. The result is null when a fill cannot be priced at the end or
// falls on a grant outside the plan's stable pairs, which no book covers.
func (b *bookCtx) previous(p *Plan) SummaryPrevious {
	out := SummaryPrevious{PlanID: lowerHex(p.PlanID[:]), Kind: p.Kind, Farmhand: strOrNil(p.Farmhand),
		SettingsStatus: settingsStatusOf(p),
		HiredAt:        BlockTime{Block: p.HiredBlock, Time: u64s(p.HiredAt)}, EndReason: p.EndReason}
	end := b.endOf(p)
	out.EndedAt = BlockTime{Block: end.block, Time: u64s(end.time)}
	var before uint64
	if p.EndReason == EndReplaced {
		before = p.EndedBlock
	}
	set := b.settings(p)
	total := new(big.Int)
	ok := p.Stable != nil
	booked := map[string]bool{}
	for _, a := range planAssets(p) {
		if !ok {
			break
		}
		for id := range bookGrants(p, a) {
			booked[id] = true
		}
		if a == *p.Stable || len(bookGrants(p, a)) == 0 {
			continue
		}
		av, found := b.asset(p, a, set, end.time, before)
		switch {
		case !found || av.unpriced:
			ok = false
		case av.result != nil:
			total.Add(total, av.result)
		}
	}
	for _, e := range b.sn.execs {
		if ok && !booked[e.GrantID] && (before == 0 || e.Block < before) && planHasGrant(p, e.GrantID) {
			ok = false
		}
	}
	if ok {
		r := total.String()
		out.ResultSinceHireUsdE6 = &r
	}
	return out
}

func planHasGrant(p *Plan, id string) bool {
	for _, g := range p.Grants {
		if g.GrantID == id {
			return true
		}
	}
	return false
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
	ids := map[string]bool{}
	for _, g := range p.Grants {
		ids[g.GrantID] = true
	}
	for _, e := range b.sn.execs {
		if ids[e.GrantID] && e.BlockTime <= limit && e.Block > last.block {
			last = blockAt{e.Block, e.BlockTime}
		}
	}
	for _, g := range p.Grants {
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
