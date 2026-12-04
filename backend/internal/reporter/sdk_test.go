package reporter

import (
	"bytes"
	"encoding/json"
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

// A decision model veto is a hold whose typed reason carries a probability and a bar, and whose review carries the
// model's reading. The signed hold report carries only the reason code and the check names: the typed fields, the
// journal line, and the review detail stay in the audit log, so no report schema needs the prob field kind.
func TestModelVetoHoldReportsOnlyItsCode(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	wx := decision.Strategy{Name: "weathervane", Version: "2.0.0"}

	veto := sdk.R("model-veto", sdk.Prob("prob", 0.41), sdk.Field{Key: "bar", Kind: sdk.KindProb, Int: 5500})
	d := decision.Decision{Kind: decision.KindHold, ChainID: chainID, Vault: vaultAddr, ExpiresAt: now.Unix() + 60,
		Reason: "model-veto", Strategy: wx}
	hold := baseRecord(t, d, policy.Result{Kind: decision.KindHold, Reason: "model-veto", Checks: []policy.Check{
		{Name: "snapshot-binding", OK: true}, {Name: "model-veto", OK: false},
	}})
	hold.Farmhand, hold.Strategy = wx.Name, audit.Strategy{Name: wx.Name, Version: wx.Version}
	hold.SDK = &audit.SDKTick{Outcome: sdk.Outcome{
		Action: sdk.ActionHold, Hold: &veto, DecidedBy: "review:decision-model",
		Journal: "Skipped a buy. The decision model judged this entry weak, 0.41 against the 0.55 bar.",
		Review: &sdk.ReviewRecord{Reviewer: "decision-model", Effect: sdk.ReviewVeto, Veto: &veto,
			Detail: json.RawMessage(`{"pBuyBps":4100,"thresholdBps":5500,"reading":{"requestHash":"0xabc"}}`)},
	}}

	r.Enqueue(hold)
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	// A hold is reported once per configured grant.
	if len(rejects) != 0 || len(got) == 0 {
		t.Fatalf("reports %d rejects %v outcomes %+v", len(got), rejects, s.audit.outcomes())
	}
	for _, g := range got {
		var p map[string]json.RawMessage
		if err := json.Unmarshal(g.Verified.Payload, &p); err != nil {
			t.Fatal(err)
		}
		for k := range p {
			switch k {
			case "schemaVersion", "strategy", "reasonCode", "checks":
			default:
				t.Fatalf("hold payload carries %q: %s", k, g.Verified.Payload)
			}
		}
		if string(p["reasonCode"]) != `"model-veto"` {
			t.Fatalf("reason code %s", p["reasonCode"])
		}
		for _, leak := range []string{"prob", "bar", "4100", "5500", "0.41", "Skipped", "pBuy", "requestHash", "decision-model"} {
			if strings.Contains(string(g.Verified.Payload), leak) {
				t.Fatalf("hold payload carries %q: %s", leak, g.Verified.Payload)
			}
		}
	}
}
