// Command backtest replays Trench Digger over hourly closes and compares it with plain DCA and with holding, at the
// same spend. It drives the real strategy through sdk.Engine, so the triggers, tiers, cooldown, daily limit, and the
// engine's clamp are exactly what the runner uses.
//
//	go run ./farmhands/trenchdigger/backtest -csv /tmp/ff-backtest/btc_usd_1h.csv -market BTC-USD
//
// Input: a CSV with a header and rows of ts_unix,close, one per hour. Hourly candles are flat at each close; daily
// candles take the day's first, highest, lowest, and last hourly close. Both price sources read the close, so the
// cross-check never fires. Every buy fills at the close less 0.5%, the Hedera test adapter's spread; DCA and the lump
// sum pay the same. The rate window and the budget are not binding, so variants spend what their triggers ask for,
// and the comparisons use each variant's own spend.
package main

import (
	"bufio"
	"context"
	"encoding/csv"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/big"
	"math/rand/v2"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/trenchdigger"
)

const (
	stableAddr = "0x00000000000000000000000000000000000000c1"
	assetAddr  = "0x00000000000000000000000000000000000000b7"
	feeBps     = 50
	warmupDays = 91
)

// Variant is one settings document under test.
type Variant struct {
	Name     string
	Triggers string
	Extra    string
}

// Variants are fixed before the run and all reported. They are plausible owner choices, not fitted to the data.
var Variants = []Variant{
	{"V1 24h -3%", `[{"kind":"drop24hPct","pct":3}]`, ""},
	{"V2 24h -5%", `[{"kind":"drop24hPct","pct":5}]`, ""},
	{"V3 30d high -10%", `[{"kind":"belowHighPct","days":30,"pct":10}]`, ""},
	{"V4 90d high -20%", `[{"kind":"belowHighPct","days":90,"pct":20}]`, ""},
	{"V5 20d avg -7%", `[{"kind":"belowAvgPct","days":20,"pct":7}]`, ""},
	{"V6 combo", `[{"kind":"drop24hPct","pct":5},{"kind":"belowHighPct","days":30,"pct":15},{"kind":"belowAvgPct","days":20,"pct":7}]`, ""},
	{"V7 combo, tiers x1.5", `[{"kind":"drop24hPct","pct":5},{"kind":"belowHighPct","days":30,"pct":15},{"kind":"belowAvgPct","days":20,"pct":7}]`, `,"deeperDipMultiplier":1.5`},
	{"V8 combo, 24h cooldown, 1/day", `[{"kind":"drop24hPct","pct":5},{"kind":"belowHighPct","days":30,"pct":15},{"kind":"belowAvgPct","days":20,"pct":7}]`, `,"cooldownHours":24,"maxBuysPerDay":1`},
}

func settings(v Variant) string {
	s := `{"schemaVersion":"1","farmhand":"trench-digger","rulebook":"trench-digger-1.0.0","chainId":296,` +
		`"stable":"` + stableAddr + `","assets":["` + assetAddr + `"],"triggers":` + v.Triggers +
		`,"buySize":"10","priceSource":"coinbase","maxSourceGapPct":2,"newsGate":"off"`
	if !strings.Contains(v.Extra, "cooldownHours") {
		s += `,"cooldownHours":12,"maxBuysPerDay":2`
	}
	return s + v.Extra + "}"
}

type bar struct {
	t     time.Time
	close int64
}

func load(path string) ([]bar, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	r := csv.NewReader(bufio.NewReader(f))
	if _, err := r.Read(); err != nil {
		return nil, err
	}
	var out []bar
	for {
		rec, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil || len(rec) != 2 {
			return nil, fmt.Errorf("bad row %v: %v", rec, err)
		}
		ts, err := strconv.ParseInt(rec[0], 10, 64)
		if err != nil {
			return nil, err
		}
		c, err := sdk.ParseE8(rec[1])
		if err != nil {
			return nil, fmt.Errorf("close %q: %w", rec[1], err)
		}
		if n := len(out); n > 0 && ts != out[n-1].t.Unix()+3600 {
			return nil, fmt.Errorf("gap or disorder at %d", ts)
		}
		out = append(out, bar{time.Unix(ts, 0).UTC(), c})
	}
	return out, nil
}

// daily builds daily candles from hourly bars; only full days.
func daily(bars []bar) sdk.Candles {
	var out sdk.Candles
	for i := 0; i < len(bars); {
		day := bars[i].t.Truncate(24 * time.Hour)
		j := i
		c := sdk.Candle{Start: day, Interval: 24 * time.Hour, OpenE8: bars[i].close, LowE8: bars[i].close}
		for j < len(bars) && bars[j].t.Truncate(24*time.Hour).Equal(day) {
			c.HighE8 = max(c.HighE8, bars[j].close)
			c.LowE8 = min(c.LowE8, bars[j].close)
			c.CloseE8 = bars[j].close
			j++
		}
		if j-i == 24 {
			out = append(out, c)
		}
		i = j
	}
	return out
}

