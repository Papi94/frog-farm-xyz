package reporter

import (
	"bytes"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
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
	t.Logf("sent %d reports; outcomes %+v", len(got), s.audit.outcomes())
}
