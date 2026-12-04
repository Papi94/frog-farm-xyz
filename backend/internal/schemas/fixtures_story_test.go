package schemas

// TestIndexerFixtureStory checks that the hosted fixtures for vault 1 tell one story across endpoints: history
// seven-days, activity every-kind, summary trench-digger-take-profit, and heartbeat live-plan. Every history marker is
// an activity item with the same transaction, time, block, and amounts; replaying the markers reproduces each point's
// net deposits and value, each marker's vault value, and the summary's balances; and the summary, heartbeat, and the
// hire item agree on the plan.

import (
	"encoding/json"
	"fmt"
	"math/big"
	"sort"
	"testing"
)

// node is a decoded JSON value with path helpers.
type node struct{ v any }

func load(t *testing.T, dir, name string) node {
	t.Helper()
	b, ok := fixtures(t, dir)[name]
	if !ok {
		t.Fatalf("no fixture %s/%s", dir, name)
	}
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return node{v}
}

func (n node) at(path ...any) node {
	v := n.v
	for _, p := range path {
		switch k := p.(type) {
		case string:
			m, _ := v.(map[string]any)
			v = m[k]
		case int:
			a, _ := v.([]any)
			if k >= len(a) {
				return node{}
			}
			v = a[k]
		}
	}
	return node{v}
}

func (n node) str() string  { s, _ := n.v.(string); return s }
func (n node) isNull() bool { return n.v == nil }
func (n node) list() []node {
	a, _ := n.v.([]any)
	out := make([]node, len(a))
	for i, v := range a {
		out[i] = node{v}
	}
	return out
}
func (n node) num(t *testing.T) *big.Int {
	t.Helper()
	switch v := n.v.(type) {
	case string:
		return bigOf(t, &v)
	case float64:
		return big.NewInt(int64(v))
	}
	t.Fatalf("not a number: %v", n.v)
	return nil
}

func usdE6(raw, priceE8 *big.Int, decimals int) *big.Int {
	return new(big.Int).Div(new(big.Int).Mul(raw, priceE8), pow10(decimals+2))
}

func TestIndexerHistoryFixtures(t *testing.T) {
	for name := range fixtures(t, "indexer/history.v1/valid") {
		h := load(t, "indexer/history.v1/valid", name)
		from, to := h.at("fromTime").num(t), h.at("toTime").num(t)
		check := func(kind string, items []node, key string) {
			var prev *big.Int
			for i, it := range items {
				ti := it.at(key).num(t)
				if ti.Cmp(from) < 0 || ti.Cmp(to) > 0 || (prev != nil && ti.Cmp(prev) < 0) {
					t.Errorf("%s %s[%d]: t %v is out of order or outside [fromTime, toTime]", name, kind, i, ti)
				}
				prev = ti
			}
		}
		check("points", h.at("points").list(), "t")
		check("markers", h.at("markers").list(), "t")
	}
}

