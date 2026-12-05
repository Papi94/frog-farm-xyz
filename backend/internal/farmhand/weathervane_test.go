package farmhand

import (
	"context"
	"math/big"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/weathervane"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

var sellPath = common.FromHex("0xb20000000000000000000078ee7ce2fe4908108c000bb8833589fcd6edb6e08f4c7c32d4f71b54bda02913")

const (
	wxPriceE8   = int64(180e8) // NVDAc at $180 on Chainlink and Coinbase
	wxSellCap   = 5_000_000    // 0.05 NVDAc per trade, $9
	wxSellTotal = 20_000_000   // 0.2 NVDAc budget
	wxSpreadBps = 200          // the vault floor: the two tokens' 100 bps spreads
	wxSellGrant = 2
)

// wxFloor is the vault's oracle floor for selling amountIn NVDAc (8 decimals) for USDC (6 decimals) at $180, less
// both tokens' spreads.
func wxFloor(amountIn int64) int64 { return amountIn * 180 / 100 * (10_000 - wxSpreadBps) / 10_000 }

// wxCandles is a market whose 50-day trend is off: 150 days at $200, then two daily closes at $180, 10% below the
// average. Hourly bars walk between the closes with a small wiggle and close each day exactly at its daily close.
func wxCandles(at time.Time) (hourly, daily sdk.Candles) {
	today := at.Truncate(24 * time.Hour)
	closes := make([]int64, 0, 152)
	for range 150 {
		closes = append(closes, 200e8)
	}
	closes = append(closes, wxPriceE8, wxPriceE8)
	first := today.Add(-time.Duration(len(closes)) * 24 * time.Hour)
	wiggle := func(v int64, h int) int64 {
		if h%2 == 0 {
			return v + v/1000
		}
		return v - v/1000
	}
	bar := func(start time.Time, d time.Duration, v int64) sdk.Candle {
		return sdk.Candle{Start: start, Interval: d, LowE8: v, HighE8: v, OpenE8: v, CloseE8: v}
	}
	prev := closes[0]
	for d, c := range closes {
		day := first.Add(time.Duration(d) * 24 * time.Hour)
		for h := 0; h < 24; h++ {
			start := day.Add(time.Duration(h) * time.Hour)
			if start.Before(today.Add(-124 * 24 * time.Hour)) {
				continue
			}
			v := prev + (c-prev)*int64(h+1)/24
			if h != 23 {
				v = wiggle(v, h)
			}
			hourly = append(hourly, bar(start, time.Hour, v))
		}
		daily = append(daily, bar(day, 24*time.Hour, c))
		prev = c
	}
	for start := today; !start.Add(time.Hour).After(at); start = start.Add(time.Hour) {
		hourly = append(hourly, bar(start, time.Hour, wiggle(wxPriceE8, start.Hour())))
	}
	return hourly, daily
}

type wxRig struct {
	h *harness
	// spent is the sell grant's spent amount the vault reports.
	spent *big.Int
	// calls records each execute call's arguments: grant, amountIn, minAmountOut.
	mu    sync.Mutex
	calls [][3]*big.Int
}

// newWxRig wires Weathervane into the runner with a buy and a sell grant: the vault holds 0.5 NVDAc ($90) and $100,
// so with the trend off the target is 0% and Weathervane exits in steps of the sell grant's per-trade cap.
func newWxRig(t *testing.T, simOut func(minOut *big.Int) *big.Int) *wxRig {
	t.Helper()
	return newWxRigWithExpiry(t, simOut, false)
}

func newWxRigWithExpiry(t *testing.T, simOut func(minOut *big.Int) *big.Int, expiryExit bool) *wxRig {
	t.Helper()
	rig := &wxRig{spent: new(big.Int)}
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceHold, 1), okSim)
	rig.h = h
	c := h.chain
	op := common.HexToAddress(h.fh.Operator)

	sellGrant := func() grantTuple {
		return grantTuple{Operator: op, Adapter: adapter, TokenIn: nvdac, TokenOut: usdc,
			MaxAmountPerTrade: big.NewInt(wxSellCap), TotalBudget: big.NewInt(wxSellTotal), Spent: new(big.Int).Set(rig.spent),
			Expiry: uint64(now.Unix() + 86400), MaxExecutionsPerWindow: 2, WindowSeconds: 6 * 3600}
	}
	buyGrant := grantTuple{Operator: op, Adapter: adapter, TokenIn: usdc, TokenOut: nvdac,
		MaxAmountPerTrade: big.NewInt(100e6), TotalBudget: big.NewInt(300e6), Spent: new(big.Int), Expiry: uint64(now.Unix() + 86400),
		MaxExecutionsPerWindow: 4, WindowSeconds: 6 * 3600}
	c.Return(vaultAddr, vault.ABI, "grantInvalidated", false)
	c.Handle(vaultAddr, vault.ABI, "getGrant", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		g := buyGrant
		if args[0].(*big.Int).Int64() == wxSellGrant {
			g = sellGrant()
		}
		return vault.ABI.Methods["getGrant"].Outputs.Pack(g)
	})
	// The floor depends on the grant's direction and the exact amount, as the vault computes it.
	c.Handle(vaultAddr, vault.ABI, "priceFloor", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		in := args[1].(*big.Int).Int64()
		// A buy: USDC (6 decimals) to NVDAc (8 decimals) at $180, so in × 10^2 / 180, less the spreads.
		floor := in * 100 / 180 * (10_000 - wxSpreadBps) / 10_000
		if args[0].(*big.Int).Int64() == wxSellGrant {
			floor = wxFloor(in)
		}
		return vault.ABI.Methods["priceFloor"].Outputs.Pack(true, big.NewInt(floor))
	})
	var lastIn, lastMin *big.Int
	c.Handle(vaultAddr, vault.ABI, "execute", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		rig.mu.Lock()
		defer rig.mu.Unlock()
		grant, in, minOut := args[0].(*big.Int), args[1].(*big.Int), args[2].(*big.Int)
		rig.calls = append(rig.calls, [3]*big.Int{grant, in, minOut})
		lastIn, lastMin = in, minOut
		return vault.ABI.Methods["execute"].Outputs.Pack(simOut(minOut))
	})
	ev := vault.ABI.Events["Executed"]
	c.ReceiptFor = func(*types.Transaction) *types.Receipt {
		rig.mu.Lock()
		in, minOut := lastIn, lastMin
		rig.mu.Unlock()
		data, _ := ev.Inputs.NonIndexed().Pack(nvdac, usdc, in, simOut(minOut), minOut, vault.RouteHash(sellPath))
		return &types.Receipt{Status: types.ReceiptStatusSuccessful, BlockNumber: big.NewInt(101), Logs: []*types.Log{{
			Address: vaultAddr, Data: data,
			Topics: []common.Hash{ev.ID, common.BigToHash(big.NewInt(wxSellGrant)), common.BytesToHash(op.Bytes())}}}}
	}

	// The policy, rebuilt with the sell grant and both routes.
	prm := h.fh.Params
	prm.GrantIDs.Sell = big.NewInt(wxSellGrant)
	h.fh.Params = prm
	vc := vault.NewClient(c, vaultAddr)
	resolver := &route.Resolver{ChainID: 8453, Static: []route.Static{
		{TokenIn: usdc, TokenOut: nvdac, Encoding: route.EncodingV3Path, Path: buyPath},
		{TokenIn: nvdac, TokenOut: usdc, Encoding: route.EncodingV3Path, Path: sellPath},
	}}
	pol, err := policy.New(policy.Config{ChainID: 8453, Params: prm, Operator: op, MarketOpen: func(time.Time) bool { return true },
		ExpectedFeeds: map[common.Address]common.Address{usdc: usdcFeed, nvdac: nvdaFeed},
		DecisionTTL:   time.Minute, Deadline: 3 * time.Minute}, vc, resolver)
	if err != nil {
		t.Fatal(err)
	}
	h.fh.Policy = pol

	settings := `{"schemaVersion":"2","farmhand":"weathervane","rulebook":"regime-switch-2.0.0","chainId":8453,` +
		`"stable":"` + strings.ToLower(usdc.Hex()) + `","asset":"` + strings.ToLower(nvdac.Hex()) + `","maDays":50,` +
		`"hysteresisPct":3,"riskOnSharePct":60,"rebalanceBandPct":10,"lossParkPct":12,"onPark":"hold","resumeNonce":0,` +
		`"decisionModel":"off","newsGate":"off"}`
	if expiryExit {
		settings = strings.Replace(settings, `"schemaVersion":"2"`, `"schemaVersion":"3","exitBeforeExpiry":true`, 1)
	}
	hourly, daily := wxCandles(now)
	last, _ := hourly.Last()
	withSDK(t, h, weathervane.Spec(), settings,
		stubSource{sdk.SignalKey(sdk.RoleCoinbaseTicker, "NVDA-USD"), func() (time.Time, any) { return now, sdk.Price{PriceE8: wxPriceE8} }},
		stubSource{sdk.SignalKey(weathervane.RoleHourlyLong, "NVDA-USD"), func() (time.Time, any) { return last.End(), hourly }},
		stubSource{sdk.SignalKey(weathervane.RoleDailyLong, "NVDA-USD"), func() (time.Time, any) { return now.Truncate(24 * time.Hour), daily }},
	)
	if n := len(h.fh.SDK.Sources); n != 3 {
		t.Fatalf("newsGate off still fetches news: %d sources", n)
	}
	rig.snapshot()
	return rig
}

