package agent_test

import (
	"encoding/json"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
)

// A report's payload checkedAt is never later than its issuedAt: browsers reject that as clock-skew. An
// agent-supplied checkedAt in the future is refused, not rewritten; a checkedAt the binary fills in (fromQuote) comes
// from a clock reading no later than issuedAt, even when the clock moves while the quote is read.
func TestReportCheckedAtNotAfterIssuedAt(t *testing.T) {
	r := newRig(t, rigOptions{live: true})
	future := strconv.FormatUint(uint64(agenttest.BlockTime)+5, 10)
	payload := strings.Replace(holdPayload("byo-waiting-signal", `[{"key":"asset","kind":"symbol","value":"tWBTC"}]`), `"checkedAt":"1796388600"`, `"checkedAt":"`+future+`"`, 1)
	if e, res := r.call(agent.ToolSignReport, `{"grantId":"2","kind":"hold","payload":`+payload+`}`); e.Error == nil ||
		e.Error.Code != agent.CodeCheckedAtAfterIssuedAt || e.Error.Field != "/payload/checkedAt" {
		t.Fatalf("future checkedAt: %s", res.Text)
	}

	// A clock that moves one second on every reading.
	var tick atomic.Int64
	o := r.opts
	o.Now = func() time.Time { return agenttest.Now().Add(time.Duration(tick.Add(1)) * time.Second) }
	a, err := agent.New(o)
	if err != nil {
		t.Fatal(err)
	}
	r.agent = a
	e, res := r.call(agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"15000000"}`)
	if e.Error != nil {
		t.Fatalf("%s", res.Text)
	}
	agentPart := `{"strategy":{"name":"my-dca","version":"1.0.0"},"provider":{"name":"external"},"state":"buying",` +
		`"reasons":[{"code":"byo-buy-signal","fields":[{"key":"asset","kind":"symbol","value":"tWBTC"},{"key":"price","kind":"price-e8","value":"6000000000000"}]}],` +
		`"watch":[],"nextCheckAt":"1796399999"}`
	e, res = r.call(agent.ToolSignReport, `{"grantId":"2","kind":"decision","payload":`+agentPart+`,"fromQuote":`+string(e.Result)+`}`)
	if e.Error != nil {
		t.Fatalf("%s", res.Text)
	}
	var s agent.SignedReport
	_ = json.Unmarshal(e.Result, &s)
	vr, err := s.SignedRequest.Verify()
	if err != nil {
		t.Fatal(err)
	}
	var p struct {
		CheckedAt string `json:"checkedAt"`
	}
	_ = json.Unmarshal(vr.Payload, &p)
	checked, err := strconv.ParseUint(p.CheckedAt, 10, 64)
	if err != nil || checked > vr.Report.IssuedAt {
		t.Fatalf("checkedAt %s after issuedAt %d", p.CheckedAt, vr.Report.IssuedAt)
	}
}
