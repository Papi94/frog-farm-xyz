package agent

import (
	"context"
	"encoding/json"
	"math/big"
	"slices"
	"strings"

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
	Source          string    `json:"source"`
	ActiveAgentKind string    `json:"activeAgentKind"`
	ActiveOperators []string  `json:"activeOperators"`
	PlanID          *string   `json:"planId"`
	PlanKind        *string   `json:"planKind"`
	Farmhand        *string   `json:"farmhand"`
	StatusCode      *string   `json:"statusCode"`
	Activity        *string   `json:"activity"`
	EndReason       *string   `json:"endReason"`
	Liveness        *Liveness `json:"liveness"`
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
	Version string `json:"version"`
	Factory string `json:"factory"`
}

type indexerGrant struct {
	GrantID              string          `json:"grantId"`
	Operator             common.Address  `json:"operator"`
	Adapter              common.Address  `json:"adapter"`
	TokenIn              common.Address  `json:"tokenIn"`
	TokenOut             common.Address  `json:"tokenOut"`
	MaxAmountPerTrade    string          `json:"maxAmountPerTrade"`
	TotalBudget          string          `json:"totalBudget"`
	Spent                string          `json:"spent"`
	Expiry               uint64          `json:"expiry"`
	Revoked              bool            `json:"revoked"`
	CurrentAuthorization json.RawMessage `json:"currentAuthorization"`
}

// maxGrantPages bounds how many indexer pages of grants one call reads.
const maxGrantPages = 4

// listGrants reads every grant of the vault from the indexer, oldest first.
func (a *Agent) listGrants(ctx context.Context) ([]indexerGrant, error) {
	var all []indexerGrant
	offset := 0
	for range maxGrantPages {
		var page struct {
			Items      []indexerGrant `json:"items"`
			NextOffset *int           `json:"nextOffset"`
		}
		path := "/v1/vaults/" + hexAddr(a.o.Vault) + "/grants?limit=200&offset=" + itoa(offset)
		if err := a.o.Indexer.get(ctx, path, &page); err != nil {
			return nil, err
		}
		all = append(all, page.Items...)
		if page.NextOffset == nil {
			break
		}
		offset = *page.NextOffset
	}
	return all, nil
}

func itoa(n int) string { return big.NewInt(int64(n)).String() }

type summaryDoc struct {
	ChainNote *string `json:"chainNote"`
	Plan      *struct {
		PlanID    string    `json:"planId"`
		Kind      string    `json:"kind"`
		Farmhand  *string   `json:"farmhand"`
		State     string    `json:"state"`
		Activity  *string   `json:"activity"`
		EndReason *string   `json:"endReason"`
		Liveness  *Liveness `json:"liveness"`
		Latest    *struct {
			ReasonCode string `json:"reasonCode"`
		} `json:"latest"`
		Assets []json.RawMessage `json:"assets"`
	} `json:"plan"`
}

func (a *Agent) summary(ctx context.Context) (*summaryDoc, error) {
	var s summaryDoc
	if err := a.o.Indexer.get(ctx, "/v1/vaults/"+hexAddr(a.o.Vault)+"/summary", &s); err != nil {
		return nil, err
	}
	return &s, nil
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
		Manifest:  ManifestSource{Version: ManifestVersion, Factory: hexAddr(a.o.Chain.Factory)},
	}
	if out.Balances, terr = a.balances(ctx, head.Time); terr != nil {
		return nil, terr
	}
	var known struct {
		Address string `json:"address"`
	}
	switch err := a.o.Indexer.get(ctx, "/v1/vaults/"+hexAddr(a.o.Vault), &known); {
	case err == nil:
		v := strings.EqualFold(known.Address, a.o.Vault.Hex())
		out.FactoryVerified = &v
	case isIndexerCode(err, "unknown-vault"):
		v := false
		out.FactoryVerified = &v
	}

	fs := FarmhandState{Source: SourceUnavailable, ActiveAgentKind: "none", ActiveOperators: []string{}}
	grants, gerr := a.listGrants(ctx)
	if gerr == nil {
		out.Grants = []GrantRow{}
		var house, other bool
		for _, g := range grants {
			live := !g.Revoked && g.Expiry >= head.Time
			out.Grants = append(out.Grants, GrantRow{
				GrantID: g.GrantID, Operator: hexAddr(g.Operator), OperatorKind: a.operatorKind(g.Operator),
				Adapter: hexAddr(g.Adapter), TokenIn: hexAddr(g.TokenIn), TokenOut: hexAddr(g.TokenOut),
				MaxAmountPerTradeRaw: g.MaxAmountPerTrade, TotalBudgetRaw: g.TotalBudget, SpentRaw: g.Spent,
				Expiry: u64(g.Expiry), Revoked: g.Revoked, Live: live,
				ReporterAuthorized: len(g.CurrentAuthorization) > 0 && string(g.CurrentAuthorization) != "null",
			})
			if !live {
				continue
			}
			op := hexAddr(g.Operator)
			if !slices.Contains(fs.ActiveOperators, op) {
				fs.ActiveOperators = append(fs.ActiveOperators, op)
			}
			if a.o.Chain.IsHouseOperator(g.Operator) {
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
	if s, err := a.summary(ctx); err == nil {
		fs.Source = SourceSummary
		fs.ChainNote = s.ChainNote
		if p := s.Plan; p != nil {
			fs.PlanID, fs.PlanKind, fs.Farmhand = &p.PlanID, &p.Kind, p.Farmhand
			fs.StatusCode, fs.Activity, fs.EndReason, fs.Liveness = &p.State, p.Activity, p.EndReason, p.Liveness
			if p.Latest != nil {
				fs.LatestReasonCode = &p.Latest.ReasonCode
			}
		}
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
