package agent

import (
	"context"
	"encoding/json"
	"math/big"
	"slices"
	"sort"
	"strings"

	"github.com/ethereum/go-ethereum/common"
)

// Fill sources.
const (
	FillsFromLedger     = "fills"
	FillsFromExecutions = "executions"
)

// maxActivityGrants is the indexer's MaxFillGrants: the most grants one fills request may list.
const maxActivityGrants = 16

// DefaultActivityLimit is the default number of fills and of reports per grant.
const DefaultActivityLimit = 25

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

// GrantReports are the newest signed report records of one grant, oldest first, exactly as the indexer serves them.
type GrantReports struct {
	GrantID string            `json:"grantId"`
	Total   int               `json:"total"`
	Items   []json.RawMessage `json:"items"`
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
	// CostBasis is summary.v1 plan.assets verbatim: the indexer's costbasis book. null until /summary is served.
	CostBasis       []json.RawMessage `json:"costBasis"`
	CostBasisSource string            `json:"costBasisSource"`
	Reports         []GrantReports    `json:"reports"`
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
		return nil, fail(CodeIndexerUnavailable)
	}
	var ids []string
	switch {
	case in.GrantID != "":
		if _, terr := grantID(in.GrantID); terr != nil {
			return nil, terr
		}
		if !slices.ContainsFunc(grants, func(g indexerGrant) bool { return g.GrantID == in.GrantID }) {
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
			if op == nil || g.Operator == *op {
				ids = append(ids, g.GrantID)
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
	for _, id := range ids {
		r, terr := a.reports(ctx, id, limit)
		if terr != nil {
			return nil, terr
		}
		out.Reports = append(out.Reports, r)
	}
	if s, err := a.summary(ctx); err == nil {
		out.CostBasisSource = SourceSummary
		out.CostBasis = []json.RawMessage{}
		if s.Plan != nil {
			out.CostBasis = append(out.CostBasis, s.Plan.Assets...)
		}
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

type ledgerDoc struct {
	IndexedBlock uint64        `json:"indexedBlock"`
	Count        int           `json:"count"`
	Fingerprint  string        `json:"fingerprint"`
	ByGrant      []GrantTotals `json:"byGrant"`
	Fills        []struct {
		GrantID   string         `json:"grantId"`
		TokenIn   common.Address `json:"tokenIn"`
		TokenOut  common.Address `json:"tokenOut"`
		AmountIn  string         `json:"amountIn"`
		AmountOut string         `json:"amountOut"`
		Block     uint64         `json:"block"`
		BlockTime uint64         `json:"blockTime"`
		TxHash    common.Hash    `json:"txHash"`
		LogIndex  uint           `json:"logIndex"`
	} `json:"fills"`
}

type executionDoc struct {
	GrantID      string         `json:"grantId"`
	TokenIn      common.Address `json:"tokenIn"`
	TokenOut     common.Address `json:"tokenOut"`
	AmountIn     string         `json:"amountIn"`
	AmountOut    string         `json:"amountOut"`
	MinAmountOut string         `json:"minAmountOut"`
	Block        uint64         `json:"block"`
	BlockTime    uint64         `json:"blockTime"`
	TxHash       common.Hash    `json:"txHash"`
	LogIndex     uint           `json:"logIndex"`
}

// executionPage is the most executions the fallback reads per grant.
const executionPage = 200

// fills reads the grants' fills from /fills, or from /executions when the deployed indexer does not serve /fills yet.
func (a *Agent) fills(ctx context.Context, ids []string, limit int, out *Activity) *ToolError {
	base := "/v1/vaults/" + hexAddr(a.o.Vault)
	var l ledgerDoc
	err := a.o.Indexer.get(ctx, base+"/fills?grants="+strings.Join(ids, ","), &l)
	switch {
	case err == nil:
		out.FillsSource = FillsFromLedger
		out.FillCount = l.Count
		fp, ib := l.Fingerprint, l.IndexedBlock
		out.Fingerprint, out.IndexedBlock = &fp, &ib
		out.Totals = append([]GrantTotals{}, l.ByGrant...)
		for _, f := range l.Fills[max(0, len(l.Fills)-limit):] {
			out.Fills = append(out.Fills, ActivityFill{
				GrantID: f.GrantID, TxHash: f.TxHash.Hex(), Block: f.Block, BlockTime: u64(f.BlockTime), LogIndex: f.LogIndex,
				TokenIn: hexAddr(f.TokenIn), TokenOut: hexAddr(f.TokenOut), AmountIn: f.AmountIn, AmountOut: f.AmountOut,
			})
		}
		return nil
	case !notServed(err):
		return fail(CodeIndexerUnavailable)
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
			return fail(CodeIndexerUnavailable)
		}
		if page.Total > len(page.Items) {
			complete = false
			path += "&offset=" + itoa(page.Total-executionPage)
			if err := a.o.Indexer.get(ctx, path, &page); err != nil {
				return fail(CodeIndexerUnavailable)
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
				if e.GrantID != id {
					continue
				}
				x, y := parseUint(e.AmountIn), parseUint(e.AmountOut)
				if x == nil || y == nil {
					return fail(CodeIndexerUnavailable)
				}
				t.Count++
				in.Add(in, x)
				outSum.Add(outSum, y)
			}
			t.AmountIn, t.AmountOut = in.String(), outSum.String()
			out.Totals = append(out.Totals, t)
		}
	}
	for _, e := range all[max(0, len(all)-limit):] {
		min := e.MinAmountOut
		out.Fills = append(out.Fills, ActivityFill{
			GrantID: e.GrantID, TxHash: e.TxHash.Hex(), Block: e.Block, BlockTime: u64(e.BlockTime), LogIndex: e.LogIndex,
			TokenIn: hexAddr(e.TokenIn), TokenOut: hexAddr(e.TokenOut), AmountIn: e.AmountIn, AmountOut: e.AmountOut,
			MinAmountOut: &min,
		})
	}
	return nil
}

// reports reads the newest limit report records of one grant. The read API pages oldest first, so it reads the total
// and then the last page.
func (a *Agent) reports(ctx context.Context, id string, limit int) (GrantReports, *ToolError) {
	path := "/v1/vaults/" + hexAddr(a.o.Vault) + "/grants/" + id + "/reports?limit=" + itoa(limit)
	var page struct {
		Items []json.RawMessage `json:"items"`
		Total int               `json:"total"`
	}
	if err := a.o.Indexer.get(ctx, path, &page); err != nil {
		return GrantReports{}, fail(CodeIndexerUnavailable)
	}
	if page.Total > len(page.Items) {
		if err := a.o.Indexer.get(ctx, path+"&offset="+itoa(page.Total-limit), &page); err != nil {
			return GrantReports{}, fail(CodeIndexerUnavailable)
		}
	}
	items := page.Items
	if items == nil {
		items = []json.RawMessage{}
	}
	return GrantReports{GrantID: id, Total: page.Total, Items: items}, nil
}
