package store

// The plan index and state machine (PLAN 2.2). A plan is one hire: the grants a vault created in one transaction.
// Plans are derived from chain facts and the stored signed reports on every read, so the index needs no records of
// its own and a replay rebuilds it. The evaluation is a pure function of PlanInput, shared with the vectors in
// schemas/indexer/plan-state-vectors.json.

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"regexp"
	"strconv"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// Plan kinds.
const (
	PlanHosted = "hosted"
	PlanBYO    = "byo"
)

// Plan states.
const (
	StateStarting = "starting"
	StateRunning  = "running"
	StateParked   = "parked"
	StateFinished = "finished"
)

// Plan activities while running.
const (
	ActivityWaiting  = "waiting"
	ActivityHolding  = "holding"
	ActivityPaused   = "paused"
	ActivityBuying   = "buying"
	ActivitySelling  = "selling"
	ActivitySellOnly = "sell-only"
	ActivityNoCash   = "no-cash"
)

// Plan end reasons. EndReplaced appears only on previous plans.
const (
	EndStopped     = "stopped"
	EndTookProfit  = "took-profit"
	EndBudgetUsed  = "budget-used"
	EndEndedOnDate = "ended-on-date"
	EndReplaced    = "replaced"
)

// Liveness statuses and their limits in seconds after nextCheckAt.
const (
	LivenessFirstCheckPending = "first-check-pending"
	LivenessLive              = "live"
	LivenessLate              = "late"
	LivenessQuiet             = "quiet"

	LiveGraceSeconds = 120
	LateGraceSeconds = 900
)

// Grant roles.
const (
	RoleBuy  = "buy"
	RoleSell = "sell"
)

// DefaultMinTradeUsdE6 is the SDK CodeTooSmall floor, $5, used when the configuration sets none.
const DefaultMinTradeUsdE6 = 5_000_000

// Reason codes the state machine reads.
const (
	codeFinishedTookProfit = "finished-took-profit"
)

var parkCodes = map[string]bool{"parked": true, "parked-holding": true, "park-exit": true}

// Stable is a stable token the indexer may treat as a plan's cash leg, with its decimals.
type Stable struct {
	Address  common.Address
	Decimals uint8
}

// BalanceFunc returns a vault's balance of token as of block, the indexed head the plan snapshot was taken at, or
// false when it is not known. A reader may answer from a slightly older block while it refreshes; no-cash is
// advisory and only ever that far behind. The store calls it without holding its lock.
type BalanceFunc func(vault, token common.Address, block uint64) (*big.Int, bool)

// Settings statuses of a hosted plan (summary.v1 settingsStatus). A BYO plan has none.
const (
	SettingsVerified = "verified"
	SettingsMissing  = "missing"
	SettingsInvalid  = "invalid"
)

// PlanConfig is the indexer configuration the plan index reads. The zero value has no house operators, no stables,
// the default minimum trade, and no balances, so no-cash is never reported.
type PlanConfig struct {
	// HouseOperators are the hosted Farmhand operators, as the agent manifest publishes them.
	HouseOperators []common.Address
	// Stables lists the cash tokens with their decimals. A hosted plan's stable comes from its settings; a BYO
	// plan's stable is the first of these that one of its grants trades. Decimals convert MinTradeUsdE6 to raw units.
	Stables []Stable
	// MinTradeUsdE6 is the smallest trade, in USD E6. nil means DefaultMinTradeUsdE6.
	MinTradeUsdE6 *big.Int
	Balances      BalanceFunc
}

