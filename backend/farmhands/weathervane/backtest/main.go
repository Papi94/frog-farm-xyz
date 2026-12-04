// Command backtest replays Weathervane 2 over hourly and daily candles with a simulated vault and weekly permits. It
// drives the real strategy through sdk.Engine on every hourly tick, so the daily close construction and cross-check,
// the trend replay, the guide rules, the safeguards, the sizing, and the engine's clamp are exactly what the runner
// uses. It exists to show the Go implementation reproduces the independent verification of STRATEGY.md.
//
//	go run ./farmhands/weathervane/backtest -data <dir> -asset btc
//
// -data is required: a directory with <asset>_usd_1h.csv and <asset>_usd_1d.csv, Coinbase candles with a
// ts_unix,...,close header. The candle files are not in the repository.
//
// The model follows the verifier's (VERIFY.md, wx.py): a $250 field that starts in the stable; a tick at the end of
// each hourly bar, where that bar's close is both the spot reference and the vault oracle; a permit renewed every 7
// days with a per-trade cap of 10% of the field, a budget of 60% of the field per direction, and 2 trades per 6 hours
// per direction; fills at the close less costBps; and a park the owner resumes after -resume, which sends new
// settings and so moves the book's reset time. -lag delays each fill to the close lag hours later, to model the
// verifier's one-hour timing.
package main

import (
	"bufio"
	"context"
	"encoding/csv"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/weathervane"
)

const (
	stableAddr = "0x00000000000000000000000000000000000000c1"
	assetAddr  = "0x00000000000000000000000000000000000000b7"
	stableDec  = 6
	assetDec   = 8
	field0E8   = 250 * 100_000_000
	hourlyBars = 124 * 24
	dailyBars  = 400
)

type bar struct {
	t     time.Time
	close int64
}

func load(path string, interval time.Duration) ([]bar, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	r := csv.NewReader(bufio.NewReader(f))
	head, err := r.Read()
	if err != nil {
		return nil, err
	}
	ci := -1
	for i, h := range head {
		if h == "close" {
			ci = i
		}
	}
	if ci < 0 || head[0] != "ts_unix" {
		return nil, errors.New("want a ts_unix,...,close header")
	}
	var out []bar
	for {
		row, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		ts, err := strconv.ParseInt(row[0], 10, 64)
		if err != nil {
			return nil, err
		}
		c, err := sdk.ParseE8(trimFloat(row[ci]))
		if err != nil {
			return nil, fmt.Errorf("close %q: %w", row[ci], err)
		}
		out = append(out, bar{t: time.Unix(ts, 0).UTC(), close: c})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].t.Before(out[j].t) })
	return out, nil
}

// trimFloat turns "534.0" or "1e2"-free floats into a plain decimal ParseE8 accepts.
func trimFloat(s string) string {
	if strings.ContainsAny(s, "eE") {
		f, _ := strconv.ParseFloat(s, 64)
		return strconv.FormatFloat(f, 'f', 8, 64)
	}
	return s
}

func candles(bs []bar, interval time.Duration) sdk.Candles {
	out := make(sdk.Candles, len(bs))
	for i, b := range bs {
		out[i] = sdk.Candle{Start: b.t, Interval: interval, LowE8: b.close, HighE8: b.close, OpenE8: b.close, CloseE8: b.close}
	}
	return out
}

type result struct {
	endE8    int64
	trades   int
	feesE8   int64
	mdd      float64
	avgShare float64
	parks    map[sdk.Code]int
	causes   map[sdk.Code]int
	holds    map[sdk.Code]int
	alerts   int
}

type sim struct {
	cost     int64 // bps per side
	resume   time.Duration
	lag      int
	settings string
	chain    uint64
}