// snapshot sets the runner's chain snapshot: balances, fresh Chainlink prices, and both grants as the vault reports
// them now.
func (r *wxRig) snapshot() {
	h := r.h
	snap := h.fh.Snapshots.(fixedSnapshot).s
	snap.Stock.VaultBalance = big.NewInt(50_000_000)
	snap.Stock.Price = &market.Price{Feed: nvdaFeed, Answer: big.NewInt(wxPriceE8), Decimals: 8, UpdatedAt: now.Unix(), Usable: true}
	snap.Quote.VaultBalance = big.NewInt(100e6)
	snap.Quote.Price = &market.Price{Feed: usdcFeed, Answer: big.NewInt(1e8), Decimals: 8, UpdatedAt: now.Unix(), Usable: true}
	vc := vault.NewClient(h.chain, vaultAddr)
	buy, _ := vc.GetGrant(context.Background(), big.NewInt(1))
	sell, _ := vc.GetGrant(context.Background(), big.NewInt(wxSellGrant))
	snap.Grants = []market.Grant{
		{Side: "buy", ID: big.NewInt(1), Grant: buy, Remaining: buy.Remaining(), AdapterEnabled: true, RateLimit: &vault.RateLimit{Remaining: 4}},
		{Side: "sell", ID: big.NewInt(wxSellGrant), Grant: sell, Remaining: sell.Remaining(), AdapterEnabled: true, RateLimit: &vault.RateLimit{Remaining: 2}},
	}
	h.fh.Snapshots = fixedSnapshot{snap}
}

