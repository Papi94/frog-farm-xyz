package reporter

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// An SDK strategy's hold is reported with its typed code as the reason. Its swap carries provider "rules", which the
// v1 report schemas do not list yet, so the decision report is skipped as payload-invalid before it uses a sequence.
func TestSDKStrategyReports(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	td := decision.Strategy{Name: "trench-digger", Version: "1.0.0"}

	d := decision.Decision{Kind: decision.KindHold, ChainID: chainID, Vault: vaultAddr, ExpiresAt: now.Unix() + 60,
		Reason: "no-dip", Strategy: td}
	hold := baseRecord(t, d, policy.Result{Kind: decision.KindHold, Reason: "no-dip", Checks: []policy.Check{
		{Name: "snapshot-binding", OK: true}, {Name: "no-dip", OK: false},
	}})
	hold.Farmhand, hold.Strategy = td.Name, audit.Strategy{Name: td.Name, Version: td.Version}

	swap := swapRecord(t)
	swap.Decision = bytes.Replace(swap.Decision, []byte(`"name":"mock","model":"mock-1"`), []byte(`"name":"rules","model":"trench-digger-1.0.0"`), 1)
	if dd, err := decision.Decode(swap.Decision, now); err != nil || dd.Provider.Name != "rules" {
		t.Fatalf("rules decision must decode: %v", err)
	}
	swap.Answer.Provider, swap.Answer.Model = "rules", "trench-digger-1.0.0"

	r.Enqueue(hold)
	r.Enqueue(swap)
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	if len(rejects) != 0 || len(got) == 0 {
		t.Fatalf("reports %d rejects %v outcomes %+v", len(got), rejects, s.audit.outcomes())
	}
	if p := string(got[0].Verified.Payload); !strings.Contains(p, `"reasonCode":"no-dip"`) || !strings.Contains(p, `"trench-digger"`) {
		t.Fatalf("hold payload %s", p)
	}
	for _, g := range got[1:] {
		if strings.Contains(string(g.Verified.Payload), `"rules"`) {
			t.Fatalf("a payload with provider rules was sent: %s", g.Verified.Payload)
		}
	}
	skipped := 0
	for _, o := range s.audit.outcomes() {
		if o.Code == SkipPayloadInvalid {
			skipped++
		}
	}
	if skipped == 0 {
		t.Fatalf("outcomes %+v", s.audit.outcomes())
	}
	// The swap's transaction still gets its execution-context report, naming the sequence the unsent decision took.
	var ec *struct {
		DecisionSequence string `json:"decisionSequence"`
		TxHash           string `json:"txHash"`
	}
	for _, g := range got {
		if g.Verified.Report.Kind == report.KindExecutionContext {
			ec = &struct {
				DecisionSequence string `json:"decisionSequence"`
				TxHash           string `json:"txHash"`
			}{}
			if err := json.Unmarshal(g.Verified.Payload, ec); err != nil {
				t.Fatal(err)
			}
			if g.Verified.Report.Sequence <= 1 {
				t.Fatalf("execution-context sequence %d", g.Verified.Report.Sequence)
			}
		}
	}
	if ec == nil || ec.DecisionSequence == "" || ec.TxHash != txHash {
		t.Fatalf("no execution-context for the SDK swap: %+v", ec)
	}
	t.Logf("sent %d reports; outcomes %+v", len(got), s.audit.outcomes())
}

// holdsV2 decodes the hold.v2 payloads the fake indexer received, by grant.
func holdsV2(t *testing.T, got []received) map[string][]map[string]json.RawMessage {
	t.Helper()
	out := map[string][]map[string]json.RawMessage{}
	for _, g := range got {
		if g.Verified.Report.Kind != report.KindHold {
			continue
		}
		var p map[string]json.RawMessage
		if err := json.Unmarshal(g.Verified.Payload, &p); err != nil {
			t.Fatal(err)
		}
		if string(p["schemaVersion"]) != `"2"` {
			t.Fatalf("hold is not v2: %s", g.Verified.Payload)
		}
		gk := g.Verified.Report.GrantID.String()
		out[gk] = append(out[gk], p)
	}
	return out
}

func sdkHold(t *testing.T, strategy decision.Strategy, code string, out sdk.Outcome) audit.Record {
	t.Helper()
	d := decision.Decision{Kind: decision.KindHold, ChainID: chainID, Vault: vaultAddr, ExpiresAt: now.Unix() + 60, Reason: code, Strategy: strategy}
	rec := baseRecord(t, d, policy.Result{Kind: decision.KindHold, Reason: code, Checks: []policy.Check{
		{Name: "snapshot-binding", OK: true}, {Name: code, OK: false},
	}})
	rec.Farmhand, rec.Strategy = strategy.Name, audit.Strategy{Name: strategy.Name, Version: strategy.Version}
	rec.Provider = audit.Provider{Name: "rules", Model: strategy.Name + "-" + strategy.Version}
	rec.ParamsHash = "0x" + strings.Repeat("5c", 32)
	rec.SDK = &audit.SDKTick{Outcome: out}
	return rec
}

