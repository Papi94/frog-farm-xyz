package agent

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"slices"

	"github.com/ethereum/go-ethereum/common"
)

// Price statuses, as summary.v1 names them.
const (
	PriceFresh   = "fresh"
	PriceStale   = "stale"
	PriceMissing = "missing"
)

// futureSkewSeconds tolerates a Chainlink round stamped slightly after the latest block, as internal/market does.
const futureSkewSeconds = 30

// Sources say where farmhandState came from.
const (
	SourceSummary     = "summary"
	SourceFallback    = "fallback"
	SourceUnavailable = "unavailable"
	// SourceInvalid means the indexer answered with a value outside the read API's types; nothing of it is used.
	SourceInvalid = "indexer-invalid"
)

// Balance is one pinned token in the vault.
type Balance struct {
	Symbol              string  `json:"symbol"`
	Token               string  `json:"token"`
	Decimals            uint8   `json:"decimals"`
	Allowed             bool    `json:"allowed"`
	OracleCheckDisabled bool    `json:"oracleCheckDisabled"`
	MaxSpreadBps        string  `json:"maxSpreadBps"`
	BalanceRaw          string  `json:"balanceRaw"`
	PriceE8             *string `json:"priceE8"`
	PriceRoundID        *string `json:"priceRoundId"`
	PriceUpdatedAt      *string `json:"priceUpdatedAt"`
	PriceStatus         string  `json:"priceStatus"`
	// WorthUsdE6 is balanceRaw × priceE8 / 10^(decimals + 2), rounded down, for a fresh price only.
	WorthUsdE6 *string `json:"worthUsdE6"`
}

// GrantRow is one grant as the indexer lists it.
type GrantRow struct {
	GrantID              string `json:"grantId"`
	Operator             string `json:"operator"`
	OperatorKind         string `json:"operatorKind"`
	Adapter              string `json:"adapter"`
	TokenIn              string `json:"tokenIn"`
	TokenOut             string `json:"tokenOut"`
	MaxAmountPerTradeRaw string `json:"maxAmountPerTradeRaw"`
	TotalBudgetRaw       string `json:"totalBudgetRaw"`
	SpentRaw             string `json:"spentRaw"`
	Expiry               string `json:"expiry"`
	Revoked              bool   `json:"revoked"`
	Live                 bool   `json:"live"`
	ReporterAuthorized   bool   `json:"reporterAuthorized"`
}

// Liveness mirrors summary.v1 plan.liveness.
type Liveness struct {
	Status      string  `json:"status"`
	LastCheckAt *string `json:"lastCheckAt"`
	NextCheckAt *string `json:"nextCheckAt"`
}

// FarmhandState is the vault's plan. With source summary, StatusCode is the indexer's plan.state, the same value the
// web app shows. Without the summary the agent does not guess a state: StatusCode is null and only the grant-derived
// fields are set.
type FarmhandState struct {
	Source          string   `json:"source"`
	ActiveAgentKind string   `json:"activeAgentKind"`
	ActiveOperators []string `json:"activeOperators"`
	PlanID          *string  `json:"planId"`
	PlanKind        *string  `json:"planKind"`
	Farmhand        *string  `json:"farmhand"`
	// SettingsStatus is verified, missing or invalid for a hosted plan, null for BYO. SettingsInvalidCode names the
	// failed settings check. The agent checks these pairings but never reads the settings themselves.
	SettingsStatus      *string   `json:"settingsStatus"`
	SettingsInvalidCode *string   `json:"settingsInvalidCode"`
	StatusCode          *string   `json:"statusCode"`
	Activity            *string   `json:"activity"`
	EndReason           *string   `json:"endReason"`
	Liveness            *Liveness `json:"liveness"`
	// LatestReasonCode is the newest signed report's code. A BYO agent's x- code is its own and is untrusted.
	LatestReasonCode *string `json:"latestReasonCode"`
	ChainNote        *string `json:"chainNote"`
}

// AgentKey is one of this agent's own addresses.
type AgentKey struct {
	Address       string  `json:"address"`
	GasBalanceWei *string `json:"gasBalanceWei,omitempty"`
}

