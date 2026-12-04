package fleet

import (
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"math/big"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/trenchdigger"
	"github.com/Papi94/frog-farm-xyz/backend/internal/catalog"
	"github.com/Papi94/frog-farm-xyz/backend/internal/fills"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

type v2Field struct {
	Key      string `json:"key"`
	Kind     string `json:"kind"`
	Value    string `json:"value"`
	Decimals *int   `json:"decimals"`
	Symbol   string `json:"symbol"`
}

type v2Reason struct {
	Code   string    `json:"code"`
	Fields []v2Field `json:"fields"`
}

func toCatalog(t *testing.T, r v2Reason) catalog.V2Reason {
	t.Helper()
	b, _ := json.Marshal(r)
	var cr catalog.V2Reason
	if err := json.Unmarshal(b, &cr); err != nil {
		t.Fatal(err)
	}
	return cr
}

func (r v2Reason) field(key string) (v2Field, bool) {
	for _, f := range r.Fields {
		if f.Key == key {
			return f, true
		}
	}
	return v2Field{}, false
}

type holdV2 struct {
	SchemaVersion string                `json:"schemaVersion"`
	Provider      struct{ Name string } `json:"provider"`
	SettingsHash  string                `json:"settingsHash"`
	State         string                `json:"state"`
	ReasonCode    string                `json:"reasonCode"`
	Reasons       []v2Reason            `json:"reasons"`
	Watch         []v2Reason            `json:"watch"`
	Position      *struct {
		Asset string `json:"asset"`
		Fills string `json:"fills"`
	} `json:"position"`
	CheckedAt   string `json:"checkedAt"`
	NextCheckAt string `json:"nextCheckAt"`
	Coalesce    struct {
		Count   string `json:"count"`
		SinceAt string `json:"sinceAt"`
	} `json:"coalesce"`
}

// A Trench Digger take-profit plan on a paired buy and sell grant, reporting through a real ingest and store: every
// tick signs one hold.v2, on the buy grant only (PLAN D8), whose take-profit-waiting fields are the numbers of
// costbasis.Evaluate and whose watch line is the take-profit value. A repeat of the same hold counts up its
// coalesce run, across a restart. The sell grant is authorized, but carries no hold.
func TestFleetTakeProfitReportsV2(t *testing.T) {
	per, total, err := costbasis.SellGrantLimits(usdc(200), costbasis.Prices{AssetE8: btcE8, StableE8: 1e8, AssetDecimals: 8, StableDecimals: 6})
	if err != nil {
		t.Fatal(err)
	}
	w := newWorld(t)
	w.indexFills = true
	w.chain.Execution.ReceiptTimeoutSeconds = 1
	v := vaultAddr(1)
	w.hire(v, tdExitDoc(tWBTC, `,"exit":{"mode":"takeProfit","upPct":10,"sellSharePct":50,"after":"stop"}`),
		buyGrant(1, tWBTC), grant{id: 2, in: tWBTC, out: tUSDC, maxPer: per, budget: total})
	clock := now
	grants := indexertest.NewFakeGrants()
	for id := int64(1); id <= 2; id++ {
		grants.Set(v, id, vault.Grant{Operator: w.op})
	}
	ing, err := ingest.New(ingest.Config{ChainID: 296, ReporterPerMinute: 600, ReporterBurst: 100, GlobalPerMinute: 600,
		GlobalBurst: 100, Now: func() time.Time { return clock }}, w.st, grants, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(ing)
	t.Cleanup(srv.Close)
	client, err := reporter.NewClient(srv.URL, reporter.ClientOptions{})
	if err != nil {
		t.Fatal(err)
	}
	repKey, _ := crypto.GenerateKey()
	cfg := w.fleetConfig()
	cfg.Now = func() time.Time { return clock }
	cfg.Fills = fills.IndexerClient{BaseURL: w.srv.URL}
	cfg.Logs = &noLogs{}
	cfg.Interval = 5 * time.Minute
	cfg.Reporting = &Reporting{Key: repKey, OperatorKey: w.key, Ingest: client, Current: w.idx.GrantAuthorization}

	// tick runs one fleet tick and drains its reports, as a restart does.
	tick := func() JournalEntry {
		f := w.fleet(cfg)
		e := tickUnit(t, f, v)
		f.Close()
		return e
	}
	holds := func(grant string) []holdV2 {
		var out []holdV2
		rs, _ := w.st.Reports(v, grant, store.Page{Limit: 50})
		for _, r := range rs {
			if r.Report.Kind != "hold" {
				continue
			}
			b, _ := base64.StdEncoding.DecodeString(r.PayloadBase64)
			var h holdV2
			if err := json.Unmarshal(b, &h); err != nil {
				t.Fatal(err)
			}
			out = append(out, h)
		}
		return out
	}

	// A 6% dip at 50,000 buys 0.000199 tWBTC for 10 tUSDC.
	w.market(&clock, now, btcE8, 6)
	if e := tick(); e.Status != StatusTraded || e.State != string(sdk.StateBuying) {
		t.Fatalf("buy: %+v", e)
	}

	// At 52,000 it waits below the +10% line.
	w.market(&clock, now.Add(time.Hour), 52_000e8, 0)
	e := tick()
	if e.Status != StatusHeld || e.Reason != string(trenchdigger.CodeTPWaiting) || e.State != string(sdk.StateWaiting) ||
		e.NextCheckAt != clock.Add(5*time.Minute).Unix() {
		t.Fatalf("waiting: %+v", e)
	}
	hs := holds("1")
	if len(hs) != 1 {
		t.Fatalf("buy grant holds: %+v", hs)
	}
	if sell := holds("2"); len(sell) != 0 {
		t.Fatalf("the paired sell grant got holds: %+v", sell)
	}
	if g, ok := w.st.Grant(v, "2"); !ok || g.CurrentAuthorization == nil {
		t.Fatal("the sell grant has no current authorization")
	}
	h := hs[0]
	if h.SchemaVersion != "2" || h.Provider.Name != "rules" || h.State != "waiting" || h.ReasonCode != string(trenchdigger.CodeTPWaiting) ||
		h.Reasons[0].Code != h.ReasonCode || h.CheckedAt != strconv.FormatInt(clock.Unix(), 10) ||
		h.NextCheckAt != strconv.FormatInt(clock.Add(5*time.Minute).Unix(), 10) || h.Coalesce.Count != "1" ||
		h.Coalesce.SinceAt != h.CheckedAt || h.Position == nil || h.Position.Fills != "1" || h.Position.Asset != lower(tWBTC) {
		t.Fatalf("hold: %+v", h)
	}
	prog, err := costbasis.Evaluate(costbasis.Position{Units: big.NewInt(19900), Cost: big.NewInt(10_000000)},
		costbasis.Prices{AssetE8: 52_000e8, StableE8: 1e8, AssetDecimals: 8, StableDecimals: 6}, 10)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]v2Field{
		"asset":     {Kind: "symbol", Value: "tWBTC"},
		"upNowPct":  {Kind: "bps", Value: strconv.FormatInt(prog.UpBps, 10)},
		"targetPct": {Kind: "bps", Value: strconv.FormatInt(prog.TargetBps, 10)},
		"share":     {Kind: "bps", Value: "5000"},
		"basis":     {Kind: "price-e8", Value: strconv.FormatInt(prog.BasisE8, 10)},
		"value":     {Kind: "price-e8", Value: strconv.FormatInt(prog.ValueE8, 10)},
	}
	if prog.UpBps != 348 || len(h.Reasons[0].Fields) > 8 {
		t.Fatalf("up %d, fields %+v", prog.UpBps, h.Reasons[0].Fields)
	}
	for k, wf := range want {
		f, ok := h.Reasons[0].field(k)
		if !ok || f.Kind != wf.Kind || f.Value != wf.Value {
			t.Errorf("take-profit-waiting %s = %+v, want %+v", k, f, wf)
		}
	}
	var tp *v2Reason
	for i := range h.Watch {
		if h.Watch[i].Code == string(sdk.CodeWatchTakeProfit) {
			tp = &h.Watch[i]
		}
	}
	if tp == nil {
		t.Fatalf("no watch-take-profit: %+v", h.Watch)
	}
	if f, _ := tp.field("value"); f.Value != strconv.FormatInt(trenchdigger.TakeProfitLineE8(prog.BasisE8, 10), 10) {
		t.Fatalf("take-profit line %+v, basis %d", f, prog.BasisE8)
	}

	// Every reason and watch line the hold carries renders from the catalog to a full sentence.
	doc, err := catalog.Build(catalog.Roster()...)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range append(append([]v2Reason(nil), h.Reasons...), h.Watch...) {
		if line := doc.Render(trenchdigger.Name, toCatalog(t, r), false); line == doc.Fallback.Template {
			t.Errorf("%s renders the fallback: %+v", r.Code, r)
		}
	}
	if line := doc.Render(trenchdigger.Name, toCatalog(t, h.Reasons[0]), false); line != "Up 3.48% on tWBTC. Selling 50% at +10%." {
		t.Fatalf("rendered %q", line)
	}

	// The same hold five minutes later is the second of its run, on the same grant only.
	w.market(&clock, now.Add(time.Hour+5*time.Minute), 52_000e8, 0)
	tick()
	hs = holds("1")
	if len(hs) != 2 || hs[1].Coalesce.Count != "2" || hs[1].Coalesce.SinceAt != h.CheckedAt || len(holds("2")) != 0 {
		t.Fatalf("second hold: %+v", hs)
	}
}
