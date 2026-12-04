package store_test

import (
	"context"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// realHire replays testdata/hedera-296-hire.json (see TestRealHederaHire) with the given settings transactions.
func realHire(t *testing.T, txs []store.TxFact) (*store.Store, common.Address) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "hedera-296-hire.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Factory common.Address `json:"factory"`
		Vault   common.Address `json:"vault"`
		Logs    []struct {
			Address   common.Address `json:"address"`
			Topics    []common.Hash  `json:"topics"`
			Data      hexutil.Bytes  `json:"data"`
			Block     uint64         `json:"block"`
			BlockHash common.Hash    `json:"blockHash"`
			BlockTime uint64         `json:"blockTime"`
			TxHash    common.Hash    `json:"txHash"`
			TxIndex   uint           `json:"txIndex"`
			LogIndex  uint           `json:"logIndex"`
		} `json:"logs"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	const from, to = 43917546, 43918200
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: 296, Factory: doc.Factory, StartBlock: from}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	tusdc := common.HexToAddress("0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb")
	st.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{house}, Stables: []store.Stable{{Address: tusdc, Decimals: 6}}})
	batch := store.ChainBatch{From: from, To: to, ToHash: it.BlockHash(to), Txs: txs}
	for _, l := range doc.Logs {
		batch.Logs = append(batch.Logs, store.RawLog{Address: l.Address, Topics: l.Topics, Data: l.Data, Block: l.Block,
			BlockHash: l.BlockHash, BlockTime: l.BlockTime, TxHash: l.TxHash, TxIndex: l.TxIndex, Index: l.LogIndex})
	}
	if err := st.CommitChain(batch, true); err != nil {
		t.Fatal(err)
	}
	return st, doc.Vault
}

// TestSummaryRealHederaVault: the summary and history of a real Hedera testnet vault validate against summary.v1
// and history.v1. Its two hires carry no settings suffix, and the second stacks on the first.
func TestSummaryRealHederaVault(t *testing.T) {
	st, v := realHire(t, nil)
	cfg := store.SummaryConfig{Testnet: true}
	sum, found, err := st.Summary(context.Background(), v, 1796388900, cfg)
	if !found || err != nil {
		t.Fatalf("summary %v %v", found, err)
	}
	validate(t, compileSchema(t, "indexer/summary.v1.schema.json"), sum)
	p := sum.Plan
	if p == nil || p.Kind != store.PlanHosted || p.Farmhand != nil || p.Settings != nil || p.SettingsStatus == nil ||
		*p.SettingsStatus != store.SettingsMissing || p.SettingsInvalidCode != nil ||
		sum.Overlap == nil || len(sum.Overlap.Plans) != 2 || len(sum.PreviousPlans) != 1 ||
		sum.Money.NativeExcluded.Symbol != "HBAR" || !sum.Money.Pricing.Partial {
		t.Fatalf("summary %+v", sum)
	}
	for _, rng := range []string{store.Range24h, store.Range7d, store.Range30d, store.RangeAll} {
		h, found, err := st.History(context.Background(), v, rng, 1796388900, cfg)
		if !found || err != nil {
			t.Fatalf("history %v %v", found, err)
		}
		validate(t, compileSchema(t, "indexer/history.v1.schema.json"), h)
		kinds := map[string]int{}
		for _, m := range h.Markers {
			kinds[m.Kind]++
		}
		if rng == store.RangeAll && kinds[store.MarkerHire] != 2 {
			t.Errorf("markers %v", kinds)
		}
	}
}

// TestSummaryInvalidSettings: a hosted hire whose settings suffix fails verification has no farmhand or settings.
func TestSummaryInvalidSettings(t *testing.T) {
	second := common.HexToHash("0x53592bdcecfb9f4f3ed76ecd826b31f345f2fb8c55255ad4593eee0b764952dd")
	doc := `{"schemaVersion":"2","farmhand":"trench-digger","rulebook":"trench-digger-2.0.0","chainId":296,` +
		`"stable":"0x600d1f5c7116e9b9001fd8d633446f902c8be5fb","assets":["0x5f6fcb60b25a0835c7c2e4bfaa1de8fa440aa8b7"],` +
		`"triggers":[{"kind":"drop24hPct","pct":5}],"buySize":"10","cooldownHours":6,"maxBuysPerDay":4,` +
		`"priceSource":"coinbase","maxSourceGapPct":2,"exit":{"mode":"hold"}}`
	canonical, err := settings.Canonical([]byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	suffix, err := settings.EncodeSuffix(canonical)
	if err != nil {
		t.Fatal(err)
	}
	// The vault owner is read from the replay's VaultCreated log; settings bind to it.
	st0, v := realHire(t, nil)
	info, _ := st0.Vault(v)
	to := v
	st, _ := realHire(t, []store.TxFact{{Vault: v, Hash: second, Block: 43918172, From: info.Owner, To: &to, Status: 1, Suffix: suffix}})
	vs, _ := st.Settings(v, store.Page{Limit: 10})
	if len(vs.History) != 1 || vs.History[0].Status != settings.StatusInvalid || vs.History[0].Error == "" {
		t.Fatalf("settings %+v", vs.History)
	}
	sum, _, err := st.Summary(context.Background(), v, 1796388900, store.SummaryConfig{Testnet: true})
	if err != nil {
		t.Fatal(err)
	}
	validate(t, compileSchema(t, "indexer/summary.v1.schema.json"), sum)
	if p := sum.Plan; p.Farmhand != nil || p.Settings != nil || p.SettingsStatus == nil || *p.SettingsStatus != store.SettingsInvalid ||
		p.SettingsInvalidCode == nil || *p.SettingsInvalidCode != vs.History[0].Error {
		t.Fatalf("plan %+v", p)
	}
}

// TestBookClampsOversell: an oversold book is costbasis.Compute's fold with the sell clamped to the position, and
// the avg-cost fields are null.
func TestBookClampsOversell(t *testing.T) {
	b := func(v int64) *big.Int { return big.NewInt(v) }
	pr := costbasis.Prices{AssetE8: 5_000_000_000_000, StableE8: 100_000_000, AssetDecimals: 8, StableDecimals: 6}
	fills := []costbasis.Fill{{Side: costbasis.Buy, Paid: b(50_000_000), Got: b(100_000)},
		{Side: costbasis.Sell, Paid: b(150_000), Got: b(80_000_000)},
		{Side: costbasis.Buy, Paid: b(20_000_000), Got: b(40_000)}}
	bk, pos, _, err := store.Book(fills, pr, 0)
	if err != nil {
		t.Fatal(err)
	}
	// The sell takes the whole 100000 position and its 50 USDC cost: realized 80 − 50 = 30 USDC.
	if !bk.Oversell || bk.Units != "40000" || bk.Cost != "20000000" || bk.Realized != "30000000" || bk.Sold != "150000" ||
		bk.Bought != "140000" || bk.AvgCostE8 != nil || bk.BasisE8 != nil || bk.UpBps != nil || *bk.ValueE8 != "2000000000" ||
		pos.Units.String() != "40000" {
		t.Fatalf("book %+v", bk)
	}
	// result = (80 − 70) USDC + (140000 − 150000) × $50,000 / 1e8 = 10 − 5 = $5.
	if bk.ResultSinceHireUsdE6 != "5000000" {
		t.Fatalf("result %s", bk.ResultSinceHireUsdE6)
	}
	// Without an oversell the book is exactly costbasis.
	bk, pos, prog, err := store.Book(fills[:1], pr, 10)
	want, _ := costbasis.Compute(fills[:1])
	if err != nil || bk.Oversell || pos.Cost.Cmp(want.Cost) != 0 || *bk.AvgCostE8 != big.NewInt(prog.AvgCostE8).String() {
		t.Fatalf("book %+v %v", bk, err)
	}
}

// TestHistoryTimes: at most 240 strictly increasing points ending at to.
func TestHistoryTimes(t *testing.T) {
	for _, c := range []struct{ from, to uint64 }{{0, 0}, {5, 5}, {0, 1}, {0, 239}, {0, 240}, {100, 7 * 86400}, {0, 30*86400 + 7}} {
		ts := store.HistoryTimes(c.from, c.to)
		if len(ts) == 0 || len(ts) > 240 || ts[len(ts)-1] != c.to || ts[0] != min(c.from, c.to) {
			t.Fatalf("%v: %d points %v…", c, len(ts), ts[:min(3, len(ts))])
		}
		for i := 1; i < len(ts); i++ {
			if ts[i] <= ts[i-1] {
				t.Fatalf("%v: not increasing at %d", c, i)
			}
		}
	}
}

// TestLaterInvalidSettings: a later invalid settings record for the plan's Farmhand makes a verified plan invalid
// with its code; one that is not the owner's settings transaction at all (tx-failed) or names another Farmhand does
// not, and a later valid record restores verified.
func TestLaterInvalidSettings(t *testing.T) {
	hire := common.HexToHash("0x01")
	op := house
	base := store.PlanInput{Now: 2000, HouseOperators: []common.Address{op},
		Grants: []store.PlanGrantInput{{GrantID: "1", Operator: op, TokenIn: common.HexToAddress("0xa"), TokenOut: common.HexToAddress("0xb"),
			MaxAmountPerTrade: big.NewInt(1), TotalBudget: big.NewInt(100), Spent: big.NewInt(0), Expiry: 9999,
			CreatedTx: hire, CreatedBlock: 10, CreatedAt: 1000}}}
	valid := func(tx byte, block uint64) store.PlanSettingsInput {
		return store.PlanSettingsInput{Status: settings.StatusValid, TxHash: common.Hash{tx}, Block: block, Farmhand: "trench-digger",
			Schema: "trench-digger.v2", SettingsHash: common.Hash{0xee, tx}}
	}
	invalid := func(tx byte, block uint64, fh, code string) store.PlanSettingsInput {
		return store.PlanSettingsInput{Status: settings.StatusInvalid, Error: code, TxHash: common.Hash{tx}, Block: block, Farmhand: fh}
	}
	h := valid(0, 10)
	h.TxHash = hire
	for _, c := range []struct {
		name       string
		later      []store.PlanSettingsInput
		status     string
		code, farm string
	}{
		{"none", nil, store.SettingsVerified, "", "trench-digger"},
		{"later invalid", []store.PlanSettingsInput{invalid(2, 12, "trench-digger", "buy-not-granted")}, store.SettingsInvalid, "buy-not-granted", ""},
		{"tx failed", []store.PlanSettingsInput{invalid(2, 12, "trench-digger", settings.CodeTxFailed)}, store.SettingsVerified, "", "trench-digger"},
		{"other farmhand", []store.PlanSettingsInput{invalid(2, 12, "weathervane", "buy-not-granted")}, store.SettingsVerified, "", "trench-digger"},
		{"fixed later", []store.PlanSettingsInput{invalid(2, 12, "trench-digger", "buy-not-granted"), valid(3, 13)}, store.SettingsVerified, "", "trench-digger"},
	} {
		in := base
		in.Settings = append([]store.PlanSettingsInput{h}, c.later...)
		p := store.EvaluatePlans(in).Current
		if p.SettingsStatus != c.status || p.SettingsInvalidCode != c.code || p.Farmhand != c.farm ||
			(c.status == store.SettingsVerified) != (p.SettingsHash != nil) {
			t.Errorf("%s: %s %q %q hash %v", c.name, p.SettingsStatus, p.SettingsInvalidCode, p.Farmhand, p.SettingsHash)
		}
	}
}