// VaultStatus is the vault_status result.
type VaultStatus struct {
	ChainID uint64 `json:"chainId"`
	Vault   string `json:"vault"`
	Owner   string `json:"owner"`
	// FactoryVerified is true when the indexer, which follows only the pinned factory, knows the vault; null when
	// the indexer cannot be read.
	FactoryVerified *bool          `json:"factoryVerified"`
	Block           uint64         `json:"block"`
	BlockTime       string         `json:"blockTime"`
	Balances        []Balance      `json:"balances"`
	Grants          []GrantRow     `json:"grants"`
	FarmhandState   FarmhandState  `json:"farmhandState"`
	AgentOperator   *AgentKey      `json:"agentOperator"`
	AgentReporter   *AgentKey      `json:"agentReporter"`
	Practice        bool           `json:"practice"`
	Manifest        ManifestSource `json:"manifest"`
}

// ManifestSource names the pinned manifest the answer was checked against.
type ManifestSource struct {
	Version string     `json:"version"`
	Factory string     `json:"factory"`
	Binary  BinaryInfo `json:"binary"`
}

// indexerGrant is a grant as /v1/vaults/{v}/grants serves it, decoded into checked types. Fields the agent does not
// use are ignored.
type indexerGrant struct {
	Invalidated          bool      `json:"invalidated"`
	GrantID              GrantID   `json:"grantId"`
	Operator             Address   `json:"operator"`
	Adapter              Address   `json:"adapter"`
	TokenIn              Address   `json:"tokenIn"`
	TokenOut             Address   `json:"tokenOut"`
	MaxAmountPerTrade    Uint      `json:"maxAmountPerTrade"`
	TotalBudget          Uint      `json:"totalBudget"`
	Spent                Uint      `json:"spent"`
	Expiry               uint64    `json:"expiry"`
	RouteHashes          []Hash    `json:"routeHashes"`
	Revoked              bool      `json:"revoked"`
	CurrentAuthorization *struct{} `json:"currentAuthorization"`
}

func (g indexerGrant) operator() common.Address { return common.HexToAddress(string(g.Operator)) }

// Bounds on indexer lists.
const (
	maxGrantPages  = 4
	grantPageLimit = 200
	maxRouteHashes = 16
)

// listGrants reads every grant of the vault from the indexer, oldest first.
func (a *Agent) listGrants(ctx context.Context) ([]indexerGrant, error) {
	var all []indexerGrant
	offset := 0
	for range maxGrantPages {
		var page struct {
			Items      []indexerGrant `json:"items"`
			NextOffset *int           `json:"nextOffset"`
		}
		path := "/v1/vaults/" + hexAddr(a.o.Vault) + "/grants?limit=" + itoa(grantPageLimit) + "&offset=" + itoa(offset)
		if err := a.o.Indexer.get(ctx, path, &page); err != nil {
			return nil, err
		}
		if len(page.Items) > grantPageLimit {
			return nil, errInvalid
		}
		for _, g := range page.Items {
			if len(g.RouteHashes) > maxRouteHashes {
				return nil, errInvalid
			}
		}
		all = append(all, page.Items...)
		if page.NextOffset == nil {
			break
		}
		if *page.NextOffset <= offset {
			return nil, errInvalid
		}
		offset = *page.NextOffset
	}
	return all, nil
}

func itoa(n int) string { return big.NewInt(int64(n)).String() }

// summaryDoc is the part of summary.v1 the agent reads, in checked types.
type summaryDoc struct {
	ChainID   uint64     `json:"chainId"`
	Vault     Address    `json:"vault"`
	ChainNote *ChainNote `json:"chainNote"`
	Plan      *struct {
		PlanID              Hash                 `json:"planId"`
		Kind                PlanKind             `json:"kind"`
		Farmhand            *Farmhand            `json:"farmhand"`
		Settings            *planSettings        `json:"settings"`
		SettingsStatus      *SettingsStatus      `json:"settingsStatus"`
		SettingsInvalidCode *SettingsInvalidCode `json:"settingsInvalidCode"`
		State               PlanState            `json:"state"`
		Activity            *PlanActivity        `json:"activity"`
		EndReason           *EndReason           `json:"endReason"`
		Liveness            *struct {
			Status      LivenessStatus `json:"status"`
			LastCheckAt *UnixTime      `json:"lastCheckAt"`
			NextCheckAt *UnixTime      `json:"nextCheckAt"`
		} `json:"liveness"`
		Latest *struct {
			ReasonCode ReasonCode `json:"reasonCode"`
		} `json:"latest"`
		Assets []summaryAsset `json:"assets"`
	} `json:"plan"`
}

// maxSummaryAssets is summary.v1's maxItems for plan.assets.
const maxSummaryAssets = 16

