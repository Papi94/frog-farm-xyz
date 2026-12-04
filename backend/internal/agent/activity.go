package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"slices"
	"sort"
	"strings"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// Fill sources.
const (
	FillsFromLedger     = "fills"
	FillsFromExecutions = "executions"
)

// Bounds on activity.
const (
	// maxActivityGrants is the indexer's MaxFillGrants: the most grants one fills request may list.
	maxActivityGrants = 16
	// DefaultActivityLimit is the default number of fills and of reports per grant.
	DefaultActivityLimit = 25
	// MaxActivityReports caps the report records in one answer across all grants.
	MaxActivityReports = 100
	// maxLedgerFills bounds a /fills answer.
	maxLedgerFills = 10_000
)

// ActivityFill is one Executed event.
type ActivityFill struct {
	GrantID   string `json:"grantId"`
	TxHash    string `json:"txHash"`
	Block     uint64 `json:"block"`
	BlockTime string `json:"blockTime"`
	LogIndex  uint   `json:"logIndex"`
	TokenIn   string `json:"tokenIn"`
	TokenOut  string `json:"tokenOut"`
	AmountIn  string `json:"amountIn"`
	AmountOut string `json:"amountOut"`
	// MinAmountOut is null when the fills ledger served the fill: it does not carry it.
	MinAmountOut *string `json:"minAmountOut"`
}

// GrantTotals are exact sums over every fill of one grant.
type GrantTotals struct {
	GrantID   string `json:"grantId"`
	Count     int    `json:"count"`
	AmountIn  string `json:"amountIn"`
	AmountOut string `json:"amountOut"`
}

// ReportItem is one signed report whose reporter signature, payload hash, and operator authorization the agent
// verified itself. Every field is re-rendered from the verified values. PayloadBase64 holds the signed payload bytes;
// they are the reporter's own words and are untrusted.
type ReportItem struct {
	GrantID       string `json:"grantId"`
	Sequence      string `json:"sequence"`
	IssuedAt      string `json:"issuedAt"`
	Kind          string `json:"kind"`
	Operator      string `json:"operator"`
	Reporter      string `json:"reporter"`
	PayloadHash   string `json:"payloadHash"`
	Signature     string `json:"signature"`
	PayloadBase64 string `json:"payloadBase64"`
}

// GrantReports are the newest verified report records of one grant, oldest first. Dropped counts records the agent
// could not verify; they are left out. GrantOperator and GrantRevoked are read from the vault on chain: every kept
// report's operator is the grant's operator. A revoked grant's reports stay listed, since the chain does not say when
// it was revoked; the reporter's signature still binds each one.
type GrantReports struct {
	GrantID       string       `json:"grantId"`
	GrantOperator string       `json:"grantOperator"`
	GrantRevoked  bool         `json:"grantRevoked"`
	Total         int          `json:"total"`
	Dropped       int          `json:"dropped"`
	Items         []ReportItem `json:"items"`
}

// Book is summary.v1's costbasis book, re-rendered from checked values.
type Book struct {
	Fills                int     `json:"fills"`
	Fingerprint          string  `json:"fingerprint"`
	Units                string  `json:"units"`
	Cost                 string  `json:"cost"`
	Bought               string  `json:"bought"`
	Sold                 string  `json:"sold"`
	Realized             string  `json:"realized"`
	AvgCostE8            *string `json:"avgCostE8"`
	BasisE8              *string `json:"basisE8"`
	ValueE8              *string `json:"valueE8"`
	UpBps                *string `json:"upBps"`
	ResultSinceHireUsdE6 string  `json:"resultSinceHireUsdE6"`
	VaultHoldsRaw        string  `json:"vaultHoldsRaw"`
	Oversell             bool    `json:"oversell"`
}

// TakeProfit is summary.v1's Trench Digger take-profit progress.
type TakeProfit struct {
	UpPct         int    `json:"upPct"`
	TargetBps     string `json:"targetBps"`
	Reached       bool   `json:"reached"`
	SellAmountRaw string `json:"sellAmountRaw"`
	Finished      bool   `json:"finished"`
}

// AssetPrice is the cached Chainlink round the book was valued at.
type AssetPrice struct {
	AssetE8   string `json:"assetE8"`
	StableE8  string `json:"stableE8"`
	RoundID   string `json:"roundId"`
	UpdatedAt string `json:"updatedAt"`
}

