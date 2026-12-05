package schedulebuyer

import (
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
)

var now = time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

const settings = `{"schemaVersion":"1","farmhand":"schedule-buyer","rulebook":"schedule-buyer-1.0.0","chainId":296,
"stable":"0x00000000000000000000000000000000000000c1","asset":"0x00000000000000000000000000000000000000b7",
"amountPerBuy":"10","cadenceHours":6,"stopAfter":20}`

func base() *sdktest.Builder {
	return sdktest.New(now, 50_000_00000000).Ticker(50_000_00000000, time.Minute)
}

func TestScheduleBuyer(t *testing.T) {
	o := sdktest.Evaluate(t, Spec(), settings, base().Build())
	if o.Action != sdk.ActionBuy || o.Order.AmountIn.Cmp(sdktest.USDC(10)) != 0 {
		t.Fatalf("first buy: %+v %+v", o.Order, o.Hold)
	}
	if o.Journal != "Bought 10 tUSDC of tWBTC on schedule, every 6 hours." {
		t.Fatalf("journal = %q", o.Journal)
	}
	cases := []struct {
		name string
		b    *sdktest.Builder
		code sdk.Code
	}{
		{"not due", base().Trade(5*time.Hour, sdk.ActionBuy, sdktest.USDC(10)), CodeNotDue},
		{"ref gap", base().Ticker(51_000_00000000, time.Minute), CodeRefGap},
		{"stale ref", base().Ticker(50_000_00000000, time.Hour), sdk.CodeSourceStale},
		{"budget", base().Grant(func(g *sdk.Grant) { g.Remaining = sdktest.USDC(0) }), sdk.CodeBudgetSpent},
	}
	for _, c := range cases {
		o := sdktest.Evaluate(t, Spec(), settings, c.b.Build())
		if o.Action != sdk.ActionHold || o.Hold.Code != c.code {
			t.Errorf("%s: got %s %+v", c.name, o.Action, o.Hold)
		}
	}
	due := base().Trade(6*time.Hour, sdk.ActionBuy, sdktest.USDC(10))
	if o := sdktest.Evaluate(t, Spec(), settings, due.Build()); o.Action != sdk.ActionBuy {
		t.Fatalf("due after 6 hours: %+v", o.Hold)
	}
	b := base()
	for i := range 20 {
		b.Trade(time.Duration(200-6*i)*time.Hour, sdk.ActionBuy, sdktest.USDC(10))
	}
	if o := sdktest.Evaluate(t, Spec(), settings, b.Build()); o.Hold == nil || o.Hold.Code != CodeStopped {
		t.Fatalf("stopAfter: %+v", o)
	}
	if s, _ := sdk.Lookup(Name); s.Roster {
		t.Fatal("the schedule buyer must not be on the default roster")
	}
}

// With the asset's price check off, a feed that is absent or unusable is not a price: the reference check is skipped
// with cross-check-skipped, never run against a stale or zero price. With the check on, the engine holds first.
func TestPriceCheckOffUnusableFeed(t *testing.T) {
	for name, edit := range map[string]func(s *sdk.Snapshot){
		"no feed":        func(s *sdk.Snapshot) { s.Asset.Token.Oracle = nil },
		"unusable round": func(s *sdk.Snapshot) { s.Asset.Token.Oracle.Usable = false; s.Asset.Token.Oracle.PriceE8 = 1 },
		"zero price":     func(s *sdk.Snapshot) { s.Asset.Token.Oracle.PriceE8 = 0 },
	} {
		o := sdktest.Evaluate(t, Spec(), settings, base().Edit(func(s *sdk.Snapshot) {
			s.Asset.Token.OracleCheckDisabled = true
			edit(s)
		}).Build())
		if o.Action != sdk.ActionBuy || o.Reasons[len(o.Reasons)-1].Code != sdk.CodeCrossCheckSkipped {
			t.Fatalf("%s: %s %+v %+v", name, o.Action, o.Reasons, o.Hold)
		}
	}
	o := sdktest.Evaluate(t, Spec(), settings, base().Edit(func(s *sdk.Snapshot) { s.Asset.Token.Oracle.Usable = false }).Build())
	if o.Hold == nil || o.Hold.Code != sdk.CodePriceStale {
		t.Fatalf("check on, unusable feed: %+v", o.Hold)
	}
}