func main() {
	dir := flag.String("data", "", "directory with <asset>_usd_1h.csv and <asset>_usd_1d.csv (required)")
	asset := flag.String("asset", "btc", "btc or eth")
	from := flag.String("from", "2022-01-01", "first day, UTC")
	to := flag.String("to", "2026-12-04T06:00:00Z", "end time, UTC")
	cost := flag.Int64("cost", 10, "fill cost per side in basis points")
	resume := flag.Duration("resume", 7*24*time.Hour, "time after a park when the owner resumes; 0 never resumes")
	lag := flag.Int("lag", 0, "fill this many hourly closes after the decision")
	chain := flag.Uint64("chain", 8453, "chain ID: 8453 uses Base's venue lines (fill cost alert 40 bps, gap park 50), 296 Hedera's (90, 125)")
	flag.Parse()
	if *dir == "" {
		fmt.Fprintln(os.Stderr, "backtest: -data is required: a directory with <asset>_usd_1h.csv and <asset>_usd_1d.csv")
		flag.Usage()
		os.Exit(2)
	}

	hourly, err := load(filepath.Join(*dir, *asset+"_usd_1h.csv"), time.Hour)
	must(err)
	daily, err := load(filepath.Join(*dir, *asset+"_usd_1d.csv"), 24*time.Hour)
	must(err)
	start, err := time.Parse("2006-01-02", *from)
	must(err)
	end, err := time.Parse(time.RFC3339, *to)
	must(err)

	set := fmt.Sprintf(`{"schemaVersion":"2","farmhand":"weathervane","rulebook":"regime-switch-2.0.0","chainId":%d,`+
		`"stable":"%s","asset":"%s","maDays":50,"hysteresisPct":3,"riskOnSharePct":60,"rebalanceBandPct":10,`+
		`"lossParkPct":12,"onPark":"hold","resumeNonce":0,"decisionModel":"off","newsGate":"off"}`, *chain, stableAddr, assetAddr)
	s := sim{cost: *cost, resume: *resume, lag: *lag, settings: set, chain: *chain}
	r := s.run(hourly, daily, start, end)

	firstP, lastP := priceAt(hourly, start), priceAt(hourly, end)
	bh := float64(lastP)/float64(firstP)*(1-float64(*cost)/1e4) - 1
	fmt.Printf("Weathervane %s over %s, %s to %s, %d bps per side, resume %s, lag %dh, chain %d\n",
		weathervane.Rulebook, strings.ToUpper(*asset), start.Format("2006-01-02"), end.Format(time.RFC3339), *cost, *resume, *lag, *chain)
	fmt.Printf("  end $%.2f  return %+.1f%%  trades %d  fees $%.2f  max drawdown %.1f%%  avg share %.1f%%\n",
		float64(r.endE8)/1e8, (float64(r.endE8)/field0E8-1)*100, r.trades, float64(r.feesE8)/1e8, r.mdd*100, r.avgShare*100)
	fmt.Printf("  buy and hold %+.1f%%\n", bh*100)
	fmt.Printf("  parks %v  causes %v  fill cost alerts %d\n", r.parks, r.causes, r.alerts)
	fmt.Printf("  holds %v\n", r.holds)
}

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func priceAt(hs []bar, t time.Time) int64 {
	i := sort.Search(len(hs), func(i int) bool { return !hs[i].t.Add(time.Hour).Before(t) })
	if i >= len(hs) {
		i = len(hs) - 1
	}
	return hs[i].close
}