// A Weathervane trend-off exit goes through the real runner: the engine sizes it to the sell grant's per-trade cap,
// the policy reads the grant and the vault's oracle floor on-chain and builds the decision with that floor as
// minAmountOut, the simulation checks the output against it, and only then is it signed.
func TestWeathervaneTrendOffSellThroughTheRunner(t *testing.T) {
	rig := newWxRig(t, func(minOut *big.Int) *big.Int { return new(big.Int).Add(minOut, big.NewInt(150_000)) })
	h := rig.h
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	o := rec.SDK.Outcome
	if o.Action != sdk.ActionSell || o.Order == nil || o.Order.AmountIn.Int64() != wxSellCap || o.Order.GrantID.Int64() != wxSellGrant {
		t.Fatalf("outcome %+v order %+v hold %+v", o.Action, o.Order, o.Hold)
	}
	if len(o.Reasons) == 0 || o.Reasons[0].Code != weathervane.CodeTrendOff {
		t.Fatalf("reasons %+v", o.Reasons)
	}
	if rec.Execution == nil || rec.Execution.Status != exec.StatusConfirmed || len(h.chain.Sent) != 1 {
		t.Fatalf("execution %+v", rec.Execution)
	}
	d, err := decision.Decode(rec.Decision, now)
	if err != nil {
		t.Fatal(err)
	}
	if d.GrantID.Int64() != wxSellGrant || d.AmountIn.Int64() != wxSellCap || d.MinAmountOut.Int64() != wxFloor(wxSellCap) ||
		d.Strategy.Name != weathervane.Name || d.Provider.Model != weathervane.Rulebook {
		t.Fatalf("decision %+v", d)
	}
	// The simulation and the signed transaction both carry the floor.
	for _, c := range rig.calls {
		if c[0].Int64() != wxSellGrant || c[1].Int64() != wxSellCap || c[2].Int64() != wxFloor(wxSellCap) {
			t.Fatalf("execute call %v", c)
		}
	}
	if len(rig.calls) < 1 || rec.Policy.Floor.Int64() != wxFloor(wxSellCap) {
		t.Fatalf("calls %d floor %v", len(rig.calls), rec.Policy.Floor)
	}
	if b := h.fh.SDK.Book; len(b) != 1 || b[0].Side != sdk.ActionSell || b[0].Amount.Int64() != wxSellCap ||
		b[0].Out.Int64() != wxFloor(wxSellCap)+150_000 || b[0].OracleE8 != wxPriceE8 {
		t.Fatalf("book %+v", b)
	}
}