// SetPlanConfig sets the configuration the plan, heartbeat, and activity reads use.
func (s *Store) SetPlanConfig(c PlanConfig) {
	c.HouseOperators = append([]common.Address(nil), c.HouseOperators...)
	c.Stables = append([]Stable(nil), c.Stables...)
	if c.MinTradeUsdE6 != nil {
		c.MinTradeUsdE6 = new(big.Int).Set(c.MinTradeUsdE6)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.planCfg = c
	s.planCfgGen++
}

// PlanInput is everything the state machine reads for one vault.
type PlanInput struct {
	Now uint64
	// Head is the indexed block the input was read at; balances are asked for at this block.
	Head           uint64
	MinTradeUsdE6  *big.Int
	HouseOperators []common.Address
	Stables        []Stable
	// Grants are every grant of the vault in creation order.
	Grants []PlanGrantInput
	// Settings are the vault's valid settings records in chain order.
	Settings []PlanSettingsInput
	// Reports are signed reports on the vault's grants. Only v2 hold and decision reports count; the newest per
	// grant and kind is used, so the store passes just those.
	Reports []PlanReportInput
	// Balances are the vault's token balances when known.
	Balances map[common.Address]*big.Int
}

// PlanGrantInput is one grant as the state machine sees it.
type PlanGrantInput struct {
	GrantID           string
	Operator          common.Address
	TokenIn           common.Address
	TokenOut          common.Address
	MaxAmountPerTrade *big.Int
	TotalBudget       *big.Int
	Spent             *big.Int
	Expiry            uint64
	Revoked           bool
	Invalidated       bool
	RevokedBlock      uint64
	RevokedAt         uint64
	// RevokedTx is the revoking transaction, when revoked.
	RevokedTx    *common.Hash
	CreatedTx    common.Hash
	CreatedBlock uint64
	CreatedAt    uint64
}

// PlanSettingsInput is one settings record, valid or invalid.
type PlanSettingsInput struct {
	// Status is settings.StatusValid or settings.StatusInvalid; Error is the verifier code when invalid.
	Status       string
	Error        string
	TxHash       common.Hash
	Block        uint64
	BlockTime    uint64
	Farmhand     string
	Schema       string
	SettingsHash common.Hash
	// Stable is the document's stable, or the zero address when it has none.
	Stable common.Address
}

// PlanReportInput is the parsed part of one signed report.
type PlanReportInput struct {
	GrantID       string
	Sequence      uint64
	Kind          string
	SchemaVersion string
	// State and ReasonCode come from the payload; ReasonCode is reasons[0].code for a decision.
	State       string
	ReasonCode  string
	CheckedAt   uint64
	NextCheckAt uint64
	ReceivedAt  uint64
}

func (r *PlanReportInput) counts() bool {
	return r.SchemaVersion == "2" && (r.Kind == report.KindHold || r.Kind == report.KindDecision)
}

// Plan is one evaluated plan.
type Plan struct {
	PlanID   common.Hash
	Kind     string
	Farmhand string
	// Operator is the operator of the plan's first grant.
	Operator common.Address
	// HireSettingsHash is the settingsHash of the hire transaction's valid settings, or nil.
	HireSettingsHash *common.Hash
	// SettingsHash is the plan's current verified settingsHash: the newest valid record for its Farmhand from the
	// hire up to the next hire, or nil for BYO.
	SettingsHash *common.Hash
	// SettingsSchema is the schema id of that record, such as trench-digger.v2.
	SettingsSchema string
	// SettingsStatus is verified, missing (the hire carried no settings), or invalid for a hosted plan, from the
	// settings record of the hire transaction; empty for BYO. SettingsInvalidCode is the verifier code when invalid.
	// Only a verified plan has a Farmhand and a settingsHash.
	SettingsStatus      string
	SettingsInvalidCode string
	HiredBlock          uint64
	HiredAt             uint64
	Grants              []PlanGrant
	// Stable is the plan's cash token when known; StableDecimals is nil when the decimals are not configured.
	Stable         *common.Address
	StableDecimals *uint8
	State          string
	// Activity is set only while running; EndReason only when finished, or replaced on a previous plan.
	Activity  string
	EndReason string
	EndsAt    uint64
	Liveness  Liveness
	// Latest is the newest v2 report that drives the plan state, or nil.
	Latest *PlanLatest
	// ReplacedPlanID is the plan this hire replaced, or nil.
	ReplacedPlanID *common.Hash
	// EndedBlock and EndedAt are set on a previous plan that was replaced (the replacing hire) or stopped (the last
	// revocation). They are zero when the end has no block, such as an end date.
	EndedBlock uint64
	EndedAt    uint64
	// Live is true while a plan grant is neither revoked nor expired. A live previous plan is an overlap.
	Live bool
}

// PlanGrant is a plan grant with its role. Primary marks the grant whose holds drive the state for its asset.
type PlanGrant struct {
	PlanGrantInput
	Role    string
	Asset   common.Address
	Primary bool
	Live    bool
}

// Liveness is PLAN 2.2's liveness. LastCheckAt and NextCheckAt are nil before the first v2 report.
type Liveness struct {
	Status      string
	LastCheckAt *uint64
	NextCheckAt *uint64
}

// PlanLatest names the report that drives the plan state.
type PlanLatest struct {
	GrantID    string
	Sequence   uint64
	ReasonCode string
	State      string
}

// VaultPlans is a vault's current plan and its earlier plans, newest first.
type VaultPlans struct {
	Current  *Plan
	Previous []Plan
}

// groupPlans splits the grants into plans by creating transaction, in chain order, and resolves each plan's
// identity: kind, Farmhand, settings, stable, roles, and the plan it replaced. It does not evaluate state.
func groupPlans(in *PlanInput) []*Plan {
	house := map[common.Address]bool{}
	for _, a := range in.HouseOperators {
		house[a] = true
	}
	var plans []*Plan
	byTx := map[common.Hash]*Plan{}
	for _, g := range in.Grants {
		p := byTx[g.CreatedTx]
		if p == nil {
			p = &Plan{PlanID: g.CreatedTx, Kind: PlanBYO, Operator: g.Operator, HiredBlock: g.CreatedBlock, HiredAt: g.CreatedAt}
			byTx[g.CreatedTx] = p
			plans = append(plans, p)
		}
		if house[g.Operator] {
			p.Kind = PlanHosted
		}
		p.Grants = append(p.Grants, PlanGrant{PlanGrantInput: g})
	}
	// hireFarmhand is the Farmhand each plan's hire settings name, valid or not ("" without one).
	hireFarmhand := make([]string, len(plans))
	for i, p := range plans {
		for j := range in.Settings {
			if in.Settings[j].TxHash == p.PlanID {
				hireFarmhand[i] = in.Settings[j].Farmhand
			}
		}
	}
	for i, p := range plans {
		var hire *PlanSettingsInput
		for j := range in.Settings {
			if in.Settings[j].TxHash == p.PlanID {
				hire = &in.Settings[j]
			}
		}
		// A plan's settings run until the next hire for the same Farmhand: settings are per vault and Farmhand, so a
		// hire of another Farmhand (or one without settings) leaves later settings-only updates to this plan.
		var nextBlock uint64 = ^uint64(0)
		for k := i + 1; k < len(plans); k++ {
			if hire != nil && hireFarmhand[k] == hire.Farmhand && hire.Farmhand != "" {
				nextBlock = plans[k].HiredBlock
				break
			}
		}
		if p.Kind == PlanHosted {
			switch {
			case hire == nil:
				p.SettingsStatus = SettingsMissing
			case hire.Status != settings.StatusValid:
				p.SettingsStatus, p.SettingsInvalidCode = SettingsInvalid, hire.Error
				if p.SettingsInvalidCode == "" {
					// The indexer always records a code with an invalid record; a record without one cannot be read.
					p.SettingsInvalidCode = settings.CodeSchemaInvalid
				}
			default:
				p.SettingsStatus = SettingsVerified
			}
		}
		if p.SettingsStatus == SettingsVerified {
			p.Farmhand = hire.Farmhand
			h := hire.SettingsHash
			p.HireSettingsHash = &h
			cur := hire
			later := false
			for j := range in.Settings {
				r := &in.Settings[j]
				if r.Block < p.HiredBlock || r.Block >= nextBlock || r.Farmhand != hire.Farmhand {
					continue
				}
				switch {
				case r.Status == settings.StatusValid:
					cur, later = r, false
				case laterInvalid(r):
					// A later settings-only update for this Farmhand that failed its checks: the runner holds with
					// settings-unverified (settings.Verify), so the plan no longer has verified settings.
					later, p.SettingsInvalidCode = true, r.Error
				}
			}
			ch := cur.SettingsHash
			p.SettingsHash, p.SettingsSchema = &ch, cur.Schema
			if cur.Stable != (common.Address{}) {
				st := cur.Stable
				p.Stable = &st
			}
			if later {
				p.SettingsStatus, p.Farmhand, p.SettingsHash, p.SettingsSchema = SettingsInvalid, "", nil, ""
			} else {
				p.SettingsInvalidCode = ""
			}
		}
		if p.Stable == nil {
		stables:
			for _, s := range in.Stables {
				for _, g := range p.Grants {
					if g.TokenIn == s.Address || g.TokenOut == s.Address {
						a := s.Address
						p.Stable = &a
						break stables
					}
				}
			}
		}
		if p.Stable != nil {
			for _, s := range in.Stables {
				if s.Address == *p.Stable {
					d := s.Decimals
					p.StableDecimals = &d
				}
			}
		}
		for j := range p.Grants {
			g := &p.Grants[j]
			g.Role, g.Asset = RoleBuy, g.TokenOut
			if p.Stable != nil && g.TokenOut == *p.Stable && g.TokenIn != *p.Stable {
				g.Role, g.Asset = RoleSell, g.TokenIn
			}
		}
		if i > 0 && liveBefore(plans[i-1], p) {
			id := plans[i-1].PlanID
			p.ReplacedPlanID = &id
		}
	}
	return plans
}

// laterInvalid reports whether an invalid settings record makes the plan's verified settings unverified, as
// settings.Verify's newer-invalid rule does: every invalid record except one that is not the owner's settings
// transaction at all (a failed transaction, another target, another sender, or no owner event).
func laterInvalid(r *PlanSettingsInput) bool {
	if r.Status == settings.StatusValid || r.Error == "" {
		return false
	}
	switch r.Error {
	case settings.CodeTxFailed, settings.CodeWrongTarget, settings.CodeNotOwner, settings.CodeNoOwnerEvent:
		return false
	}
	return true
}

// liveBefore reports whether old had a live grant right before next's hire transaction: not revoked before that
// block (a Replace revokes in the hire transaction itself) and not expired at its time.
func liveBefore(old, next *Plan) bool {
	for _, g := range old.Grants {
		if (!g.Revoked || g.RevokedBlock >= next.HiredBlock) && g.Expiry > next.HiredAt {
			return true
		}
	}
	return false
}

// EvaluatePlans groups a vault's grants into plans and evaluates each one at in.Now.
func EvaluatePlans(in PlanInput) VaultPlans {
	plans := groupPlans(&in)
	if len(plans) == 0 {
		return VaultPlans{Previous: []Plan{}}
	}
	reports := map[string][]*PlanReportInput{}
	for i := range in.Reports {
		r := &in.Reports[i]
		if r.counts() {
			reports[r.GrantID] = append(reports[r.GrantID], r)
		}
	}
	for _, p := range plans {
		evaluate(p, &in, reports)
	}
	out := VaultPlans{Current: plans[len(plans)-1], Previous: []Plan{}}
	for i := len(plans) - 2; i >= 0; i-- {
		p := *plans[i]
		next := plans[i+1]
		if next.ReplacedPlanID != nil || p.State != StateFinished {
			p.State, p.Activity, p.EndReason = StateFinished, "", EndReplaced
			p.EndedBlock, p.EndedAt = next.HiredBlock, next.HiredAt
		}
		out.Previous = append(out.Previous, p)
	}
	return out
}

// newer reports whether a comes after b in the one report order the plan reads use: checkedAt, then receivedAt,
// then sequence, then grant ID as a number. A nil b is older than anything. The same order picks the newest report
// on one grant (the store index and newestOf) and across grants, as plan-state-vectors.json documents.
func newer(a, b *PlanReportInput) bool {
	if b == nil {
		return true
	}
	if a.CheckedAt != b.CheckedAt {
		return a.CheckedAt > b.CheckedAt
	}
	if a.ReceivedAt != b.ReceivedAt {
		return a.ReceivedAt > b.ReceivedAt
	}
	if a.Sequence != b.Sequence {
		return a.Sequence > b.Sequence
	}
	if len(a.GrantID) != len(b.GrantID) {
		return len(a.GrantID) > len(b.GrantID)
	}
	return a.GrantID > b.GrantID
}

// newestOf returns the newest report of kind on one grant.
func newestOf(rs []*PlanReportInput, kind string) *PlanReportInput {
	var best *PlanReportInput
	for _, r := range rs {
		if r.Kind == kind && newer(r, best) {
			best = r
		}
	}
	return best
}

func evaluate(p *Plan, in *PlanInput, reports map[string][]*PlanReportInput) {
	now := in.Now
	allRevoked, hasInvalidation := true, false
	var maxExpiry uint64
	for i := range p.Grants {
		g := &p.Grants[i]
		g.Live = !g.Revoked && g.Expiry > now
		allRevoked = allRevoked && g.Revoked
		hasInvalidation = hasInvalidation || g.Invalidated
		maxExpiry = max(maxExpiry, g.Expiry)
		p.Live = p.Live || g.Live
	}
	p.EndsAt = maxExpiry

	// Primary grant per asset: the first live buy grant, else the first live sell grant, else the first buy grant,
	// else the first grant.
	var assets []common.Address
	byAsset := map[common.Address][]int{}
	for i, g := range p.Grants {
		if _, ok := byAsset[g.Asset]; !ok {
			assets = append(assets, g.Asset)
		}
		byAsset[g.Asset] = append(byAsset[g.Asset], i)
	}
	pick := func(idx []int, role string, live bool) int {
		for _, i := range idx {
			if p.Grants[i].Role == role && (!live || p.Grants[i].Live) {
				return i
			}
		}
		return -1
	}
	var latest, newest *PlanReportInput
	hasV2 := false
	tookProfit := len(assets) > 0
	for _, a := range assets {
		idx := byAsset[a]
		prim := pick(idx, RoleBuy, true)
		if prim < 0 {
			prim = pick(idx, RoleSell, true)
		}
		if prim < 0 {
			prim = pick(idx, RoleBuy, false)
		}
		if prim < 0 {
			prim = idx[0]
		}
		p.Grants[prim].Primary = true
		// The asset's latest report: the newest v2 hold on its primary grant or v2 decision on any of its grants.
		// Holds on other grants (a paired sell grant) count for liveness only.
		var assetLatest *PlanReportInput
		for _, i := range idx {
			rs := reports[p.Grants[i].GrantID]
			for _, r := range rs {
				hasV2 = true
				if newer(r, newest) {
					newest = r
				}
			}
			if d := newestOf(rs, report.KindDecision); d != nil && newer(d, assetLatest) {
				assetLatest = d
			}
			if i == prim {
				if h := newestOf(rs, report.KindHold); h != nil && newer(h, assetLatest) {
					assetLatest = h
				}
			}
		}
		if assetLatest == nil || assetLatest.ReasonCode != codeFinishedTookProfit {
			tookProfit = false
		}
		if assetLatest != nil && newer(assetLatest, latest) {
			latest = assetLatest
		}
	}
	if latest != nil {
		p.Latest = &PlanLatest{GrantID: latest.GrantID, Sequence: latest.Sequence, ReasonCode: latest.ReasonCode, State: latest.State}
	}

	minRaw := minTradeRaw(in.MinTradeUsdE6, p.StableDecimals)
	switch {
	case allRevoked:
		p.State, p.EndReason = StateFinished, EndStopped
		for _, g := range p.Grants {
			if g.RevokedBlock >= p.EndedBlock {
				p.EndedBlock, p.EndedAt = g.RevokedBlock, g.RevokedAt
			}
		}
	case tookProfit:
		p.State, p.EndReason = StateFinished, EndTookProfit
	case budgetUsed(p, minRaw):
		p.State, p.EndReason = StateFinished, EndBudgetUsed
	case now >= maxExpiry:
		p.State, p.EndReason = StateFinished, EndEndedOnDate
	case latest != nil && (parkCodes[latest.ReasonCode] || latest.State == StateParked):
		p.State = StateParked
	case !hasV2:
		p.State = StateStarting
	default:
		p.State, p.Activity = StateRunning, activity(p, in, latest, minRaw)
	}

	switch {
	case p.State == StateStarting:
		p.Liveness = Liveness{Status: LivenessFirstCheckPending}
	case allRevoked && hasInvalidation:
		p.Liveness = Liveness{Status: LivenessQuiet}
	case newest == nil:
		p.Liveness = Liveness{Status: LivenessQuiet}
	default:
		last, next := newest.CheckedAt, newest.NextCheckAt
		p.Liveness = Liveness{Status: livenessStatus(now, next), LastCheckAt: &last, NextCheckAt: &next}
	}
}

// LivenessStatus applies PLAN 2.2's liveness rule to a nextCheckAt.
func livenessStatus(now, next uint64) string {
	switch {
	case now <= next+LiveGraceSeconds:
		return LivenessLive
	case now <= next+LateGraceSeconds:
		return LivenessLate
	}
	return LivenessQuiet
}

// minTradeRaw converts the minimum trade in USD E6 to raw stable units, valuing the stable at one dollar. It is
// zero when the stable's decimals are not known.
func minTradeRaw(usdE6 *big.Int, decimals *uint8) *big.Int {
	if decimals == nil {
		return new(big.Int)
	}
	if usdE6 == nil {
		usdE6 = big.NewInt(DefaultMinTradeUsdE6)
	}
	v := new(big.Int).Mul(usdE6, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(*decimals)), nil))
	return v.Quo(v, big.NewInt(1_000_000))
}