type buy struct {
	t      time.Time
	usdcE6 int64
	price  int64
}

// Result is one variant over one segment.
type Result struct {
	Buys                  int
	SpendUSD              float64
	Units, DCAUnits, Lump float64
	EndPrice              float64
	LongestWaitDays       float64
	AvgCost, DCAAvgCost   float64
	// RandomAvgCost is the mean average cost of the same buys, with the same sizes, each moved to a uniformly random
	// hour within 15 days of when it happened, over 500 seeded draws. It keeps the broad spending schedule and removes
	// the dip timing: in a falling market any strategy that spends late pays less than DCA, and this control pays that
	// way too.
	RandomAvgCost            float64
	Return, DCAReturn, LumpR float64
}

func simulate(market string, bars []bar, days sdk.Candles, from, to int, v Variant) (Result, error) {
	eng, err := sdk.NewEngine(trenchdigger.Spec(), []byte(settings(v)), sdk.Options{})
	if err != nil {
		return Result{}, err
	}
	big1000 := big.NewInt(1_000_000_000_000)
	var book []sdk.Trade
	var buys []buy
	di := 0
	for i := from; i < to; i++ {
		now := bars[i].t.Add(time.Hour)
		price := bars[i].close
		for di < len(days) && !days[di].End().After(now.Truncate(24*time.Hour)) {
			di++
		}
		lo := max(0, di-120)
		hs := make(sdk.Candles, 0, 72)
		for k := max(0, i-71); k <= i; k++ {
			hs = append(hs, sdk.Candle{Start: bars[k].t, Interval: time.Hour, LowE8: bars[k].close, HighE8: bars[k].close, OpenE8: bars[k].close, CloseE8: bars[k].close})
		}
		snap := sdk.Snapshot{
			Now: now, ChainID: 296, Vault: "0x00000000000000000000000000000000000000aa", BlockTime: now,
			Stable: sdk.Token{Symbol: "tUSDC", Address: stableAddr, Decimals: 6, Balance: big1000, SpreadBps: 100,
				Oracle: &sdk.OraclePrice{PriceE8: 100_000_000, UpdatedAt: now, Usable: true}},
			Asset: sdk.Asset{
				Token: sdk.Token{Symbol: "ASSET", Address: assetAddr, Decimals: 8, Balance: new(big.Int), SpreadBps: 100,
					Oracle: &sdk.OraclePrice{PriceE8: price, UpdatedAt: now, Usable: true}},
				Market: market,
				Buy: &sdk.Grant{ID: big.NewInt(1), Exists: true, TokenIn: stableAddr, TokenOut: assetAddr,
					MaxPerTrade: big1000, Budget: big1000, Remaining: big1000, Expiry: now.Add(time.Hour), AdapterEnabled: true,
					Window: sdk.Window{Remaining: -1}},
			},
			Signals: map[string]sdk.Signal{
				sdk.SignalKey(sdk.RoleCoinbaseTicker, market): {Source: "t", At: now, MaxAge: time.Minute, Value: sdk.Price{PriceE8: price}},
				sdk.SignalKey(sdk.RoleChainlinkRound, market): {Source: "r", At: now, MaxAge: time.Minute, Value: sdk.Round{AnswerE8: price, UpdatedAt: now}},
				sdk.SignalKey(sdk.RoleCoinbaseHourly, market): {Source: "h", At: now, MaxAge: 2 * time.Hour, Value: hs},
				sdk.SignalKey(sdk.RoleCoinbaseDaily, market):  {Source: "d", At: now.Truncate(24 * time.Hour), MaxAge: 48 * time.Hour, Value: days[lo:di]},
			},
			Book: sdk.Book{Source: "backtest", Readable: true, Trades: book},
		}
		o := eng.Evaluate(context.Background(), snap)
		if o.Action != sdk.ActionBuy {
			if o.Hold != nil && (o.Hold.Code == sdk.CodeStrategyError || o.Hold.Code == sdk.CodeInvalidIntent || o.Hold.Code == trenchdigger.CodeMismatch) {
				return Result{}, fmt.Errorf("unexpected hold %s at %s: %s", o.Hold.Code, now, o.Error)
			}
			continue
		}
		amt := o.Order.AmountIn
		book = append(book, sdk.Trade{Time: now, Side: sdk.ActionBuy, Asset: "ASSET", Amount: amt})
		buys = append(buys, buy{now, amt.Int64(), price})
	}
	return summarize(bars, from, to, buys), nil
}