func (s sim) run(hourly, daily []bar, start, end time.Time) result {
	eng, err := sdk.NewEngine(weathervane.Spec(), []byte(s.settings), sdk.Options{})
	must(err)
	hc, dc := candles(hourly, time.Hour), candles(daily, 24*time.Hour)
	res := result{parks: map[sdk.Code]int{}, causes: map[sdk.Code]int{}, holds: map[sdk.Code]int{}}
	stable := stableRaw(field0E8)
	units := new(big.Int)
	var book []sdk.Trade
	var reset time.Time = start
	var parked *sdk.Park
	var permitAt time.Time
	var buyCap, buyBudget, buyLeft, sellCap, sellBudget, sellLeft *big.Int
	peak, mdd := 0.0, 0.0
	shareSum, shareN := 0.0, 0
	first := sort.Search(len(hourly), func(i int) bool { return !hourly[i].t.Add(time.Hour).Before(start) })
	ctx := context.Background()
	for k := first; k < len(hourly) && !hourly[k].t.Add(time.Hour).After(end); k++ {
		now := hourly[k].t.Add(time.Hour)
		p := hourly[k].close
		fieldE8 := toE8(stable, stableDec) + usd(units, p)
		if now.Sub(start)%(24*time.Hour) == 0 {
			v := float64(fieldE8)
			peak = math.Max(peak, v)
			if peak > 0 {
				mdd = math.Max(mdd, 1-v/peak)
			}
			shareSum += float64(usd(units, p)) / v
			shareN++
		}
		if permitAt.IsZero() || now.Sub(permitAt) >= 7*24*time.Hour {
			permitAt = now
			buyCap = stableRaw(fieldE8 / 10)
			buyBudget = stableRaw(fieldE8 * 6 / 10)
			buyLeft = new(big.Int).Set(buyBudget)
			sellCap = unitsOf(fieldE8/10, p)
			sellBudget = unitsOf(fieldE8*6/10, p)
			sellLeft = new(big.Int).Set(sellBudget)
		}
		if parked != nil && s.resume > 0 && now.Sub(parked.At) >= s.resume {
			// The owner resumes: new settings move the reset time and clear the park.
			parked, reset = nil, now
		}
		hFrom := max(0, k+1-hourlyBars)
		dTo := sort.Search(len(daily), func(i int) bool { return daily[i].t.Add(24 * time.Hour).After(now) })
		dFrom := max(0, dTo-dailyBars)
		snap := sdk.Snapshot{
			Now: now, ChainID: s.chain, Vault: "0x00000000000000000000000000000000000000aa", BlockTime: now,
			Stable: sdk.Token{Symbol: "USDC", Address: stableAddr, Decimals: stableDec, Balance: new(big.Int).Set(stable), SpreadBps: 75,
				Oracle: &sdk.OraclePrice{PriceE8: 100_000_000, UpdatedAt: now, Usable: true}},
			Asset: sdk.Asset{
				Token: sdk.Token{Symbol: "BTC", Address: assetAddr, Decimals: assetDec, Balance: new(big.Int).Set(units), SpreadBps: 75,
					Oracle: &sdk.OraclePrice{PriceE8: p, UpdatedAt: now, Usable: true}},
				Market: "BTC-USD",
				Buy:    grant(1, stableAddr, assetAddr, buyCap, buyBudget, buyLeft, permitAt, book, sdk.ActionBuy, now),
				Sell:   grant(2, assetAddr, stableAddr, sellCap, sellBudget, sellLeft, permitAt, book, sdk.ActionSell, now),
			},
			Signals: map[string]sdk.Signal{
				sdk.SignalKey(sdk.RoleCoinbaseTicker, "BTC-USD"): {Source: "t", At: now, FetchedAt: now, MaxAge: 5 * time.Minute, Value: sdk.Price{PriceE8: p}},
				sdk.SignalKey(weathervane.RoleHourlyLong, "BTC-USD"): {Source: "h", At: now, FetchedAt: now, MaxAge: 2 * time.Hour,
					Value: hc[hFrom : k+1]},
				sdk.SignalKey(weathervane.RoleDailyLong, "BTC-USD"): {Source: "d", At: now, FetchedAt: now, MaxAge: 48 * time.Hour,
					Value: dc[dFrom:dTo]},
			},
			Book: sdk.Book{Source: "audit", Readable: true, Trades: book, ResetAt: reset, Parked: parked},
		}
		out := eng.Evaluate(ctx, snap)
		if code, ok := parkOf(out); ok && parked == nil {
			parked = &sdk.Park{At: now, Code: code}
			res.parks[code]++
			if len(out.Reasons) > 1 {
				res.causes[out.Reasons[1].Code]++
			}
		}
		for _, r := range out.Reasons {
			if r.Code == weathervane.CodeFillCost {
				res.alerts++
			}
		}
		if out.Action == sdk.ActionHold {
			res.holds[out.Hold.Code]++
			continue
		}
		fill := p
		if s.lag > 0 && k+s.lag < len(hourly) {
			fill = hourly[k+s.lag].close
		}
		o := out.Order
		t := sdk.Trade{Time: now, Side: o.Side, Asset: "BTC", Amount: new(big.Int).Set(o.AmountIn), OracleE8: fill}
		switch o.Side {
		case sdk.ActionBuy:
			spend := toE8(o.AmountIn, stableDec)
			fee := spend * s.cost / 10_000
			got := unitsOf(spend-fee, fill)
			stable.Sub(stable, o.AmountIn)
			units.Add(units, got)
			buyLeft.Sub(buyLeft, o.AmountIn)
			t.Out = got
			res.feesE8 += fee
		case sdk.ActionSell:
			gross := usd(o.AmountIn, fill)
			fee := gross * s.cost / 10_000
			got := stableRaw(gross - fee)
			units.Sub(units, o.AmountIn)
			stable.Add(stable, got)
			sellLeft.Sub(sellLeft, o.AmountIn)
			t.Out = got
			res.feesE8 += fee
		}
		book = append(book, t)
		res.trades++
	}
	res.endE8 = toE8(stable, stableDec) + usd(units, priceAt(hourly, end))
	res.mdd = mdd
	if shareN > 0 {
		res.avgShare = shareSum / float64(shareN)
	}
	return res
}