// budgetUsed: the plan has buy grants, each has spent at least totalBudget - minTrade, and no sell grant is live.
func budgetUsed(p *Plan, minRaw *big.Int) bool {
	buys := 0
	for _, g := range p.Grants {
		if g.Role == RoleSell {
			if g.Live {
				return false
			}
			continue
		}
		buys++
		if g.Spent == nil || g.TotalBudget == nil || g.Spent.Cmp(new(big.Int).Sub(g.TotalBudget, minRaw)) < 0 {
			return false
		}
	}
	return buys > 0
}

func activity(p *Plan, in *PlanInput, latest *PlanReportInput, minRaw *big.Int) string {
	buyLive, sellLive := false, false
	allBuysRevoked := true
	for _, g := range p.Grants {
		if g.Role == RoleSell {
			sellLive = sellLive || g.Live
		} else {
			buyLive = buyLive || g.Live
			allBuysRevoked = allBuysRevoked && g.Revoked
		}
	}
	if allBuysRevoked && sellLive {
		return ActivitySellOnly
	}
	// no-cash applies to plans that only buy with cash (BYO and Trench Digger), not to Weathervane, which also holds
	// the asset. It needs a known stable, its decimals, and its balance.
	if buyLive && p.Stable != nil && p.StableDecimals != nil && (p.Kind == PlanBYO || p.Farmhand == "trench-digger") {
		if bal, ok := in.Balances[*p.Stable]; ok && bal != nil && bal.Cmp(minRaw) < 0 {
			return ActivityNoCash
		}
	}
	if latest == nil {
		return ActivityWaiting
	}
	switch latest.State {
	case ActivityWaiting, ActivityHolding, ActivityPaused, ActivityBuying, ActivitySelling:
		return latest.State
	}
	return ActivityWaiting
}