// CostBasisAsset is one plan asset's book. Token symbols and decimals come from the manifest.
type CostBasisAsset struct {
	Asset      TokenRef    `json:"asset"`
	Stable     TokenRef    `json:"stable"`
	Book       *Book       `json:"book"`
	TakeProfit *TakeProfit `json:"takeProfit"`
	Price      *AssetPrice `json:"price"`
}

type summaryAsset struct {
	Asset struct {
		Address Address `json:"address"`
	} `json:"asset"`
	Stable struct {
		Address Address `json:"address"`
	} `json:"stable"`
	Book *struct {
		Fills                int   `json:"fills"`
		Fingerprint          Hash  `json:"fingerprint"`
		Units                Uint  `json:"units"`
		Cost                 Uint  `json:"cost"`
		Bought               Uint  `json:"bought"`
		Sold                 Uint  `json:"sold"`
		Realized             Int   `json:"realized"`
		AvgCostE8            *Uint `json:"avgCostE8"`
		BasisE8              *Uint `json:"basisE8"`
		ValueE8              *Uint `json:"valueE8"`
		UpBps                *Int  `json:"upBps"`
		ResultSinceHireUsdE6 Int   `json:"resultSinceHireUsdE6"`
		VaultHoldsRaw        Uint  `json:"vaultHoldsRaw"`
		Oversell             bool  `json:"oversell"`
	} `json:"book"`
	TakeProfit *struct {
		UpPct         int  `json:"upPct"`
		TargetBps     Uint `json:"targetBps"`
		Reached       bool `json:"reached"`
		SellAmountRaw Uint `json:"sellAmountRaw"`
		Finished      bool `json:"finished"`
	} `json:"takeProfit"`
	Price *struct {
		AssetE8   Uint     `json:"assetE8"`
		StableE8  Uint     `json:"stableE8"`
		RoundID   Uint     `json:"roundId"`
		UpdatedAt UnixTime `json:"updatedAt"`
	} `json:"price"`
}

// valid checks the integer ranges the string types cannot.
func (s summaryAsset) valid() bool {
	if s.Asset.Address == "" || s.Stable.Address == "" {
		return false
	}
	if s.Book != nil && (s.Book.Fills < 0 || s.Book.Fills > maxLedgerFills) {
		return false
	}
	if s.TakeProfit != nil && (s.TakeProfit.UpPct < 5 || s.TakeProfit.UpPct > 500) {
		return false
	}
	return true
}

func (a *Agent) costBasisAsset(s summaryAsset) CostBasisAsset {
	out := CostBasisAsset{
		Asset:  a.tokenRef(common.HexToAddress(string(s.Asset.Address))),
		Stable: a.tokenRef(common.HexToAddress(string(s.Stable.Address))),
	}
	if b := s.Book; b != nil {
		out.Book = &Book{
			Fills: b.Fills, Fingerprint: string(b.Fingerprint), Units: string(b.Units), Cost: string(b.Cost),
			Bought: string(b.Bought), Sold: string(b.Sold), Realized: string(b.Realized),
			AvgCostE8: strPtr(b.AvgCostE8), BasisE8: strPtr(b.BasisE8), ValueE8: strPtr(b.ValueE8), UpBps: strPtr(b.UpBps),
			ResultSinceHireUsdE6: string(b.ResultSinceHireUsdE6), VaultHoldsRaw: string(b.VaultHoldsRaw), Oversell: b.Oversell,
		}
	}
	if t := s.TakeProfit; t != nil {
		out.TakeProfit = &TakeProfit{UpPct: t.UpPct, TargetBps: string(t.TargetBps), Reached: t.Reached,
			SellAmountRaw: string(t.SellAmountRaw), Finished: t.Finished}
	}
	if p := s.Price; p != nil {
		out.Price = &AssetPrice{AssetE8: string(p.AssetE8), StableE8: string(p.StableE8), RoundID: string(p.RoundID),
			UpdatedAt: string(p.UpdatedAt)}
	}
	return out
}

// Activity is the activity result.
type Activity struct {
	Grants      []string `json:"grants"`
	Truncated   bool     `json:"truncated"`
	FillsSource string   `json:"fillsSource"`
	// FillCount counts every fill of the grants; Fills holds the newest limit of them, oldest first.
	FillCount    int            `json:"fillCount"`
	Fingerprint  *string        `json:"fingerprint"`
	IndexedBlock *uint64        `json:"indexedBlock"`
	Fills        []ActivityFill `json:"fills"`
	// Totals is null when the fallback could not read every fill.
	Totals []GrantTotals `json:"totals"`
	// CostBasis is the indexer's costbasis book per plan asset (summary.v1 plan.assets). null until /summary is served.
	CostBasis       []CostBasisAsset `json:"costBasis"`
	CostBasisSource string           `json:"costBasisSource"`
	Reports         []GrantReports   `json:"reports"`
	// ReportsTruncated is set when MaxActivityReports cut the reports short.
	ReportsTruncated bool `json:"reportsTruncated"`
}