func (a *Agent) summary(ctx context.Context) (*summaryDoc, error) {
	var s summaryDoc
	if err := a.o.Indexer.get(ctx, "/v1/vaults/"+hexAddr(a.o.Vault)+"/summary", &s); err != nil {
		return nil, err
	}
	// The summary must be this vault's, on this chain.
	if s.ChainID != a.o.Chain.ChainID || string(s.Vault) != hexAddr(a.o.Vault) {
		return nil, errInvalid
	}
	if s.Plan != nil {
		if !s.planPairingValid() {
			return nil, errInvalid
		}
		if len(s.Plan.Assets) > maxSummaryAssets {
			return nil, errInvalid
		}
		for _, as := range s.Plan.Assets {
			if !as.valid() {
				return nil, errInvalid
			}
		}
	}
	return &s, nil
}

// planPairingValid applies summary.v1's plan rules: kind against farmhand, settings, settingsStatus and
// settingsInvalidCode, and state against activity and endReason.
func (s *summaryDoc) planPairingValid() bool {
	p := s.Plan
	switch p.Kind {
	case "byo":
		if p.Farmhand != nil || p.Settings != nil || p.SettingsStatus != nil || p.SettingsInvalidCode != nil {
			return false
		}
	case "hosted":
		if p.SettingsStatus == nil {
			return false
		}
		verified := *p.SettingsStatus == "verified"
		if verified != (p.Farmhand != nil) || verified != (p.Settings != nil) ||
			(*p.SettingsStatus == "invalid") != (p.SettingsInvalidCode != nil) {
			return false
		}
	default:
		return false
	}
	switch p.State {
	case "running":
		return p.Activity != nil && p.EndReason == nil
	case "finished":
		return p.Activity == nil && p.EndReason != nil
	default:
		return p.Activity == nil && p.EndReason == nil
	}
}

func strPtr[T ~string](v *T) *string {
	if v == nil {
		return nil
	}
	s := string(*v)
	return &s
}

func (a *Agent) vaultStatus(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in struct {
		Vault string `json:"vault"`
	}
	if terr := decodeArgs(args, &in); terr != nil {
		return nil, terr
	}
	head, terr := a.head(ctx)
	if terr != nil {
		return nil, terr
	}
	owner, err := a.owner(ctx)
	if err != nil {
		return nil, fail(CodeRPCUnavailable)
	}
	out := VaultStatus{
		ChainID:   a.o.Chain.ChainID,
		Vault:     hexAddr(a.o.Vault),
		Owner:     hexAddr(owner),
		Block:     head.Number.Uint64(),
		BlockTime: u64(head.Time),
		Balances:  []Balance{},
		Practice:  a.o.Practice,
		Manifest:  ManifestSource{Version: ManifestVersion, Factory: hexAddr(a.o.Chain.Factory), Binary: a.binary()},
	}
	if out.Balances, terr = a.balances(ctx, head.Time); terr != nil {
		return nil, terr
	}
	var known struct {
		Address Address `json:"address"`
	}
	switch err := a.o.Indexer.get(ctx, "/v1/vaults/"+hexAddr(a.o.Vault), &known); {
	case err == nil:
		v := string(known.Address) == hexAddr(a.o.Vault)
		out.FactoryVerified = &v
	case isIndexerCode(err, "unknown-vault"):
		v := false
		out.FactoryVerified = &v
	}

	fs := FarmhandState{Source: SourceUnavailable, ActiveAgentKind: "none", ActiveOperators: []string{}}
	grants, gerr := a.listGrants(ctx)
	if errors.Is(gerr, errInvalid) {
		fs.Source = SourceInvalid
	}
	if gerr == nil {
		out.Grants = []GrantRow{}
		var house, other bool
		for _, g := range grants {
			live := !g.Revoked && !g.Invalidated && g.Expiry >= head.Time
			out.Grants = append(out.Grants, GrantRow{
				GrantID: string(g.GrantID), Operator: string(g.Operator), OperatorKind: a.operatorKind(g.operator()),
				Adapter: string(g.Adapter), TokenIn: string(g.TokenIn), TokenOut: string(g.TokenOut),
				MaxAmountPerTradeRaw: string(g.MaxAmountPerTrade), TotalBudgetRaw: string(g.TotalBudget), SpentRaw: string(g.Spent),
				Expiry: u64(g.Expiry), Revoked: g.Revoked, Live: live,
				ReporterAuthorized: g.CurrentAuthorization != nil,
			})
			if !live {
				continue
			}
			op := string(g.Operator)
			if !slices.Contains(fs.ActiveOperators, op) {
				fs.ActiveOperators = append(fs.ActiveOperators, op)
			}
			if a.o.Chain.IsHouseOperator(g.operator()) {
				house = true
			} else {
				other = true
			}
		}
		switch {
		case house && other:
			fs.ActiveAgentKind = "mixed"
		case house:
			fs.ActiveAgentKind = "hosted"
		case other:
			fs.ActiveAgentKind = "byo"
		}
		fs.Source = SourceFallback
	}
	switch s, err := a.summary(ctx); {
	case err == nil:
		fs.Source = SourceSummary
		fs.ChainNote = strPtr(s.ChainNote)
		if p := s.Plan; p != nil {
			fs.PlanID, fs.PlanKind, fs.Farmhand = strPtr(&p.PlanID), strPtr(&p.Kind), strPtr(p.Farmhand)
			fs.SettingsStatus, fs.SettingsInvalidCode = strPtr(p.SettingsStatus), strPtr(p.SettingsInvalidCode)
			fs.StatusCode, fs.Activity, fs.EndReason = strPtr(&p.State), strPtr(p.Activity), strPtr(p.EndReason)
			if l := p.Liveness; l != nil {
				fs.Liveness = &Liveness{Status: string(l.Status), LastCheckAt: strPtr(l.LastCheckAt), NextCheckAt: strPtr(l.NextCheckAt)}
			}
			if p.Latest != nil {
				fs.LatestReasonCode = strPtr(&p.Latest.ReasonCode)
			}
		}
	case errors.Is(err, errInvalid):
		fs.Source = SourceInvalid
	}
	out.FarmhandState = fs
	if op := a.o.Keys.Operator(); op != nil {
		k := &AgentKey{Address: hexAddr(*op)}
		if bal, err := a.o.RPC.BalanceAt(ctx, *op, nil); err == nil {
			k.GasBalanceWei = decPtr(bal)
		}
		out.AgentOperator = k
	}
	if rp := a.o.Keys.Reporter(); rp != nil {
		out.AgentReporter = &AgentKey{Address: hexAddr(*rp)}
	}
	return out, nil
}

