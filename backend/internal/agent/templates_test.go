package agent_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/agent/agenttest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// The BYO templates in examples/byo-agents, run through the real tools on the offline fixture chain with freshly
// generated keys. cmd/frogfarm-agent/templates_test.go checks the configs, the pins and the catalog; this file checks
// that every example payload signs through sign_report, including the fromQuote and fromExecute paths, and that every
// tool field the prompts name exists in the tools' output.

const byoTemplatesDir = "../../../examples/byo-agents"

var (
	byoFenceRe    = regexp.MustCompile("(?s)```json\n(.*?)```")
	byoBacktickRe = regexp.MustCompile("`([^`\n]+)`")
	byoCamelRe    = regexp.MustCompile(`^[a-z]+[A-Z][A-Za-z0-9]*$`)
	// Backticked camelCase words in the templates that are payload members, tool arguments or strategy variables,
	// not tool output fields.
	byoNotOutput = []string{"checkedAt", "nextCheckAt", "reasonCode", "fromQuote", "fromExecute", "dipBps", "distBps", "shareBps", "volBps"}
)

func byoTemplateTexts(t *testing.T) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, name := range []string{"opencode/AGENTS.md", "claude-code/CLAUDE.md", "strategies/news-dip-buyer.md",
		"strategies/trend-follower.md", "strategies/dca-volatility.md"} {
		b, err := os.ReadFile(filepath.Join(byoTemplatesDir, name))
		if err != nil {
			t.Fatal(err)
		}
		out[name] = string(b)
	}
	return out
}

// collectKeys adds every object member name in a JSON value to keys.
func collectKeys(v any, keys map[string]bool) {
	switch x := v.(type) {
	case map[string]any:
		for k, e := range x {
			keys[k] = true
			collectKeys(e, keys)
		}
	case []any:
		for _, e := range x {
			collectKeys(e, keys)
		}
	}
}

func TestBYOTemplatesSignAndFields(t *testing.T) {
	texts := byoTemplateTexts(t)
	r := newRig(t, rigOptions{live: true})
	keys := map[string]bool{}
	record := func(tool, args string) envelope {
		t.Helper()
		e, res := r.call(tool, args)
		if e.Error != nil {
			t.Fatalf("%s %s: %s", tool, args, res.Text)
		}
		var v any
		_ = json.Unmarshal(res.Text, &v)
		collectKeys(v, keys)
		return e
	}
	record(agent.ToolVaultStatus, `{}`)
	record(agent.ToolGrantLimits, `{"grantId":"2"}`)
	quote := record(agent.ToolQuoteWithinGrant, `{"grantId":"2","amountIn":"15000000"}`)
	record(agent.ToolSimulateTrade, `{"grantId":"2","amountIn":"10000000"}`)

	signed := func(where, args string, kind string) {
		t.Helper()
		e := record(agent.ToolSignReport, args)
		var s agent.SignedReport
		if err := json.Unmarshal(e.Result, &s); err != nil || s.SignedRequest == nil {
			t.Fatalf("%s: no signedRequest: %v", where, err)
		}
		vr, err := s.SignedRequest.Verify()
		if err != nil {
			t.Fatalf("%s: %v", where, err)
		}
		if err := report.ValidatePayload(kind, vr.Payload); err != nil {
			t.Errorf("%s: signed %s payload invalid: %v", where, kind, err)
		}
	}

	holds, decisions := 0, 0
	for _, name := range []string{"opencode/AGENTS.md", "claude-code/CLAUDE.md", "strategies/news-dip-buyer.md",
		"strategies/trend-follower.md", "strategies/dca-volatility.md"} {
		for i, m := range byoFenceRe.FindAllStringSubmatch(texts[name], -1) {
			where := name + " example " + string(rune('1'+i))
			var p map[string]json.RawMessage
			if err := json.Unmarshal([]byte(m[1]), &p); err != nil {
				t.Fatalf("%s: %v", where, err)
			}
			// A template's checkedAt is an example time; an agent fills in its own clock, which signing requires to
			// be no later than issuedAt (the fixture clock here).
			if _, ok := p["checkedAt"]; ok {
				p["checkedAt"] = json.RawMessage(`"` + strconv.FormatUint(uint64(agenttest.BlockTime), 10) + `"`)
				p["coalesce"] = json.RawMessage(`{"count":"1","sinceAt":"` + strconv.FormatUint(uint64(agenttest.BlockTime), 10) + `"}`)
			}
			compact, _ := json.Marshal(p)
			if _, hold := p["reasonCode"]; hold {
				signed(where, `{"grantId":"2","kind":"hold","payload":`+string(compact)+`}`, report.KindHold)
				holds++
				continue
			}
			signed(where, `{"grantId":"2","kind":"decision","payload":`+string(compact)+`,"fromQuote":`+string(quote.Result)+`}`, report.KindDecision)
			decisions++
		}
	}
	if holds != 5 || decisions != 3 {
		t.Fatalf("found %d holds and %d decisions, want 5 and 3", holds, decisions)
	}

	// Execute the last decision's trade and link it, as step 10 of the loop does.
	e := record(agent.ToolExecuteTrade, `{"grantId":"2","amountIn":"10000000"}`)
	var tr agent.Trade
	if err := json.Unmarshal(e.Result, &tr); err != nil || tr.Status != agent.TradeExecuted || tr.TxHash == nil {
		t.Fatalf("execute_trade: %s", e.Result)
	}
	signed("execution-context", `{"grantId":"2","kind":"execution-context","fromExecute":"`+*tr.TxHash+`"}`, report.KindExecutionContext)

	act := record(agent.ToolActivity, `{"grantId":"2"}`)
	var a struct {
		Fills []struct {
			BlockTime string `json:"blockTime"`
		} `json:"fills"`
	}
	if err := json.Unmarshal(act.Result, &a); err != nil {
		t.Fatalf("activity: %v", err)
	}
	for _, f := range a.Fills {
		if f.BlockTime == "" {
			t.Errorf("activity fill without blockTime: %s", act.Result)
		}
	}

	// Every tool output field the prompts and strategies name must exist.
	for name, s := range texts {
		for _, m := range byoBacktickRe.FindAllStringSubmatch(s, -1) {
			tok := m[1]
			if !byoCamelRe.MatchString(tok) || slices.Contains(byoNotOutput, tok) {
				continue
			}
			if !keys[tok] {
				t.Errorf("%s: `%s` is not a field of any tool output", name, tok)
			}
		}
	}
	all := ""
	for _, s := range texts {
		all += s
	}
	for _, f := range []string{"practiceMode", "priceE8", "priceStatus", "balanceRaw", "worthUsdE6", "blockTime", "gasBalanceWei",
		"blockers", "windowResetsAt", "maxAmountPerTradeRaw", "effectiveAmountIn", "signedRequest", "status", "dryRun"} {
		if !keys[f] {
			t.Errorf("tool outputs lack %s, which the templates use", f)
		}
		if !strings.Contains(all, f) {
			t.Errorf("the templates no longer name %s; drop it from this list", f)
		}
	}
}