type activityArgs struct {
	Vault    string `json:"vault"`
	GrantID  string `json:"grantId"`
	Operator string `json:"operator"`
	Limit    *int   `json:"limit"`
}

func (a *Agent) activity(ctx context.Context, args json.RawMessage) (any, *ToolError) {
	var in activityArgs
	if terr := decodeArgs(args, &in); terr != nil {
		return nil, terr
	}
	limit := DefaultActivityLimit
	if in.Limit != nil {
		limit = *in.Limit
	}
	grants, err := a.listGrants(ctx)
	if err != nil {
		return nil, indexerCode(err)
	}
	var ids []string
	switch {
	case in.GrantID != "":
		if _, terr := grantID(in.GrantID); terr != nil {
			return nil, terr
		}
		if !slices.ContainsFunc(grants, func(g indexerGrant) bool { return string(g.GrantID) == in.GrantID }) {
			return nil, &ToolError{Code: CodeUnknownGrant, Field: "/grantId"}
		}
		ids = []string{in.GrantID}
	default:
		var op *common.Address
		if in.Operator != "" {
			x := common.HexToAddress(in.Operator)
			op = &x
		} else {
			op = a.o.Keys.Operator()
		}
		for _, g := range grants {
			if (op == nil || g.operator() == *op) && !slices.Contains(ids, string(g.GrantID)) {
				ids = append(ids, string(g.GrantID))
			}
		}
	}
	sortIDs(ids)
	out := Activity{Grants: []string{}, Fills: []ActivityFill{}, Reports: []GrantReports{}, CostBasisSource: SourceUnavailable}
	if len(ids) > maxActivityGrants {
		ids, out.Truncated = ids[len(ids)-maxActivityGrants:], true
	}
	out.Grants = append(out.Grants, ids...)
	if len(ids) == 0 {
		out.FillsSource = FillsFromLedger
		out.Totals = []GrantTotals{}
		return out, nil
	}
	if terr := a.fills(ctx, ids, limit, &out); terr != nil {
		return nil, terr
	}
	budget := MaxActivityReports
	for _, id := range ids {
		r, terr := a.reports(ctx, id, min(limit, budget))
		if terr != nil {
			return nil, terr
		}
		budget -= len(r.Items)
		out.Reports = append(out.Reports, r)
		if budget <= 0 {
			out.ReportsTruncated = id != ids[len(ids)-1]
			break
		}
	}
	switch s, err := a.summary(ctx); {
	case err == nil:
		out.CostBasisSource = SourceSummary
		out.CostBasis = []CostBasisAsset{}
		if s.Plan != nil {
			for _, as := range s.Plan.Assets {
				out.CostBasis = append(out.CostBasis, a.costBasisAsset(as))
			}
		}
	case errors.Is(err, errInvalid):
		out.CostBasisSource = SourceInvalid
	}
	return out, nil
}

// sortIDs orders decimal grant IDs by value.
func sortIDs(ids []string) {
	sort.Slice(ids, func(i, j int) bool {
		if len(ids[i]) != len(ids[j]) {
			return len(ids[i]) < len(ids[j])
		}
		return ids[i] < ids[j]
	})
}

type grantTotalsDoc struct {
	GrantID   GrantID `json:"grantId"`
	Count     int     `json:"count"`
	AmountIn  Uint    `json:"amountIn"`
	AmountOut Uint    `json:"amountOut"`
}

type ledgerDoc struct {
	IndexedBlock uint64           `json:"indexedBlock"`
	Count        int              `json:"count"`
	Fingerprint  Hash             `json:"fingerprint"`
	ByGrant      []grantTotalsDoc `json:"byGrant"`
	Fills        []struct {
		GrantID   GrantID `json:"grantId"`
		TokenIn   Address `json:"tokenIn"`
		TokenOut  Address `json:"tokenOut"`
		AmountIn  Uint    `json:"amountIn"`
		AmountOut Uint    `json:"amountOut"`
		Block     uint64  `json:"block"`
		BlockTime uint64  `json:"blockTime"`
		TxHash    Hash    `json:"txHash"`
		LogIndex  uint    `json:"logIndex"`
	} `json:"fills"`
}

