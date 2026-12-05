package reporter

import (
	"encoding/json"
	"math/big"
	"strconv"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/newsgate/newsgatetest"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/weathervane"
	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/catalog"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// trendOff is a Weathervane market whose trend is off: 150 daily closes at 51,600, then two at 50,000, more than
// 3% below the average. The 23:00 hourly bar of each day closes on the day's close.
func trendOff(t *testing.T, at time.Time) sdk.Snapshot {
	t.Helper()
	const px = int64(50_000_00000000)
	closes := make([]int64, 0, 152)
	for range 150 {
		closes = append(closes, 51_600_00000000)
	}
	closes = append(closes, px, px)
	today := at.Truncate(24 * time.Hour)
	first := today.Add(-time.Duration(len(closes)) * 24 * time.Hour)
	var hourly, daily sdk.Candles
	for d, c := range closes {
		day := first.Add(time.Duration(d) * 24 * time.Hour)
		for h := 0; h < 24; h++ {
			start := day.Add(time.Duration(h) * time.Hour)
			if at.Sub(start) > 124*24*time.Hour {
				continue
			}
			v := c
			if h%2 == 0 && h != 23 {
				v += c / 1000
			}
			hourly = append(hourly, sdk.Candle{Start: start, Interval: time.Hour, LowE8: v, HighE8: v, OpenE8: v, CloseE8: v})
		}
		daily = append(daily, sdk.Candle{Start: day, Interval: 24 * time.Hour, LowE8: c, HighE8: c, OpenE8: c, CloseE8: c})
	}
	for start := today; !start.Add(time.Hour).After(at); start = start.Add(time.Hour) {
		hourly = append(hourly, sdk.Candle{Start: start, Interval: time.Hour, LowE8: px, HighE8: px, OpenE8: px, CloseE8: px})
	}
	b := sdktest.New(at, px).Ticker(px, time.Minute)
	last, _ := hourly.Last()
	b.Signal(sdk.SignalKey(weathervane.RoleHourlyLong, sdktest.Market), last.End(), 2*time.Hour, hourly)
	b.Signal(sdk.SignalKey(weathervane.RoleDailyLong, sdktest.Market), today, 48*time.Hour, daily)
	return newsgatetest.Calm(b).Build()
}

// PLAN B1b: a Weathervane trend-off tick is a hold.v2 with state waiting, reasons[0] in-cash, and a watch-buy-line
// whose price is the same tick's trend average x 1.03. The in-cash reason carries the stable, days, and asset its
// template needs, so the app renders it from the catalog.
func TestWeathervaneTrendOffHoldV2(t *testing.T) {
	at := now
	settings := `{"schemaVersion":"2","farmhand":"weathervane","rulebook":"regime-switch-2.0.0","chainId":296,` +
		`"stable":"` + "0x00000000000000000000000000000000000000c1" + `","asset":"` + "0x00000000000000000000000000000000000000b7" + `","maDays":50,"hysteresisPct":3,` +
		`"riskOnSharePct":60,"rebalanceBandPct":10,"lossParkPct":12,"onPark":"hold","resumeNonce":0,"decisionModel":"off","newsGate":"on"}`
	out := sdktest.Evaluate(t, weathervane.Spec(), settings, trendOff(t, at))
	if out.Hold == nil || out.Hold.Code != weathervane.CodeInCash {
		t.Fatalf("outcome %+v", out)
	}

	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	rec := sdkHold(t, decision.Strategy{Name: weathervane.Name, Version: weathervane.Version}, string(weathervane.CodeInCash), out)
	rec.Time = at
	r.Enqueue(rec)
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	hs := holdsV2(t, got)
	if len(rejects) != 0 || len(hs["1"]) != 1 || len(hs["2"]) != 0 {
		t.Fatalf("holds %v rejects %v outcomes %+v", hs, rejects, s.audit.outcomes())
	}
	p := hs["1"][0]
	var reasons, watch []struct {
		Code   string `json:"code"`
		Fields []struct{ Key, Kind, Value string }
	}
	if json.Unmarshal(p["reasons"], &reasons) != nil || json.Unmarshal(p["watch"], &watch) != nil {
		t.Fatal("decode")
	}
	if string(p["state"]) != `"waiting"` || string(p["reasonCode"]) != `"in-cash"` || reasons[0].Code != "in-cash" ||
		len(reasons) != 2 || reasons[1].Code != "trend" {
		t.Fatalf("hold %s %s", p["state"], p["reasons"])
	}
	have := map[string]string{}
	for _, f := range reasons[0].Fields {
		have[f.Key+"/"+f.Kind] = f.Value
	}
	if have["stable/symbol"] != sdktest.StableSymbol || have["days/count"] != "50" || have["asset/symbol"] != sdktest.AssetSymbol {
		t.Fatalf("in-cash fields %+v", reasons[0].Fields)
	}
	doc, err := catalog.Build(catalog.Roster()...)
	if err != nil {
		t.Fatal(err)
	}
	var all []catalog.V2Reason
	for _, raw := range []json.RawMessage{p["reasons"], p["watch"]} {
		var rs []catalog.V2Reason
		if err := json.Unmarshal(raw, &rs); err != nil {
			t.Fatal(err)
		}
		all = append(all, rs...)
	}
	for _, r := range all {
		if doc.Render(weathervane.Name, r, false) == doc.Fallback.Template {
			t.Errorf("%s renders the fallback: %+v", r.Code, r)
		}
	}
	if line := doc.Render(weathervane.Name, all[0], false); line != "Stayed in tUSDC. The 50-day trend for tWBTC is off, so Weathervane waits in cash." {
		t.Fatalf("in-cash renders %q", line)
	}
	var ma int64
	for _, f := range reasons[1].Fields {
		if f.Key == "ma" {
			ma, _ = strconv.ParseInt(f.Value, 10, 64)
		}
	}
	if ma <= 0 || len(watch) < 1 || watch[0].Code != "watch-buy-line" || len(watch[0].Fields) != 1 {
		t.Fatalf("ma %d watch %s", ma, p["watch"])
	}
	line := new(big.Int).Mul(big.NewInt(ma), big.NewInt(103))
	line.Quo(line, big.NewInt(100))
	if watch[0].Fields[0].Value != line.String() {
		t.Fatalf("watch-buy-line %s, want ma %d x 1.03 = %s", watch[0].Fields[0].Value, ma, line)
	}
	if string(p["checkedAt"]) != `"`+strconv.FormatInt(at.Unix(), 10)+`"` ||
		string(p["nextCheckAt"]) != `"`+strconv.FormatInt(at.Add(DefaultInterval).Unix(), 10)+`"` {
		t.Fatalf("times %s %s", p["checkedAt"], p["nextCheckAt"])
	}
}

func TestWeathervaneFinalDayDecisionV2(t *testing.T) {
	set := `{"schemaVersion":"3","farmhand":"weathervane","rulebook":"regime-switch-2.0.0","chainId":8453,` +
		`"stable":"0x00000000000000000000000000000000000000c1","asset":"0x00000000000000000000000000000000000000b7",` +
		`"maDays":50,"hysteresisPct":3,"riskOnSharePct":60,"rebalanceBandPct":10,"lossParkPct":12,` +
		`"onPark":"hold","resumeNonce":0,"decisionModel":"off","newsGate":"off","exitBeforeExpiry":true}`
	snap := trendOff(t, now)
	snap.ChainID = chainID
	snap.Asset.Token.Balance = big.NewInt(100_000)
	sell := sdktest.New(now, snap.Asset.Token.Oracle.PriceE8).SellGrant(big.NewInt(40_000), big.NewInt(80_000)).Build().Asset.Sell
	sell.Expiry = now.Add(24 * time.Hour)
	snap.Asset.Sell = sell
	out := sdktest.Evaluate(t, weathervane.Spec(), set, snap)
	if out.Order == nil || out.Action != sdk.ActionSell || out.Reasons[0].Code != weathervane.CodeExpiryExit {
		t.Fatalf("expiry outcome %+v", out)
	}

	rec := swapRecord(t)
	d, err := decision.Decode(rec.Decision, now)
	if err != nil {
		t.Fatal(err)
	}
	d.Strategy = decision.Strategy{Name: weathervane.Name, Version: weathervane.Version}
	d.GrantID, d.AmountIn = out.Order.GrantID, out.Order.AmountIn
	d.Route = append(append(nvdac.Bytes(), buyPath[20:23]...), usdc.Bytes()...)
	d.Provider.Name, d.Provider.Model, d.Provider.Answer.Choice = "rules", weathervane.Rulebook, decision.ChoiceSell
	rec.Decision, err = decision.Encode(d, now)
	if err != nil {
		t.Fatal(err)
	}
	rec.Farmhand, rec.Strategy = d.Strategy.Name, audit.Strategy{Name: d.Strategy.Name, Version: d.Strategy.Version}
	rec.Answer.Provider, rec.Answer.Model, rec.Answer.Choice = d.Provider.Name, d.Provider.Model, decision.ChoiceSell
	rec.Policy.Route.Path = d.Route
	rec.ParamsHash = out.SettingsHash
	rec.SDK = &audit.SDKTick{Outcome: out}

	idx := newFakeIndexer(t)
	setup := newSetup(t)
	reporter := setup.mustStart(t, idx.srv.URL)
	reporter.Enqueue(rec)
	closeReporter(t, reporter)
	got, rejects, _ := idx.snapshot()
	if len(rejects) != 0 {
		t.Fatalf("reports rejected: %v", rejects)
	}
	for _, received := range got {
		if received.Verified.Report.Kind != report.KindDecision {
			continue
		}
		var signed decisionV2
		if err := json.Unmarshal(received.Verified.Payload, &signed); err != nil {
			t.Fatal(err)
		}
		if signed.SchemaVersion != "2" || signed.State != "selling" || signed.SettingsHash != out.SettingsHash ||
			signed.Provider.Name != "rules" || len(signed.Reasons) != 1 ||
			signed.Reasons[0].Code != string(weathervane.CodeExpiryExit) || received.Verified.Report.GrantID.Cmp(d.GrantID) != 0 {
			t.Fatalf("signed expiry decision %+v", signed)
		}
		for _, field := range signed.Reasons[0].Fields {
			if field.Key == "at" && field.Kind == "time" && field.Value == strconv.FormatInt(sell.Expiry.Unix(), 10) {
				return
			}
		}
		t.Fatalf("missing typed expiry: %+v", signed.Reasons[0])
	}
	t.Fatalf("no signed expiry decision: %+v", setup.audit.outcomes())
}