func parkOf(o sdk.Outcome) (sdk.Code, bool) {
	codes := []sdk.Code{}
	if o.Hold != nil {
		codes = append(codes, o.Hold.Code)
	}
	if len(o.Reasons) > 0 {
		codes = append(codes, o.Reasons[0].Code)
	}
	for _, c := range codes {
		for _, p := range weathervane.Spec().Parks {
			if c == p {
				return c, true
			}
		}
	}
	return "", false
}

// grant is a live weekly grant whose 6-hour window counts the book's trades on its side.
func grant(id int64, in, out string, capIn, budget, left *big.Int, at time.Time, book []sdk.Trade, side sdk.Action, now time.Time) *sdk.Grant {
	n := int64(0)
	for _, t := range book {
		if t.Side == side && now.Sub(t.Time) < 6*time.Hour {
			n++
		}
	}
	return &sdk.Grant{ID: big.NewInt(id), Exists: true, TokenIn: in, TokenOut: out, MaxPerTrade: new(big.Int).Set(capIn),
		Budget: new(big.Int).Set(budget), Remaining: new(big.Int).Set(left), Expiry: at.Add(7*24*time.Hour + time.Hour),
		AdapterEnabled: true, Window: sdk.Window{Limit: 2, Seconds: 21600, Remaining: max(0, 2-n)}}
}

func toE8(raw *big.Int, dec int) int64 {
	v, _ := sdk.ScaleToE8(raw, uint8(dec))
	return v
}

func usd(units *big.Int, p int64) int64 {
	v := new(big.Int).Mul(units, big.NewInt(p))
	return v.Quo(v, big.NewInt(100_000_000)).Int64()
}

func unitsOf(usdE8, p int64) *big.Int {
	if usdE8 <= 0 {
		return new(big.Int)
	}
	v := new(big.Int).Mul(big.NewInt(usdE8), big.NewInt(100_000_000))
	return v.Quo(v, big.NewInt(p))
}

func stableRaw(usdE8 int64) *big.Int {
	if usdE8 <= 0 {
		return new(big.Int)
	}
	return big.NewInt(usdE8 / 100)
}