// The sell grant's budget limits the exit: with less left than one cap, the order shrinks to what is left; with
// nothing left, the tick holds before policy and nothing is simulated or sent.
func TestWeathervaneSellRespectsTheBudget(t *testing.T) {
	rig := newWxRig(t, func(minOut *big.Int) *big.Int { return new(big.Int).Set(minOut) })
	h := rig.h
	rig.spent = big.NewInt(wxSellTotal - 3_000_000)
	rig.snapshot()
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	d, err := decision.Decode(rec.Decision, now)
	if err != nil || d.AmountIn.Int64() != 3_000_000 || d.MinAmountOut.Int64() != wxFloor(3_000_000) || len(h.chain.Sent) != 1 {
		t.Fatalf("decision %+v %v, sent %d, order %+v", d, err, len(h.chain.Sent), rec.SDK.Outcome.Order)
	}

	// A fresh vault whose sell budget is spent.
	rig = newWxRig(t, func(minOut *big.Int) *big.Int { return new(big.Int).Set(minOut) })
	h = rig.h
	rig.spent = big.NewInt(wxSellTotal)
	rig.snapshot()
	rec, err = h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.SDK == nil || rec.SDK.Outcome.Action != sdk.ActionHold || rec.SDK.Outcome.Hold == nil || rec.Execution != nil ||
		len(rig.calls) != 0 || len(h.chain.Sent) != 0 {
		t.Fatalf("spent budget: %+v, execution %+v", rec.SDK, rec.Execution)
	}
	// Weathervane sizes inside the remaining budget, so it asks for nothing and holds too-small; the engine's own
	// permit check would hold budget-spent.
	if c := rec.SDK.Outcome.Hold.Code; c != sdk.CodeTooSmall && c != sdk.CodeBudgetSpent {
		t.Fatalf("spent budget held with %s", c)
	}
}