func TestIndexerFixtureStory(t *testing.T) {
	hist := load(t, "indexer/history.v1/valid", "seven-days.json")
	act := load(t, "indexer/activity.v1/valid", "every-kind.json")
	sum := load(t, "indexer/summary.v1/valid", "trench-digger-take-profit.json")
	hb := load(t, "indexer/heartbeat.v1/valid", "live-plan.json")

	vault := sum.at("vault").str()
	if !eq(hist.at("vault").str(), vault) || !eq(hb.at("vault").str(), vault) {
		t.Fatal("history, heartbeat, and summary name different vaults")
	}
	decimals, stablePrice := map[string]int{}, map[string]*big.Int{}
	for _, tk := range sum.at("money", "byToken").list() {
		decimals[tk.at("token").str()] = int(tk.at("decimals").v.(float64))
		stablePrice[tk.at("token").str()] = tk.at("priceE8").num(t)
	}

	// Activity items by tx, for the kinds history marks.
	byTx := map[string]node{}
	for _, it := range act.at("items").list() {
		switch it.at("kind").str() {
		case "deposit", "withdraw", "trade", "hire", "stop":
			byTx[it.at("txHash").str()] = it
		}
	}
	marked := map[string]bool{}
	for i, mk := range hist.at("markers").list() {
		where := fmt.Sprintf("markers[%d]", i)
		it, ok := byTx[mk.at("txHash").str()]
		if !ok {
			t.Errorf("%s: tx %s is not in activity", where, mk.at("txHash").str())
			continue
		}
		marked[mk.at("txHash").str()] = true
		kind := mk.at("kind").str()
		want := map[string]string{"deposit": "deposit", "withdraw": "withdraw", "buy": "trade", "sell": "trade", "hire": "hire", "stop": "stop"}[kind]
		if it.at("kind").str() != want || it.at("time").str() != mk.at("t").str() || it.at("block").v != mk.at("block").v {
			t.Errorf("%s: kind, time, or block differ from the activity item", where)
		}
		switch kind {
		case "deposit", "withdraw":
			if it.at("token").str() != mk.at("token").str() || it.at("amountRaw").str() != mk.at("amountRaw").str() {
				t.Errorf("%s: token or amount differ from the activity item", where)
			}
		case "buy", "sell":
			for _, k := range []string{"grantId", "tokenIn", "tokenOut", "amountIn", "amountOut"} {
				if it.at(k).str() != mk.at(k).str() {
					t.Errorf("%s: %s differs from the activity trade", where, k)
				}
			}
			if it.at("side").str() != kind {
				t.Errorf("%s: a %s marker for a %s trade", where, kind, it.at("side").str())
			}
		}
	}
	from, to := hist.at("fromTime").num(t), hist.at("toTime").num(t)
	for tx, it := range byTx {
		ti := it.at("time").num(t)
		if !marked[tx] && ti.Cmp(from) >= 0 && ti.Cmp(to) <= 0 {
			t.Errorf("activity %s %s in the history range has no marker", it.at("kind").str(), tx)
		}
	}

	// Replay the markers in time order.
	type state struct {
		t   *big.Int
		net *big.Int
		bal map[string]*big.Int
	}
	bal, last, net := map[string]*big.Int{}, map[string]*big.Int{}, new(big.Int)
	add := func(tok string, d *big.Int) {
		if bal[tok] == nil {
			bal[tok] = new(big.Int)
		}
		bal[tok].Add(bal[tok], d)
	}
	value := func() (*big.Int, bool) {
		v := new(big.Int)
		for tok, b := range bal {
			if b.Sign() == 0 {
				continue
			}
			if last[tok] == nil {
				return nil, false
			}
			v.Add(v, usdE6(b, last[tok], decimals[tok]))
		}
		return v, true
	}
	var states []state
	traded := false
	firstTrade := new(big.Int)
	for i, mk := range hist.at("markers").list() {
		where := fmt.Sprintf("markers[%d]", i)
		switch mk.at("kind").str() {
		case "deposit", "withdraw":
			tok, amt, price := mk.at("token").str(), mk.at("amountRaw").num(t), mk.at("priceE8").num(t)
			usd := usdE6(amt, price, decimals[tok])
			if mk.at("kind").str() == "withdraw" {
				amt.Neg(amt)
				usd.Neg(usd)
			}
			add(tok, amt)
			net.Add(net, usd)
			last[tok] = price
		case "buy", "sell":
			in, out := mk.at("tokenIn").str(), mk.at("tokenOut").str()
			add(in, new(big.Int).Neg(mk.at("amountIn").num(t)))
			add(out, mk.at("amountOut").num(t))
			asset := out
			if mk.at("kind").str() == "sell" {
				asset = in
			}
			last[asset] = mk.at("priceE8").num(t)
			for tok, p := range stablePrice {
				if tok != asset && last[tok] == nil {
					last[tok] = p
				}
			}
			if !traded {
				firstTrade = mk.at("t").num(t)
			}
			traded = true
		}
		if v, ok := value(); ok && !mk.at("vaultValueUsdE6").isNull() && v.Cmp(mk.at("vaultValueUsdE6").num(t)) != 0 {
			t.Errorf("%s: vaultValueUsdE6 %s, replay gives %v", where, mk.at("vaultValueUsdE6").str(), v)
		}
		snap := map[string]*big.Int{}
		for k, b := range bal {
			snap[k] = new(big.Int).Set(b)
		}
		states = append(states, state{mk.at("t").num(t), new(big.Int).Set(net), snap})
	}
	stateAt := func(ti *big.Int) state {
		i := sort.Search(len(states), func(i int) bool { return states[i].t.Cmp(ti) > 0 })
		if i == 0 {
			return state{ti, new(big.Int), map[string]*big.Int{}}
		}
		return states[i-1]
	}
	asOf := sum.at("asOf", "time").str()
	for i, pt := range hist.at("points").list() {
		where := fmt.Sprintf("points[%d]", i)
		ti := pt.at("t").num(t)
		st := stateAt(ti)
		if st.net.Cmp(pt.at("netDepositedUsdE6").num(t)) != 0 {
			t.Errorf("%s: netDepositedUsdE6 %s, markers up to t give %v", where, pt.at("netDepositedUsdE6").str(), st.net)
		}
		switch {
		case pt.at("t").str() == asOf:
			for k, want := range map[string]node{"vaultValueUsdE6": sum.at("money", "worthTodayUsdE6"),
				"netDepositedUsdE6": sum.at("money", "netDepositedUsdE6"), "holdDepositsUsdE6": sum.at("money", "holdDepositsNowUsdE6")} {
				if pt.at(k).str() != want.str() {
					t.Errorf("%s: %s %s, the summary at the same time says %s", where, k, pt.at(k).str(), want.str())
				}
			}
		case !traded || ti.Cmp(firstTrade) < 0:
			// Before any trade the vault holds only deposited tokens at their deposit prices.
			v := new(big.Int)
			for tok, b := range st.bal {
				if b.Sign() != 0 {
					v.Add(v, usdE6(b, stablePrice[tok], decimals[tok]))
				}
			}
			if !pt.at("vaultValueUsdE6").isNull() && v.Cmp(pt.at("vaultValueUsdE6").num(t)) != 0 {
				t.Errorf("%s: vaultValueUsdE6 %s, replay gives %v", where, pt.at("vaultValueUsdE6").str(), v)
			}
		}
	}
	// The history starts empty, so the replay covers the vault's whole life and must reach the summary's balances.
	if first := hist.at("points", 0); first.at("netDepositedUsdE6").str() == "0" && first.at("vaultValueUsdE6").str() == "0" {
		for _, tk := range sum.at("money", "byToken").list() {
			got := bal[tk.at("token").str()]
			if got == nil {
				got = new(big.Int)
			}
			if got.Cmp(tk.at("balanceNowRaw").num(t)) != 0 {
				t.Errorf("summary %s balance %s, history replay gives %v", tk.at("symbol").str(), tk.at("balanceNowRaw").str(), got)
			}
		}
	}

	// Summary against activity: deposits, withdrawals, grant spend, and bought units.
	plan := sum.at("plan")
	dep, wd, spent, bought := map[string]*big.Int{}, map[string]*big.Int{}, map[string]*big.Int{}, new(big.Int)
	inc := func(m map[string]*big.Int, k string, v *big.Int) {
		if m[k] == nil {
			m[k] = new(big.Int)
		}
		m[k].Add(m[k], v)
	}
	var newestTrade node
	for _, it := range act.at("items").list() {
		switch it.at("kind").str() {
		case "deposit":
			inc(dep, it.at("token").str(), it.at("amountRaw").num(t))
		case "withdraw":
			inc(wd, it.at("token").str(), it.at("amountRaw").num(t))
		case "trade":
			if newestTrade.isNull() {
				newestTrade = it
			}
			inc(spent, it.at("grantId").str(), it.at("amountIn").num(t))
			if it.at("side").str() == "buy" {
				bought.Add(bought, it.at("amountOut").num(t))
			}
		case "hire":
			if it.at("planId").str() != plan.at("planId").str() {
				continue
			}
			if it.at("planKind").str() != plan.at("kind").str() || it.at("farmhand").v != plan.at("farmhand").v ||
				it.at("settingsStatus").v != plan.at("settingsStatus").v || it.at("settingsHash").v != plan.at("settings", "hash").v {
				t.Error("the hire item's identity differs from the summary plan")
			}
			var ids []string
			for _, g := range plan.at("grants").list() {
				ids = append(ids, g.at("grantId").str())
			}
			if fmt.Sprint(ids) != fmt.Sprint(it.at("grants").v) {
				t.Errorf("hire grants %v, summary plan grants %v", it.at("grants").v, ids)
			}
			if it.at("replacedPlanId").str() != sum.at("previousPlans", 0, "planId").str() {
				t.Error("the hire's replacedPlanId is not the summary's previous plan")
			}
		}
	}
	for _, tk := range sum.at("money", "byToken").list() {
		tok := tk.at("token").str()
		for k, m := range map[string]map[string]*big.Int{"depositedRaw": dep, "withdrawnRaw": wd} {
			got := m[tok]
			if got == nil {
				got = new(big.Int)
			}
			if got.Cmp(tk.at(k).num(t)) != 0 {
				t.Errorf("summary %s %s %s, activity sums to %v", tk.at("symbol").str(), k, tk.at(k).str(), got)
			}
		}
	}
	for _, g := range plan.at("grants").list() {
		got := spent[g.at("grantId").str()]
		if got == nil {
			got = new(big.Int)
		}
		if got.Cmp(g.at("spentRaw").num(t)) != 0 {
			t.Errorf("grant %s spentRaw %s, activity trades sum to %v", g.at("grantId").str(), g.at("spentRaw").str(), got)
		}
	}
	if bought.Cmp(plan.at("assets", 0, "book", "bought").num(t)) != 0 {
		t.Errorf("book bought %s, activity buys sum to %v", plan.at("assets", 0, "book", "bought").str(), bought)
	}

	// Heartbeat against summary and activity.
	for _, k := range [][2]node{{hb.at("planId"), plan.at("planId")}, {hb.at("planKind"), plan.at("kind")},
		{hb.at("settingsStatus"), plan.at("settingsStatus")}, {hb.at("settingsHash"), plan.at("settings", "hash")}} {
		if k[0].v != k[1].v {
			t.Errorf("heartbeat %v differs from the summary's %v", k[0].v, k[1].v)
		}
	}
	for _, k := range []string{"status", "lastCheckAt", "nextCheckAt"} {
		if hb.at("liveness", k).v != plan.at("liveness", k).v {
			t.Errorf("heartbeat liveness.%s differs from the summary", k)
		}
	}
	ex := hb.at("latestExecution")
	for hk, ak := range map[string]string{"txHash": "txHash", "blockTime": "time", "grantId": "grantId", "tokenIn": "tokenIn",
		"tokenOut": "tokenOut", "amountIn": "amountIn", "amountOut": "amountOut", "minAmountOut": "minAmountOut"} {
		if ex.at(hk).str() != newestTrade.at(ak).str() {
			t.Errorf("heartbeat latestExecution.%s differs from the newest activity trade", hk)
		}
	}
	if ex.at("block").v != newestTrade.at("block").v {
		t.Error("heartbeat latestExecution.block differs from the newest activity trade")
	}
	var rec servedRecord
	b, _ := json.Marshal(hb.at("reports", 0).v)
	if err := json.Unmarshal(b, &rec); err != nil {
		t.Fatal(err)
	}
	if rec.Report.GrantID != plan.at("latest", "grantId").str() || rec.Report.Sequence != plan.at("latest", "sequence").str() {
		t.Error("the heartbeat's newest report is not the summary's latest")
	}
}