type executionDoc struct {
	GrantID      GrantID `json:"grantId"`
	TokenIn      Address `json:"tokenIn"`
	TokenOut     Address `json:"tokenOut"`
	AmountIn     Uint    `json:"amountIn"`
	AmountOut    Uint    `json:"amountOut"`
	MinAmountOut Uint    `json:"minAmountOut"`
	Block        uint64  `json:"block"`
	BlockTime    uint64  `json:"blockTime"`
	TxHash       Hash    `json:"txHash"`
	LogIndex     uint    `json:"logIndex"`
}

// executionPage is the most executions the fallback reads per grant.
const executionPage = 200

// fills reads the grants' fills from /fills, or from /executions when the deployed indexer does not serve /fills yet.
// Only fills of the requested grants are kept.
func (a *Agent) fills(ctx context.Context, ids []string, limit int, out *Activity) *ToolError {
	base := "/v1/vaults/" + hexAddr(a.o.Vault)
	var l ledgerDoc
	err := a.o.Indexer.get(ctx, base+"/fills?grants="+strings.Join(ids, ","), &l)
	switch {
	case err == nil:
		if l.Count < 0 || len(l.Fills) > maxLedgerFills || len(l.ByGrant) > maxActivityGrants {
			return fail(CodeIndexerInvalid)
		}
		out.FillsSource = FillsFromLedger
		out.FillCount = l.Count
		fp, ib := string(l.Fingerprint), l.IndexedBlock
		out.Fingerprint, out.IndexedBlock = &fp, &ib
		out.Totals = []GrantTotals{}
		for _, t := range l.ByGrant {
			if !slices.Contains(ids, string(t.GrantID)) || t.Count < 0 {
				return fail(CodeIndexerInvalid)
			}
			out.Totals = append(out.Totals, GrantTotals{GrantID: string(t.GrantID), Count: t.Count, AmountIn: string(t.AmountIn), AmountOut: string(t.AmountOut)})
		}
		for _, f := range l.Fills[max(0, len(l.Fills)-limit):] {
			if !slices.Contains(ids, string(f.GrantID)) {
				return fail(CodeIndexerInvalid)
			}
			out.Fills = append(out.Fills, ActivityFill{
				GrantID: string(f.GrantID), TxHash: string(f.TxHash), Block: f.Block, BlockTime: u64(f.BlockTime), LogIndex: f.LogIndex,
				TokenIn: string(f.TokenIn), TokenOut: string(f.TokenOut), AmountIn: string(f.AmountIn), AmountOut: string(f.AmountOut),
			})
		}
		return nil
	case !notServed(err):
		return indexerCode(err)
	}
	out.FillsSource = FillsFromExecutions
	var all []executionDoc
	complete := true
	for _, id := range ids {
		var page struct {
			Items []executionDoc `json:"items"`
			Total int            `json:"total"`
		}
		path := base + "/executions?grantId=" + id + "&limit=" + itoa(executionPage)
		if err := a.o.Indexer.get(ctx, path, &page); err != nil {
			return indexerCode(err)
		}
		if page.Total > len(page.Items) {
			complete = false
			path += "&offset=" + itoa(page.Total-executionPage)
			if err := a.o.Indexer.get(ctx, path, &page); err != nil {
				return indexerCode(err)
			}
		}
		if len(page.Items) > executionPage || page.Total < len(page.Items) {
			return fail(CodeIndexerInvalid)
		}
		for _, e := range page.Items {
			if string(e.GrantID) != id {
				return fail(CodeIndexerInvalid)
			}
		}
		out.FillCount += page.Total
		all = append(all, page.Items...)
	}
	sort.SliceStable(all, func(i, j int) bool {
		if all[i].Block != all[j].Block {
			return all[i].Block < all[j].Block
		}
		return all[i].LogIndex < all[j].LogIndex
	})
	if complete {
		out.Totals = []GrantTotals{}
		for _, id := range ids {
			t := GrantTotals{GrantID: id}
			in, outSum := new(big.Int), new(big.Int)
			for _, e := range all {
				if string(e.GrantID) != id {
					continue
				}
				t.Count++
				in.Add(in, parseUint(string(e.AmountIn)))
				outSum.Add(outSum, parseUint(string(e.AmountOut)))
			}
			t.AmountIn, t.AmountOut = in.String(), outSum.String()
			out.Totals = append(out.Totals, t)
		}
	}
	for _, e := range all[max(0, len(all)-limit):] {
		min := string(e.MinAmountOut)
		out.Fills = append(out.Fills, ActivityFill{
			GrantID: string(e.GrantID), TxHash: string(e.TxHash), Block: e.Block, BlockTime: u64(e.BlockTime), LogIndex: e.LogIndex,
			TokenIn: string(e.TokenIn), TokenOut: string(e.TokenOut), AmountIn: string(e.AmountIn), AmountOut: string(e.AmountOut),
			MinAmountOut: &min,
		})
	}
	return nil
}