// A decision model veto is a hold.v2 whose typed reason carries the probability and the bar, on the buy grant only.
// The journal line and the review detail stay in the audit log.
func TestModelVetoHoldReportsTypedReason(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	wx := decision.Strategy{Name: "weathervane", Version: "2.0.0"}

	veto := sdk.R("model-veto", sdk.Prob("prob", 0.41), sdk.Field{Key: "bar", Kind: sdk.KindProb, Int: 5500})
	hold := sdkHold(t, wx, "model-veto", sdk.Outcome{
		Action: sdk.ActionHold, Hold: &veto, DecidedBy: "review:decision-model", State: sdk.StateWaiting,
		Reasons: []sdk.Reason{sdk.R("trend-buy", sdk.Count("days", 50), sdk.Bps("target", 6000))},
		Journal: "Skipped a buy. The decision model judged this entry weak, 0.41 against the 0.55 bar.",
		Review: &sdk.ReviewRecord{Reviewer: "decision-model", Effect: sdk.ReviewVeto, Veto: &veto,
			Detail: json.RawMessage(`{"pBuyBps":4100,"thresholdBps":5500,"reading":{"requestHash":"0xabc"}}`)},
	})
	r.Enqueue(hold)
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	hs := holdsV2(t, got)
	if len(rejects) != 0 || len(hs["1"]) != 1 || len(hs["2"]) != 0 {
		t.Fatalf("holds %v rejects %v outcomes %+v", hs, rejects, s.audit.outcomes())
	}
	p := hs["1"][0]
	var reasons []struct {
		Code   string `json:"code"`
		Fields []struct{ Key, Kind, Value string }
	}
	if err := json.Unmarshal(p["reasons"], &reasons); err != nil {
		t.Fatal(err)
	}
	// Only the veto: the buy reasons it stopped are not a hold's reasons.
	if len(reasons) != 1 || reasons[0].Code != "model-veto" || len(reasons[0].Fields) != 2 ||
		reasons[0].Fields[0].Value != "4100" || reasons[0].Fields[1].Value != "5500" || string(p["state"]) != `"waiting"` {
		t.Fatalf("reasons %s state %s", p["reasons"], p["state"])
	}
	for _, g := range got {
		for _, leak := range []string{"Skipped", "pBuy", "requestHash", "decision-model", "trend-buy"} {
			if strings.Contains(string(g.Verified.Payload), leak) {
				t.Fatalf("payload carries %q: %s", leak, g.Verified.Payload)
			}
		}
	}
}

// A hold the runner decides before the engine runs, such as its own pacing gate, is still a hold.v2 for an SDK unit:
// runner-check naming the check, waiting, with no watch lines.
func TestRunnerHoldIsV2(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	td := decision.Strategy{Name: "trench-digger", Version: "2.0.0"}
	rec := sdkHold(t, td, "cooldown", sdk.Outcome{})
	rec.SDK = nil
	rec.Policy.Checks[1].Detail = "last trade 12s ago"
	r.Enqueue(rec)
	gas := sdkHold(t, td, "operator-gas-low", sdk.Outcome{Action: sdk.ActionBuy})
	r.Enqueue(gas)
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	hs := holdsV2(t, got)
	if len(rejects) != 0 || len(hs["1"]) != 2 || len(hs["2"]) != 0 {
		t.Fatalf("holds %v rejects %v", hs, rejects)
	}
	if p := hs["1"][0]; string(p["reasons"]) != `[{"code":"runner-check","fields":[{"key":"check","kind":"name","value":"cooldown"}]}]` ||
		string(p["state"]) != `"waiting"` || string(p["watch"]) != `[]` {
		t.Fatalf("runner hold %s %s %s", p["reasons"], p["state"], p["watch"])
	}
	if p := hs["1"][1]; string(p["reasonCode"]) != `"operator-gas-low"` {
		t.Fatalf("gas hold %s", p["reasonCode"])
	}
	for _, g := range got {
		if strings.Contains(string(g.Verified.Payload), "12s") {
			t.Fatalf("check detail leaked: %s", g.Verified.Payload)
		}
	}
}