// reportInfo is the part of a stored report's payload that plans and activity read. SchemaVersion is empty when the
// payload could not be read.
type reportInfo struct {
	SchemaVersion string
	State         string
	ReasonCode    string
	SettingsHash  string
	CheckedAt     uint64
	NextCheckAt   uint64
	SinceAt       uint64
	// DecisionSequence is an execution-context report's decision sequence.
	DecisionSequence uint64
}

var unixRe = regexp.MustCompile(`^(0|[1-9][0-9]{0,12})$`)

func parseUnix(s string) uint64 {
	if !unixRe.MatchString(s) {
		return 0
	}
	n, _ := strconv.ParseUint(s, 10, 64)
	return n
}

// parseReportInfo reads a stored payload. Ingest has already checked it against the schema for its kind and
// schemaVersion (B1a), so this only extracts members; anything unexpected yields an empty schemaVersion and the
// report is ignored by the state machine.
func parseReportInfo(kind, payloadBase64 string) reportInfo {
	b, err := base64.StdEncoding.Strict().DecodeString(payloadBase64)
	if err != nil {
		return reportInfo{}
	}
	var p struct {
		SchemaVersion string `json:"schemaVersion"`
		State         string `json:"state"`
		ReasonCode    string `json:"reasonCode"`
		Reasons       []struct {
			Code string `json:"code"`
		} `json:"reasons"`
		SettingsHash string `json:"settingsHash"`
		CheckedAt    string `json:"checkedAt"`
		NextCheckAt  string `json:"nextCheckAt"`
		Coalesce     *struct {
			SinceAt string `json:"sinceAt"`
		} `json:"coalesce"`
		DecisionSequence json.RawMessage `json:"decisionSequence"`
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	if err := dec.Decode(&p); err != nil {
		return reportInfo{}
	}
	info := reportInfo{SchemaVersion: p.SchemaVersion, State: p.State, ReasonCode: p.ReasonCode, SettingsHash: p.SettingsHash}
	if info.ReasonCode == "" && len(p.Reasons) > 0 {
		info.ReasonCode = p.Reasons[0].Code
	}
	// report.IsCode also accepts x- custom codes, which match the same kebab-case pattern.
	if !report.IsCode(info.ReasonCode) {
		info.ReasonCode = ""
	}
	if p.SchemaVersion == "2" {
		info.CheckedAt, info.NextCheckAt = parseUnix(p.CheckedAt), parseUnix(p.NextCheckAt)
		if p.Coalesce != nil {
			info.SinceAt = parseUnix(p.Coalesce.SinceAt)
		}
		if (kind == report.KindHold || kind == report.KindDecision) && (info.CheckedAt == 0 || info.NextCheckAt == 0 || info.ReasonCode == "") {
			return reportInfo{}
		}
	}
	if kind == report.KindExecutionContext && len(p.DecisionSequence) > 0 {
		s := string(bytes.Trim(p.DecisionSequence, `"`))
		info.DecisionSequence, _ = strconv.ParseUint(s, 10, 64)
	}
	return info
}

// planIndex is the in-memory part of the plan, heartbeat, and activity reads that the base state does not keep:
// each report's parsed payload, the newest v2 hold and decision per stream, and each vault's decoded events by
// transaction for the activity feed. It is rebuilt on replay.
type planIndex struct {
	info     map[*Report]reportInfo
	latest   map[StreamKey]*streamLatest
	txEvents map[common.Address][]txEvent
	// gen counts changes per vault (a vault event or a report on it), so a cached activity feed knows it is stale.
	gen map[common.Address]uint64
}

func (ix *planIndex) bump(v common.Address) {
	if ix.gen == nil {
		ix.gen = map[common.Address]uint64{}
	}
	ix.gen[v]++
}

type streamLatest struct {
	hold, decision *Report
}

func (ix *planIndex) onReport(r *Report) {
	if ix.info == nil {
		ix.info = map[*Report]reportInfo{}
		ix.latest = map[StreamKey]*streamLatest{}
	}
	ix.bump(r.Parsed.Vault)
	info := parseReportInfo(r.Parsed.Kind, r.Record.PayloadBase64)
	ix.info[r] = info
	if info.SchemaVersion != "2" {
		return
	}
	k := KeyOfReport(r.Parsed)
	l := ix.latest[k]
	if l == nil {
		l = &streamLatest{}
		ix.latest[k] = l
	}
	// Keep the newest by the plan report order, not by sequence alone, so the store and EvaluatePlans agree.
	in := ix.reportInput(r)
	isNewer := func(cur *Report) bool {
		if cur == nil {
			return true
		}
		c := ix.reportInput(cur)
		return newer(&in, &c)
	}
	switch r.Parsed.Kind {
	case report.KindHold:
		if isNewer(l.hold) {
			l.hold = r
		}
	case report.KindDecision:
		if isNewer(l.decision) {
			l.decision = r
		}
	}
}

func (ix *planIndex) reportInput(r *Report) PlanReportInput {
	info := ix.info[r]
	return PlanReportInput{
		GrantID: r.Parsed.GrantID.String(), Sequence: r.Parsed.Sequence, Kind: r.Parsed.Kind,
		SchemaVersion: info.SchemaVersion, State: info.State, ReasonCode: info.ReasonCode,
		CheckedAt: info.CheckedAt, NextCheckAt: info.NextCheckAt, ReceivedAt: uint64(max(r.Record.ReceivedAt, 0)),
	}
}

// planInputLocked builds the state machine input for v from the stored state. Balances are filled in by the caller
// outside the lock.
func (s *Store) planInputLocked(v *vaultState, now uint64) PlanInput {
	cfg := s.planCfg
	in := PlanInput{Now: now, MinTradeUsdE6: cfg.MinTradeUsdE6, HouseOperators: cfg.HouseOperators, Stables: cfg.Stables}
	if s.st.cursor != nil {
		in.Head = s.st.cursor.Block
	}
	for _, id := range v.grantOrder {
		g := v.grants[id]
		maxPer, _ := new(big.Int).SetString(g.MaxAmountPerTrade, 10)
		budget, _ := new(big.Int).SetString(g.TotalBudget, 10)
		in.Grants = append(in.Grants, PlanGrantInput{
			GrantID: g.GrantID, Operator: g.Operator, TokenIn: g.TokenIn, TokenOut: g.TokenOut,
			MaxAmountPerTrade: maxPer, TotalBudget: budget, Spent: new(big.Int).Set(g.spent), Expiry: g.Expiry,
			Revoked: g.Revoked, Invalidated: g.Invalidated, RevokedBlock: g.RevokedBlock, RevokedAt: g.RevokedAt, RevokedTx: g.RevokedTx,
			CreatedTx: g.CreatedTx, CreatedBlock: g.CreatedBlock, CreatedAt: g.CreatedAt,
		})
		if l := s.st.plan.latest[StreamKey{Vault: v.Address, GrantID: g.GrantID, Operator: g.Operator}]; l != nil {
			if l.hold != nil {
				in.Reports = append(in.Reports, s.st.plan.reportInput(l.hold))
			}
			if l.decision != nil {
				in.Reports = append(in.Reports, s.st.plan.reportInput(l.decision))
			}
		}
	}
	for _, rec := range v.settings.history {
		ps := PlanSettingsInput{Status: rec.Status, Error: rec.Error, TxHash: rec.TxHash, Block: rec.Block,
			BlockTime: rec.BlockTime, Farmhand: rec.Farmhand}
		if rec.Status != settings.StatusValid || rec.SettingsHash == nil {
			// An invalid record keeps only its identity, code, and the Farmhand it names (to match a later invalid
			// update to its plan, as settings.Verify does); nothing else in it is trusted.
			ps.Status = settings.StatusInvalid
			in.Settings = append(in.Settings, ps)
			continue
		}
		ps.SettingsHash = *rec.SettingsHash
		var doc struct {
			SchemaVersion string `json:"schemaVersion"`
			Stable        string `json:"stable"`
		}
		if json.Unmarshal(rec.Settings, &doc) == nil {
			if common.IsHexAddress(doc.Stable) {
				ps.Stable = common.HexToAddress(doc.Stable)
			}
			if doc.SchemaVersion != "" {
				ps.Schema = rec.Farmhand + ".v" + doc.SchemaVersion
			}
		}
		in.Settings = append(in.Settings, ps)
	}
	return in
}

// fillBalances asks the configured balance source for the stables of the vault's plans. It runs without the lock.
func fillBalances(in *PlanInput, vault common.Address, balances BalanceFunc) {
	if balances == nil {
		return
	}
	in.Balances = map[common.Address]*big.Int{}
	for _, p := range groupPlans(in) {
		if p.Stable == nil {
			continue
		}
		if _, done := in.Balances[*p.Stable]; done {
			continue
		}
		if b, ok := balances(vault, *p.Stable, in.Head); ok && b != nil {
			in.Balances[*p.Stable] = new(big.Int).Set(b)
		}
	}
}

// Plans evaluates the vault's plans at now (unix seconds). It returns false for an unknown vault.
func (s *Store) Plans(vault common.Address, now uint64) (VaultPlans, bool) {
	s.mu.RLock()
	v := s.st.vaults[vault]
	if v == nil {
		s.mu.RUnlock()
		return VaultPlans{}, false
	}
	in := s.planInputLocked(v, now)
	balances := s.planCfg.Balances
	s.mu.RUnlock()
	fillBalances(&in, vault, balances)
	return EvaluatePlans(in), true
}