// reportRecord is report-record.v1 as the read API serves it. The agent re-verifies each one.
type reportRecord struct {
	SchemaVersion string               `json:"schemaVersion"`
	ChainID       uint64               `json:"chainId"`
	Report        report.ReportMessage `json:"report"`
	Signature     string               `json:"signature"`
	PayloadBase64 string               `json:"payloadBase64"`
	Authorization struct {
		Authorization report.AuthorizationMessage `json:"authorization"`
		Signature     string                      `json:"signature"`
	} `json:"authorization"`
}

// verifyRecord checks the reporter's signature and payload hash, the operator's authorization of that reporter, that
// the record is for this chain, vault, and grant, that its kind is a report kind, and, against the grant read on
// chain, that its operator is the grant's operator and it was issued by the grant's expiry. It returns the item
// re-rendered from the verified values.
func (a *Agent) verifyRecord(rec reportRecord, grant string, onchain vault.Grant) (ReportItem, bool) {
	vr, err := report.ReportRequest{SchemaVersion: rec.SchemaVersion, ChainID: rec.ChainID, Report: rec.Report,
		Signature: rec.Signature, PayloadBase64: rec.PayloadBase64}.Verify()
	if err != nil {
		return ReportItem{}, false
	}
	va, err := report.AuthorizationRequest{SchemaVersion: rec.SchemaVersion, ChainID: rec.ChainID,
		Authorization: rec.Authorization.Authorization, Signature: rec.Authorization.Signature}.Verify()
	if err != nil || report.Covers(va, vr) != nil {
		return ReportItem{}, false
	}
	r := vr.Report
	if vr.ChainID != a.o.Chain.ChainID || r.Vault != a.o.Vault || r.GrantID.String() != grant || !report.ValidKind(r.Kind) {
		return ReportItem{}, false
	}
	if !onchain.Exists() || r.Operator != onchain.Operator || va.Authorization.Operator != onchain.Operator || r.IssuedAt > onchain.Expiry {
		return ReportItem{}, false
	}
	return ReportItem{
		GrantID: r.GrantID.String(), Sequence: u64(r.Sequence), IssuedAt: u64(r.IssuedAt), Kind: r.Kind,
		Operator: hexAddr(r.Operator), Reporter: hexAddr(r.Reporter), PayloadHash: r.PayloadHash.Hex(),
		Signature: "0x" + common.Bytes2Hex(vr.Signature[:]), PayloadBase64: base64.StdEncoding.EncodeToString(vr.Payload),
	}, true
}

// reports reads the newest limit report records of one grant and keeps those that verify. The read API pages oldest
// first, so it reads the total and then the last page.
func (a *Agent) reports(ctx context.Context, id string, limit int) (GrantReports, *ToolError) {
	path := "/v1/vaults/" + hexAddr(a.o.Vault) + "/grants/" + id + "/reports?limit=" + itoa(limit)
	var page struct {
		Items []reportRecord `json:"items"`
		Total int            `json:"total"`
	}
	if err := a.o.Indexer.get(ctx, path, &page); err != nil {
		return GrantReports{}, indexerCode(err)
	}
	if page.Total > len(page.Items) {
		if err := a.o.Indexer.get(ctx, path+"&offset="+itoa(page.Total-limit), &page); err != nil {
			return GrantReports{}, indexerCode(err)
		}
	}
	if page.Total < 0 {
		return GrantReports{}, fail(CodeIndexerInvalid)
	}
	recs := page.Items[max(0, len(page.Items)-limit):]
	n, terr := grantID(id)
	if terr != nil {
		return GrantReports{}, fail(CodeIndexerInvalid)
	}
	g, err := a.vault().GetGrant(ctx, n)
	if err != nil {
		return GrantReports{}, fail(CodeRPCUnavailable)
	}
	out := GrantReports{GrantID: id, GrantOperator: hexAddr(g.Operator), GrantRevoked: g.Revoked, Total: page.Total, Items: []ReportItem{}}
	for _, rec := range recs {
		if item, ok := a.verifyRecord(rec, id, g); ok {
			out.Items = append(out.Items, item)
		} else {
			out.Dropped++
		}
	}
	return out, nil
}