// The coalesce run counts identical holds per grant and restarts on a new code or state or after a trade; it
// survives a restart through its file.
func TestCoalescer(t *testing.T) {
	path := filepath.Join(t.TempDir(), "report-coalesce.json")
	c := openCoalescer(path)
	for i, want := range []uint64{1, 2, 3} {
		if n, since := c.hold("1", "no-dip", "waiting", 100+int64(i)*300); n != want || since != 100 {
			t.Fatalf("hold %d: count %d since %d", i, n, since)
		}
	}
	c = openCoalescer(path)
	if n, since := c.hold("1", "no-dip", "waiting", 1000); n != 4 || since != 100 {
		t.Fatalf("after restart: %d %d", n, since)
	}
	if n, since := c.hold("1", "no-dip", "paused", 1300); n != 1 || since != 1300 {
		t.Fatalf("new state: %d %d", n, since)
	}
	if n, _ := c.hold("2", "no-dip", "paused", 1300); n != 1 {
		t.Fatalf("another grant: %d", n)
	}
	c.reset("1")
	if n, since := c.hold("1", "no-dip", "paused", 1600); n != 1 || since != 1600 {
		t.Fatalf("after a trade: %d %d", n, since)
	}
	if err := os.WriteFile(path, []byte("not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if n, _ := openCoalescer(path).hold("1", "no-dip", "paused", 1900); n != 1 {
		t.Fatalf("unreadable file: %d", n)
	}
}

func TestPermitDeadlineHoldsReportDistinctReasons(t *testing.T) {
	for _, tc := range []struct{ check, reason string }{
		{"grant-not-expired", "permit-expired"},
		{"deadline-exceeds-permit", "deadline-exceeds-permit"},
	} {
		t.Run(tc.check, func(t *testing.T) {
			idx := newFakeIndexer(t)
			setup := newSetup(t)
			r := setup.mustStart(t, idx.srv.URL)
			strategy := decision.Strategy{Name: "weathervane", Version: "2.0.0"}
			rec := sdkHold(t, strategy, tc.check, sdk.Outcome{Action: sdk.ActionSell})
			r.Enqueue(rec)
			closeReporter(t, r)
			got, rejects, _ := idx.snapshot()
			holds := holdsV2(t, got)["1"]
			if len(rejects) != 0 || len(holds) != 1 || string(holds[0]["reasonCode"]) != `"`+tc.reason+`"` {
				t.Fatalf("reason %q: holds %+v, rejects %v", tc.reason, holds, rejects)
			}
		})
	}
}

// A hold with a token whose price check is off carries the engine's price-check-off note after the deciding reason,
// so the signed report says the trade bound came from the owner's slippage limit.
func TestPriceCheckOffNoteIsReported(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	td := decision.Strategy{Name: "trench-digger", Version: "2.0.0"}
	noDip := sdk.R("no-dip", sdk.Name("trigger", "drop-24h"), sdk.Bps("need", 500), sdk.Bps("depth", 100))
	out := sdk.Outcome{Action: sdk.ActionHold, Hold: &noDip, DecidedBy: "strategy", Reasons: []sdk.Reason{noDip},
		State: sdk.StateWaiting, Context: []sdk.Field{sdk.Symbol("asset", "tWBTC"), sdk.Symbol("stable", "tUSDC")},
		Notes: []sdk.Reason{sdk.R(sdk.CodePriceCheckOff, sdk.Symbol("token", "tWBTC"), sdk.Bps("limit", 50))}}
	r.Enqueue(sdkHold(t, td, "no-dip", out))
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	hs := holdsV2(t, got)
	if len(rejects) != 0 || len(hs["1"]) != 1 {
		t.Fatalf("holds %v rejects %v", hs, rejects)
	}
	var reasons []struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(hs["1"][0]["reasons"], &reasons); err != nil {
		t.Fatal(err)
	}
	if len(reasons) != 2 || reasons[0].Code != "no-dip" || reasons[1].Code != string(sdk.CodePriceCheckOff) {
		t.Fatalf("reasons %s", hs["1"][0]["reasons"])
	}
}

// The runner's oracle-check-required hold, for a price-check-off swap through a guarded adapter that requires the
// oracle, is reported with the shared simulation line's code, not as a generic runner-check.
func TestOracleCheckRequiredHoldIsShared(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	rec := sdkHold(t, decision.Strategy{Name: "trench-digger", Version: "2.0.0"}, "oracle-check-required", sdk.Outcome{Action: sdk.ActionBuy})
	r.Enqueue(rec)
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	hs := holdsV2(t, got)
	if len(rejects) != 0 || len(hs["1"]) != 1 || string(hs["1"][0]["reasons"]) != `[{"code":"oracle-check-required","fields":[]}]` {
		t.Fatalf("holds %v rejects %v", hs, rejects)
	}
}