// balances reads every pinned token the vault allows or holds, with its Chainlink price when the vault's feed is the
// pinned one.
func (a *Agent) balances(ctx context.Context, now uint64) ([]Balance, *ToolError) {
	vc := a.vault()
	out := []Balance{}
	for _, t := range a.o.Chain.Tokens {
		bal, err := a.balanceOf(ctx, t.Address, a.o.Vault)
		if err != nil {
			return nil, fail(CodeRPCUnavailable)
		}
		cfg, err := vc.GetToken(ctx, t.Address)
		if err != nil {
			return nil, fail(CodeRPCUnavailable)
		}
		if !cfg.Allowed && bal.Sign() == 0 {
			continue
		}
		b := Balance{
			Symbol: t.Symbol, Token: hexAddr(t.Address), Decimals: t.Decimals,
			Allowed: cfg.Allowed, OracleCheckDisabled: cfg.OracleCheckDisabled,
			MaxSpreadBps: u64(uint64(cfg.MaxSpreadBps)), BalanceRaw: bal.String(), PriceStatus: PriceMissing,
		}
		if cfg.Feed == t.Feed && t.Feed != (common.Address{}) {
			rd, err := a.latestRound(ctx, t.Feed)
			if err == nil && rd.Answer.Sign() > 0 && rd.RoundID.Sign() > 0 && rd.UpdatedAt.Sign() > 0 && rd.UpdatedAt.IsUint64() {
				b.PriceE8, b.PriceRoundID, b.PriceUpdatedAt = decPtr(rd.Answer), decPtr(rd.RoundID), decPtr(rd.UpdatedAt)
				updated := rd.UpdatedAt.Uint64()
				fresh := cfg.MaxStaleness > 0 && rd.Answered.Cmp(rd.RoundID) >= 0 &&
					(updated >= now || now-updated <= uint64(cfg.MaxStaleness)) && updated <= now+futureSkewSeconds
				b.PriceStatus = PriceStale
				if fresh {
					b.PriceStatus = PriceFresh
					w := new(big.Int).Mul(bal, rd.Answer)
					w.Quo(w, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(t.Decimals)+2), nil))
					b.WorthUsdE6 = decPtr(w)
				}
			}
		}
		out = append(out, b)
	}
	return out, nil
}

func (a *Agent) binary() BinaryInfo {
	if a.o.Binary != nil {
		return a.o.Binary()
	}
	return BinaryInfo{Version: Version}
}