func summarize(bars []bar, from, to int, buys []buy) Result {
	fee := 1 - float64(feeBps)/10_000
	var r Result
	r.Buys = len(buys)
	for _, b := range buys {
		usd := float64(b.usdcE6) / 1e6
		r.SpendUSD += usd
		r.Units += usd / (float64(b.price) / 1e8) * fee
	}
	r.EndPrice = float64(bars[to-1].close) / 1e8
	// The longest stretch without a buy, including the start and the end of the segment.
	last := bars[from].t
	for _, b := range buys {
		r.LongestWaitDays = max(r.LongestWaitDays, b.t.Sub(last).Hours()/24)
		last = b.t
	}
	r.LongestWaitDays = max(r.LongestWaitDays, bars[to-1].t.Sub(last).Hours()/24)
	if r.SpendUSD == 0 {
		return r
	}
	// DCA: the same spend in equal weekly buys at each week's first hour.
	var weeks []int
	for i := from; i < to; i += 7 * 24 {
		weeks = append(weeks, i)
	}
	per := r.SpendUSD / float64(len(weeks))
	for _, i := range weeks {
		r.DCAUnits += per / (float64(bars[i].close) / 1e8) * fee
	}
	r.Lump = r.SpendUSD / (float64(bars[from].close) / 1e8) * fee
	rng := rand.New(rand.NewPCG(1, uint64(from)))
	const draws = 500
	for range draws {
		var units float64
		for _, b := range buys {
			at := from + int(b.t.Sub(bars[from].t)/time.Hour) - 1
			lo, hi := max(from, at-15*24), min(to, at+15*24+1)
			i := lo + rng.IntN(hi-lo)
			units += float64(b.usdcE6) / 1e6 / (float64(bars[i].close) / 1e8) * fee
		}
		r.RandomAvgCost += r.SpendUSD / units / draws
	}
	r.AvgCost = r.SpendUSD / r.Units
	r.DCAAvgCost = r.SpendUSD / r.DCAUnits
	r.Return = r.Units*r.EndPrice/r.SpendUSD - 1
	r.DCAReturn = r.DCAUnits*r.EndPrice/r.SpendUSD - 1
	r.LumpR = r.Lump*r.EndPrice/r.SpendUSD - 1
	return r
}

func main() {
	var paths, markets string
	flag.StringVar(&paths, "csv", "", "comma-separated hourly CSV files")
	flag.StringVar(&markets, "market", "", "comma-separated market names, one per CSV")
	flag.Parse()
	ps, ms := strings.Split(paths, ","), strings.Split(markets, ",")
	if paths == "" || len(ps) != len(ms) {
		fmt.Fprintln(os.Stderr, "usage: backtest -csv a.csv,b.csv -market BTC-USD,ETH-USD")
		os.Exit(2)
	}
	for k, p := range ps {
		bars, err := load(p)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		days := daily(bars)
		start := warmupDays * 24
		mid := start + (len(bars)-start)/2
		segs := []struct {
			name     string
			from, to int
		}{{"full", start, len(bars)}, {"first half", start, mid}, {"second half", mid, len(bars)}}
		for _, sg := range segs {
			move := float64(bars[sg.to-1].close)/float64(bars[sg.from].close) - 1
			fmt.Printf("\n### %s, %s: %s to %s, price %+.1f%%\n\n", ms[k], sg.name,
				bars[sg.from].t.Format("2006-01-02"), bars[sg.to-1].t.Format("2006-01-02"), 100*move)
			fmt.Println("| Variant | Buys | Spend $ | Result | Plain DCA, same spend | Lump sum at start | Avg cost vs DCA | Avg cost vs nearby random timing | Longest wait, days |")
			fmt.Println("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
			for _, v := range Variants {
				r, err := simulate(ms[k], bars, days, sg.from, sg.to, v)
				if err != nil {
					fmt.Fprintln(os.Stderr, err)
					os.Exit(1)
				}
				if r.Buys == 0 {
					fmt.Printf("| %s | 0 | 0 | n/a | n/a | n/a | n/a | n/a | %.0f |\n", v.Name, r.LongestWaitDays)
					continue
				}
				fmt.Printf("| %s | %d | %.0f | %+.1f%% | %+.1f%% | %+.1f%% | %+.1f%% | %+.1f%% | %.0f |\n", v.Name, r.Buys, r.SpendUSD,
					100*r.Return, 100*r.DCAReturn, 100*r.LumpR, 100*(r.AvgCost/r.DCAAvgCost-1), 100*(r.AvgCost/r.RandomAvgCost-1), r.LongestWaitDays)
			}
		}
	}
}