// The policy enforces the sell grant's limits on its own: a sell target far above the per-trade cap is cut to the cap
// with on-chain reads, and the floor is the vault's for that amount.
func TestPolicyClampsAWeathervaneSell(t *testing.T) {
	rig := newWxRig(t, func(minOut *big.Int) *big.Int { return minOut })
	h := rig.h
	snap, _ := h.fh.Snapshots.Read(context.Background(), h.fh.Request)
	ans := provider.Answer{Provider: provider.NameRules, Model: weathervane.Rulebook, Choice: decision.ChoiceSell, Confidence: 1}
	res, err := h.fh.Policy.DecideSized(context.Background(), now, snap, ans, nil, big.NewInt(1e12))
	if err != nil {
		t.Fatal(err)
	}
	if res.Kind != decision.KindSwap || res.Decision.AmountIn.Int64() != wxSellCap || res.Decision.MinAmountOut.Int64() != wxFloor(wxSellCap) {
		t.Fatalf("result %+v", res)
	}
}

// A simulated output below the oracle floor never reaches signing: the vault would revert it, and the runner does
// not send it.
func TestWeathervaneSellBelowTheFloorIsNotSent(t *testing.T) {
	rig := newWxRig(t, func(minOut *big.Int) *big.Int { return new(big.Int).Sub(minOut, big.NewInt(1)) })
	h := rig.h
	rec, err := h.fh.Tick(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if rec.SDK.Outcome.Action != sdk.ActionSell || rec.Execution == nil || rec.Execution.Status != exec.StatusSimulationFailed ||
		len(h.chain.Sent) != 0 || len(h.fh.SDK.Book) != 0 {
		t.Fatalf("execution %+v sent %d", rec.Execution, len(h.chain.Sent))
	}
}

func TestWeathervaneExpiryExitUsesChainlinkFloor(t *testing.T) {
	for _, delta := range []int64{1, -1} {
		name := "above floor"
		if delta < 0 {
			name = "below floor"
		}
		t.Run(name, func(t *testing.T) {
			rig := newWxRigWithExpiry(t, func(minOut *big.Int) *big.Int { return new(big.Int).Add(minOut, big.NewInt(delta)) }, true)
			rig.spent.SetInt64(wxSellTotal - 3_000_000)
			rig.snapshot()
			rec, err := rig.h.fh.Tick(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			out := rec.SDK.Outcome
			d, err := decision.Decode(rec.Decision, now)
			if err != nil || out.Action != sdk.ActionSell || out.Reasons[0].Code != weathervane.CodeExpiryExit ||
				d.GrantID.Int64() != wxSellGrant || d.AmountIn.Int64() != 3_000_000 || d.MinAmountOut.Int64() != wxFloor(3_000_000) {
				t.Fatalf("expiry decision %+v, outcome %+v, error %v", d, out, err)
			}
			for _, call := range rig.calls {
				if call[0].Int64() != wxSellGrant || call[1].Int64() != 3_000_000 || call[2].Int64() != wxFloor(3_000_000) {
					t.Fatalf("execute call %v", call)
				}
			}
			if delta < 0 {
				if rec.Execution == nil || rec.Execution.Status != exec.StatusSimulationFailed || len(rig.h.chain.Sent) != 0 {
					t.Fatalf("below-floor execution %+v, sends %d", rec.Execution, len(rig.h.chain.Sent))
				}
				return
			}
			if rec.Execution == nil || rec.Execution.Status != exec.StatusConfirmed || len(rig.h.chain.Sent) != 1 {
				t.Fatalf("execution %+v, sends %d", rec.Execution, len(rig.h.chain.Sent))
			}
			rec, err = rig.h.fh.Tick(context.Background())
			if err != nil || rec.Policy == nil || rec.Policy.Kind != decision.KindHold || rec.Execution != nil || len(rig.h.chain.Sent) != 1 {
				t.Fatalf("repeat tick %+v, sends %d, error %v", rec.Policy, len(rig.h.chain.Sent), err)
			}
		})
	}
}
