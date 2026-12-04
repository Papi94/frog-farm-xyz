package trenchdigger

import (
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/costbasis"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sdktest"
	"github.com/santhosh-tekuri/jsonschema/v6"
)

// settingsV2 is a trench-digger.v2 document with the given exit member, such as `,"exit":{...}`, or none.
func settingsV2(exit string) string {
	s := settings("")
	s = strings.Replace(s, `"schemaVersion":"1"`, `"schemaVersion":"2"`, 1)
	s = strings.Replace(s, `"rulebook":"trench-digger-1.0.0"`, `"rulebook":"trench-digger-2.0.0"`, 1)
	return strings.TrimSuffix(s, "}") + exit + "}"
}

func takeProfit(up, share int, after string) string {
	return fmt.Sprintf(`,"exit":{"mode":"takeProfit","upPct":%d,"sellSharePct":%d,"after":%q}`, up, share, after)
}

var txN int

// fill is a confirmed fill on the default asset, age ago.
func fill(age time.Duration, side sdk.Action, paid, got int64) sdk.Trade {
	txN++
	return sdk.Trade{Time: now.Add(-age), Side: side, Asset: sdktest.AssetSymbol, Amount: big.NewInt(paid), Out: big.NewInt(got),
		Filled: true, TxHash: fmt.Sprintf("0x%064x", txN), Block: uint64(100 + txN)}
}

// bought is a book of two buys: 10 tUSDC for 0.0002 tWBTC at 50,000 and 10 tUSDC for 0.00025 at 40,000. Its
// basis is 20 tUSDC for 0.00045 tWBTC, an average of $44,444.44, so at 50,000 it is up 12.5%.
func bought(b *sdktest.Builder) *sdktest.Builder {
	return b.Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, fill(72*time.Hour, sdk.ActionBuy, 10_000000, 20000), fill(48*time.Hour, sdk.ActionBuy, 10_000000, 25000))
		s.Book.ResetAt = now.Add(-96 * time.Hour)
	}).AssetBalance(big.NewInt(45000)).SellGrant(big.NewInt(1_000_000), big.NewInt(1_000_000))
}

func TestTakeProfitWaiting(t *testing.T) {
	o := eval(t, settingsV2(takeProfit(15, 50, AfterStop)), bought(calm()))
	wantHold(t, o, CodeTPWaiting, "Up 12.5% on tWBTC. Selling 50% at +15%.")
	r := o.Reasons[0]
	for key, want := range map[string]int64{"upNowPct": 1250, "targetPct": 1500, "basis": 20_00000000, "value": 22_50000000,
		"avgCost": 4_444_444_444_444, "share": 5000, "fills": 2} {
		if f, ok := r.Field(key); !ok || f.Int != want {
			t.Errorf("%s = %+v, want %d", key, f, want)
		}
	}
	if len(o.Reasons) != 2 || o.Reasons[1].Code != CodeNoDip {
		t.Fatalf("the dip decision should follow: %+v", o.Reasons)
	}
}

func TestTakeProfitSellsShareOfOwnPosition(t *testing.T) {
	o := eval(t, settingsV2(takeProfit(10, 50, AfterStop)), bought(calm()))
	if o.Action != sdk.ActionSell || o.Order.AmountIn.Int64() != 22500 || o.Order.LimitedBy != "request" || o.Reasons[0].Code != CodeTPSold {
		t.Fatalf("outcome = %s %+v %+v %s", o.Action, o.Order, o.Hold, o.Error)
	}
	if o.Journal != "Sold 0.000225 tWBTC to take profit on tWBTC. It was up 12.5% on its cost of $20, past the +10% line." {
		t.Fatalf("journal = %q", o.Journal)
	}
	// 100% sells exactly the units Trench Digger bought, never the owner's own deposit beside them.
	deposit := bought(calm()).AssetBalance(big.NewInt(1_00000000))
	o = eval(t, settingsV2(takeProfit(10, 100, AfterStop)), deposit)
	if o.Action != sdk.ActionSell || o.Order.AmountIn.Int64() != 45000 {
		t.Fatalf("100%% sale = %+v", o.Order)
	}
	// The sell grant caps the sale.
	capped := bought(calm()).SellGrant(big.NewInt(10000), big.NewInt(1_000_000))
	o = eval(t, settingsV2(takeProfit(10, 100, AfterStop)), capped)
	if o.Action != sdk.ActionSell || o.Order.AmountIn.Int64() != 10000 || o.Order.LimitedBy != "per-trade-cap" {
		t.Fatalf("capped sale = %+v", o.Order)
	}
}

func TestTakeProfitCountsOnlyOwnFills(t *testing.T) {
	// The owner's deposit alone is no position: nothing to sell.
	deposit := calm().AssetBalance(big.NewInt(1_00000000)).SellGrant(big.NewInt(1_000_000), big.NewInt(1_000_000))
	wantHold(t, eval(t, settingsV2(takeProfit(5, 100, AfterStop)), deposit), CodeNoDip, "")
	// Unconfirmed, reverted, and other assets' trades are not fills.
	noise := bought(calm()).Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades,
			sdk.Trade{Time: now.Add(-40 * time.Hour), Side: sdk.ActionBuy, Asset: sdktest.AssetSymbol, Amount: big.NewInt(10_000000), TxHash: "0x01"},
			sdk.Trade{Time: now.Add(-39 * time.Hour), Side: sdk.ActionBuy, Asset: "tWETH", Amount: big.NewInt(1), Out: big.NewInt(1), Filled: true})
	})
	o := eval(t, settingsV2(takeProfit(15, 50, AfterStop)), noise)
	if f, _ := o.Reasons[0].Field("fills"); f.Int != 2 {
		t.Fatalf("fills = %d", f.Int)
	}
	// A book that sells more than it bought is not Trench Digger's own: it holds and never sells.
	bad := bought(calm()).Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, fill(time.Hour, sdk.ActionSell, 50000, 1))
	})
	wantHold(t, eval(t, settingsV2(takeProfit(5, 50, AfterRepeat)), bad), CodeBasisError, "")
}

func TestTakeProfitStopFinishes(t *testing.T) {
	sold := bought(dropped24h(calm(), 53_000_00000000)).Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, fill(time.Hour, sdk.ActionSell, 22500, 11_250000))
	})
	// A dip that would buy: finished means no more buys.
	wantHold(t, eval(t, settingsV2(takeProfit(10, 50, AfterStop)), sold), CodeFinished,
		"Finished: took profit on tWBTC. Sold 0.000225 tWBTC for 11.25 tUSDC. No more buys of tWBTC.")
	// A sale before the current settings took effect does not finish the new settings.
	resumed := sold.Edit(func(s *sdk.Snapshot) { s.Book.ResetAt = now.Add(-time.Minute) })
	if o := eval(t, settingsV2(takeProfit(10, 50, AfterStop)), resumed); o.Hold != nil && o.Hold.Code == CodeFinished {
		t.Fatal("a sale under earlier settings finished the new ones")
	}
}

func TestTakeProfitRepeat(t *testing.T) {
	// Builders are mutable, so each case starts from a fresh one.
	sold := func() *sdktest.Builder {
		return bought(calm()).Edit(func(s *sdk.Snapshot) {
			s.Book.Trades = append(s.Book.Trades, fill(20*time.Hour, sdk.ActionSell, 22500, 11_250000))
		})
	}
	// Still up 12.5% on the rest, but no buy since the sale: the next sale waits for a dip buy.
	wantHold(t, eval(t, settingsV2(takeProfit(10, 50, AfterRepeat)), sold()), CodeTPRearm, "")
	// A dip still buys with the remaining budget, and the buy carries the take-profit progress.
	o := eval(t, settingsV2(takeProfit(10, 50, AfterRepeat)), dropped24h(sold(), 53_000_00000000))
	wantBuy(t, o, 10, CodeDip24h, "")
	if last := o.Reasons[len(o.Reasons)-1]; last.Code != CodeTPRearm {
		t.Fatalf("the buy should carry the take-profit progress: %+v", o.Reasons)
	}
	// After that buy fills, the target arms again: 22500 + 25000 = 47500 units for 20 tUSDC, up 18.75% at 50,000,
	// and half, 23750, sells.
	rebought := sold().Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, fill(13*time.Hour, sdk.ActionBuy, 10_000000, 25000))
	})
	o = eval(t, settingsV2(takeProfit(10, 50, AfterRepeat)), rebought)
	if o.Action != sdk.ActionSell || o.Order.AmountIn.Int64() != 23750 {
		t.Fatalf("repeat sale = %s %+v %+v", o.Action, o.Order, o.Hold)
	}
}

func TestTakeProfitHoldsOnStaleOrDisagreeingPrices(t *testing.T) {
	set := settingsV2(takeProfit(10, 50, AfterStop))
	wantHold(t, eval(t, set, bought(calm()).Round(price, 48*time.Hour)), sdk.CodeSourceStale, "")
	wantHold(t, eval(t, set, bought(calm()).Oracle(func(o *sdk.OraclePrice) { o.Usable = false })), sdk.CodePriceStale, "")
	wantHold(t, eval(t, set, bought(calm()).Edit(func(s *sdk.Snapshot) { s.Stable.Oracle.Usable = false })), sdk.CodePriceStale, "")
	wantHold(t, eval(t, set, bought(calm()).Ticker(54_000_00000000, time.Minute)), CodeSourceGap, "")
}

func TestTakeProfitIgnoresBuyOnlyChecks(t *testing.T) {
	set := settingsV2(takeProfit(10, 50, AfterStop))
	// The News Gate holds buys only: with every news source down, the sale still goes.
	down := bought(calm()).Edit(func(s *sdk.Snapshot) {
		for k := range s.Signals {
			if strings.HasPrefix(k, "news.") {
				delete(s.Signals, k)
			}
		}
	})
	if o := eval(t, set, down); o.Action != sdk.ActionSell {
		t.Fatalf("news gate held a sale: %+v", o.Hold)
	}
	// The buy cooldown and daily limit do not hold a sale.
	paced := bought(calm()).Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, fill(time.Hour, sdk.ActionBuy, 0, 0), fill(30*time.Minute, sdk.ActionBuy, 0, 0))
	})
	if o := eval(t, set, paced); o.Action != sdk.ActionSell {
		t.Fatalf("buy pacing held a sale: %+v", o.Hold)
	}
	// But they still hold a buy.
	pacedDip := dropped24h(paced, 53_000_00000000)
	if o := eval(t, settingsV2(takeProfit(50, 50, AfterStop)), pacedDip); o.Action != sdk.ActionHold || o.Hold.Code != CodeCooldown {
		t.Fatalf("buy pacing: %s %+v", o.Action, o.Hold)
	}
}

func TestTakeProfitPendingSale(t *testing.T) {
	pending := bought(calm()).Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, sdk.Trade{Time: now.Add(-10 * time.Minute), Side: sdk.ActionSell, Asset: sdktest.AssetSymbol,
			Amount: big.NewInt(22500), Pending: true, TxHash: "0x02"})
	})
	wantHold(t, eval(t, settingsV2(takeProfit(10, 50, AfterRepeat)), pending), CodeTPPending, "")
}

// With hold, the default, Trench Digger never sells: the engine refuses a sale, and the position, however far up,
// changes nothing.
func TestHoldExitNeverSells(t *testing.T) {
	for _, set := range []string{settings(""), settingsV2(""), settingsV2(`,"exit":{"mode":"hold"}`)} {
		o := eval(t, set, bought(calm()).Ticker(90_000_00000000, time.Minute).Round(90_000_00000000, time.Minute))
		wantHold(t, o, CodeNoDip, "")
		v, err := DecodeSettings([]byte(set))
		if err != nil || Spec().SellsWith(v) || v.Exit.Mode != ExitHold {
			t.Fatalf("%s: %+v %v", set, v, err)
		}
	}
	eng, err := sdk.NewEngine(Spec(), []byte(settingsV2("")), sdk.Options{})
	if err != nil || eng.Sells() {
		t.Fatalf("hold engine sells: %v", err)
	}
}

func TestSettingsSchemaIDs(t *testing.T) {
	set, err := sdk.LoadSettings(Spec().Settings, []byte(settings("")))
	if err != nil || set.Schema != SettingsSchemaV1 {
		t.Fatalf("v1 = %+v %v", set, err)
	}
	set, err = sdk.LoadSettings(Spec().Settings, []byte(settingsV2(takeProfit(10, 50, AfterStop))))
	if err != nil || set.Schema != SettingsSchema {
		t.Fatalf("v2 = %+v %v", set, err)
	}
	if !sdk.CodecReads(Spec().Settings, "trench-digger.v1") || !sdk.CodecReads(Spec().Settings, "trench-digger.v2") {
		t.Fatal("codec does not read both versions")
	}
}

// TestSettingsV2AgreeWithSchema runs the Go decoder over the shared trench-digger.v2 fixtures the settings package
// and the web app read: it accepts exactly the schema-valid documents.
func TestSettingsV2AgreeWithSchema(t *testing.T) {
	abs, err := filepath.Abs("../../../schemas/farmhands/trench-digger.v2.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	sch, err := c.Compile(abs)
	if err != nil {
		t.Fatal(err)
	}
	root := "../../../schemas/examples/farmhands/trench-digger.v2"
	for _, dir := range []string{"valid", "invalid", "rules"} {
		entries, err := os.ReadDir(filepath.Join(root, dir))
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			b, err := os.ReadFile(filepath.Join(root, dir, e.Name()))
			if err != nil {
				t.Fatal(err)
			}
			doc := b
			if dir == "rules" {
				// A rules fixture wraps the document with its permit and expected issues.
				var w struct {
					Settings json.RawMessage `json:"settings"`
				}
				if err := json.Unmarshal(b, &w); err != nil || len(w.Settings) == 0 {
					continue
				}
				doc = w.Settings
			}
			t.Run(dir+"/"+e.Name(), func(t *testing.T) {
				inst, err := jsonschema.UnmarshalJSON(strings.NewReader(string(doc)))
				if err != nil {
					t.Fatal(err)
				}
				serr := sch.Validate(inst)
				_, derr := DecodeSettings(doc)
				if (serr == nil) != (derr == nil) {
					t.Fatalf("schema %v, decoder %v", serr, derr)
				}
				if (serr == nil) != (dir != "invalid") {
					t.Fatalf("schema: %v", serr)
				}
			})
		}
	}
}

func TestTakeProfitDecideIsPure(t *testing.T) {
	s, err := DecodeSettings([]byte(settingsV2(takeProfit(10, 50, AfterStop))))
	if err != nil {
		t.Fatal(err)
	}
	snap := bought(calm()).Build()
	a, _ := New(s).Decide(context.Background(), snap)
	b, _ := New(s).Decide(context.Background(), snap)
	if a.Action != b.Action || a.AmountIn.Cmp(b.AmountIn) != 0 {
		t.Fatal("Decide is not deterministic")
	}
}

// A clamped 100% sale leaves part of its target: never finished while any of it is unsold. The rest sells while the
// line holds, waits as take-profit-partial below it, and holds with sell-permission-too-small when the grant is spent.
func TestTakeProfitPartialExit(t *testing.T) {
	set := settingsV2(takeProfit(10, 100, AfterStop))
	clamped := func() *sdktest.Builder {
		return bought(calm()).Edit(func(s *sdk.Snapshot) {
			s.Book.Trades = append(s.Book.Trades, fill(time.Hour, sdk.ActionSell, 10000, 5_000000))
		})
	}
	o := eval(t, set, clamped())
	if o.Action != sdk.ActionSell || o.Order.AmountIn.Int64() != 35000 || o.Reasons[0].Code != CodeTPSold {
		t.Fatalf("rest of the exit = %s %+v %+v", o.Action, o.Order, o.Hold)
	}
	// Below the line: partial, not finished, and no buys with stop even on a dip.
	below := dropped24h(clamped().Ticker(48_000_00000000, time.Minute).Round(48_000_00000000, time.Minute), 53_000_00000000)
	o = eval(t, set, below)
	wantHold(t, o, CodeTPPartial, "Took part of the profit on tWBTC. 0.00035 tWBTC is left to sell while it is up +10%, now up 7.99%.")
	// The sell grant has nothing left: hold with the numbers the owner needs to raise it.
	spent := clamped().SellGrant(big.NewInt(1_000_000), big.NewInt(0))
	o = eval(t, set, spent)
	wantHold(t, o, CodeSellTooLow, "")
	if need, _ := o.Hold.Field("need"); need.Raw.Int64() != 35000 {
		t.Fatalf("need = %v", need.Raw)
	}
	// Once the target is sold, it is finished.
	done := clamped().Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, fill(30*time.Minute, sdk.ActionSell, 35000, 17_000000))
	})
	wantHold(t, eval(t, set, done), CodeFinished, "")
}

// A sale whose outcome is unknown holds every later sale, however old it is.
func TestTakeProfitOldPendingSaleStillHolds(t *testing.T) {
	old := bought(calm()).Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, sdk.Trade{Time: now.Add(-30 * time.Hour), Side: sdk.ActionSell, Asset: sdktest.AssetSymbol,
			Amount: big.NewInt(22500), Pending: true, TxHash: "0x03"})
	})
	wantHold(t, eval(t, settingsV2(takeProfit(10, 50, AfterRepeat)), old), CodeTPPending, "")
}

// run plays ticks on a market at 50,000, applying each sale to the book as a fill, and moves the settings' reset time
// to the tick at resetAt (an owner settings update). The market stays fresh at now, so the ticks are stamped a minute
// apart just before it. It returns each tick's outcome code and the total sold.
func run(t *testing.T, set string, ticks, resetAt int, perTrade int64) ([]sdk.Code, int64) {
	t.Helper()
	b := bought(calm())
	if perTrade > 0 {
		b.SellGrant(big.NewInt(perTrade), big.NewInt(1_000_000))
	}
	var codes []sdk.Code
	var sold int64
	for i := range ticks {
		at := now.Add(-time.Duration(ticks-i) * time.Minute)
		snap := b.Build()
		if i == resetAt {
			b.Edit(func(s *sdk.Snapshot) { s.Book.ResetAt = at })
			snap.Book.ResetAt = at
		}
		o := sdktest.Evaluate(t, Spec(), set, snap)
		if o.Action == sdk.ActionSell {
			q := o.Order.AmountIn.Int64()
			sold += q
			codes = append(codes, o.Reasons[0].Code)
			b.Edit(func(s *sdk.Snapshot) {
				txN++
				s.Book.Trades = append(s.Book.Trades, sdk.Trade{Time: at, Side: sdk.ActionSell, Asset: sdktest.AssetSymbol,
					Amount: big.NewInt(q), Out: big.NewInt(q * 500), Filled: true, TxHash: fmt.Sprintf("0x%064x", txN)})
				s.Asset.Token.Balance = new(big.Int).Sub(s.Asset.Token.Balance, big.NewInt(q))
			})
			continue
		}
		codes = append(codes, o.Hold.Code)
	}
	return codes, sold
}

// Regression: an owner settings update after a sale must not turn the finished exit into a sale every tick. The new
// settings start one fresh exit on what is left, with its own target, and then reach their terminal state.
func TestTakeProfitSettingsUpdateAfterSale(t *testing.T) {
	// stop, 50%: sell 22500 of 45000, finished; after the update one fresh sale of half the rest, 11250, finished.
	codes, sold := run(t, settingsV2(takeProfit(10, 50, AfterStop)), 6, 2, 0)
	want := []sdk.Code{CodeTPSold, CodeFinished, CodeTPSold, CodeFinished, CodeFinished, CodeFinished}
	if fmt.Sprint(codes) != fmt.Sprint(want) || sold != 33750 {
		t.Fatalf("stop: codes %v sold %d, want %v and 33750", codes, sold, want)
	}
	// repeat, 50%: one sale, then waiting for a buy; after the update one fresh sale, then waiting again.
	codes, sold = run(t, settingsV2(takeProfit(10, 50, AfterRepeat)), 6, 2, 0)
	if codes[0] != CodeTPSold || codes[1] != CodeTPRearm || codes[2] != CodeTPSold || codes[3] != CodeTPRearm ||
		codes[4] != CodeTPRearm || codes[5] != CodeTPRearm || sold != 33750 {
		t.Fatalf("repeat: codes %v sold %d", codes, sold)
	}
	// With no update the exit sells exactly its target.
	if _, sold := run(t, settingsV2(takeProfit(10, 50, AfterStop)), 6, -1, 0); sold != 22500 {
		t.Fatalf("no update: sold %d", sold)
	}
	// An update in the middle of a 100% exit clamped to 20000 per trade restarts the target on what is left, never
	// beyond it: 20000, then 20000 and 5000 of the 25000 left, then finished.
	codes, sold = run(t, settingsV2(takeProfit(10, 100, AfterStop)), 6, 1, 20000)
	if sold != 45000 || fmt.Sprint(codes) != fmt.Sprint([]sdk.Code{CodeTPSold, CodeTPSold, CodeTPSold, CodeFinished, CodeFinished, CodeFinished}) {
		t.Fatalf("100%%: codes %v sold %d", codes, sold)
	}
}

func TestSalePendingUnknownNamesTheTransaction(t *testing.T) {
	hash := "0x" + strings.Repeat("ab", 32)
	old := bought(calm()).Edit(func(s *sdk.Snapshot) {
		s.Book.Trades = append(s.Book.Trades, sdk.Trade{Time: now.Add(-3 * time.Hour), Side: sdk.ActionSell, Asset: sdktest.AssetSymbol,
			Amount: big.NewInt(22500), Pending: true, TxHash: hash})
	})
	o := eval(t, settingsV2(takeProfit(10, 50, AfterStop)), old)
	wantHold(t, o, CodeSalePendingUnknown,
		"Held. A sale of tWBTC sent 3 hours ago is waiting to confirm, so no other sale is made until it does.")
	if tx, _ := o.Hold.Field("tx"); "0x"+tx.Text != hash {
		t.Fatalf("tx = %q", tx.Text)
	}
}

// A take-profit tick below the line waits, with the numbers of costbasis.Evaluate, and watches the position value at
// which the sale is due, basis x (100 + upPct) / 100, and the closest dip trigger's buy line.
func TestTakeProfitWaitingWatches(t *testing.T) {
	snap := bought(calm())
	o := eval(t, settingsV2(takeProfit(15, 50, AfterStop)), snap)
	wantHold(t, o, CodeTPWaiting, "")
	if o.State != sdk.StateWaiting {
		t.Fatalf("state = %q", o.State)
	}
	s := snap.Build()
	fills := costbasis.BookFills(s.Book.Trades, s.Asset.Token.Symbol)
	pos, err := costbasis.Compute(fills)
	if err != nil {
		t.Fatal(err)
	}
	round, _ := sdk.FreshSignal[sdk.Round](s, sdk.SignalKey(sdk.RoleChainlinkRound, s.Asset.Market))
	prog, err := costbasis.Evaluate(pos, costbasis.Prices{AssetE8: round.Value.AnswerE8, StableE8: s.Stable.Oracle.PriceE8,
		AssetDecimals: s.Asset.Token.Decimals, StableDecimals: s.Stable.Decimals}, 15)
	if err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]int64{"upNowPct": prog.UpBps, "targetPct": prog.TargetBps, "basis": prog.BasisE8,
		"value": prog.ValueE8, "avgCost": prog.AvgCostE8} {
		if f, _ := o.Reasons[0].Field(key); f.Int != want {
			t.Errorf("%s = %d, want %d from costbasis.Evaluate", key, f.Int, want)
		}
	}
	if len(o.Watch) < 2 || o.Watch[0].Code != sdk.CodeWatchDip || o.Watch[1].Code != sdk.CodeWatchTakeProfit {
		t.Fatalf("watch = %+v", o.Watch)
	}
	if v, _ := o.Watch[1].Field("value"); v.Int != prog.BasisE8*115/100 || v.Int != 23_00000000 {
		t.Fatalf("take-profit line = %d, want %d", v.Int, prog.BasisE8*115/100)
	}
	dip := o.Watch[0]
	trig, _ := dip.Field("trigger")
	amount, _ := dip.Field("amount")
	if nd := o.Reasons[1]; nd.Code != CodeNoDip {
		t.Fatalf("reasons = %+v", o.Reasons)
	} else if f, _ := nd.Field("trigger"); f.Text != trig.Text {
		t.Fatalf("watch-dip trigger %q, the closest trigger is %q", trig.Text, f.Text)
	}
	if amount.Raw == nil || amount.Raw.Cmp(big.NewInt(10_000000)) != 0 || amount.Text != s.Stable.Symbol {
		t.Fatalf("watch-dip amount = %+v", amount)
	}

	// Reached, sold, or finished: no take-profit line.
	o = eval(t, settingsV2(takeProfit(10, 50, AfterStop)), bought(calm()))
	for _, w := range o.Watch {
		if w.Code == sdk.CodeWatchTakeProfit {
			t.Fatalf("a due sale still watches the line: %+v", o.Watch)
		}
	}
	// Spec states.
	spec := Spec()
	for code, want := range map[sdk.Code]sdk.State{CodeFinished: sdk.StateFinished, CodeCooldown: sdk.StatePaused,
		CodeMaxBuys: sdk.StatePaused, CodeTPWaiting: sdk.StateWaiting, "news-fomc": sdk.StatePaused} {
		if got := spec.StateOf(code); got != want {
			t.Errorf("%s: %q, want %q", code, got, want)
		}
	}
}

// The dip line is the highest price at which a trigger fires, exactly.
func TestDipLineIsTheFiringBoundary(t *testing.T) {
	for _, ref := range []int64{50_000_00000000, 53_191_48936170, 1, 99_999, 7_777_777_777} {
		for _, need := range []int64{1, 300, 500, 1234, 9999} {
			e := Eval{Trigger: Trigger{Bps: need}, RefE8: ref}
			line := e.LineE8()
			if sdk.DropBps(line, ref) < need || sdk.DropBps(line+1, ref) >= need {
				t.Fatalf("ref %d need %d: line %d is not the boundary", ref, need, line)
			}
		}
	}
}

// The take-profit exit works with the price check off: with feeds it values the position as before and sells; with
// no stable feed the position is not priced, so no sale is judged, but the tick does not hold on it and dip buys go on.
func TestTakeProfitWithPriceCheckOff(t *testing.T) {
	set := settingsV2(takeProfit(10, 50, AfterStop))
	off := bought(calm()).Edit(func(s *sdk.Snapshot) { s.Stable.OracleCheckDisabled, s.Asset.Token.OracleCheckDisabled = true, true })
	if o := eval(t, set, off); o.Action != sdk.ActionSell || o.Reasons[0].Code != CodeTPSold {
		t.Fatalf("check off with feeds: %s %+v", o.Action, o.Hold)
	}
	// Builders change in place, so each case builds its own.
	noStableFeed := func() *sdktest.Builder {
		return bought(calm()).Edit(func(s *sdk.Snapshot) { s.Stable.OracleCheckDisabled, s.Stable.Oracle = true, nil })
	}
	o := eval(t, set, noStableFeed())
	wantHold(t, o, sdk.CodeNotPriced, "tUSDC has no price feed, so its value is not priced.")
	if len(o.Reasons) != 2 || o.Reasons[1].Code != CodeNoDip {
		t.Fatalf("the dip decision should follow: %+v", o.Reasons)
	}
	wantBuy(t, eval(t, set, dropped24h(noStableFeed(), 53_000_00000000)), 10, CodeDip24h, "")
	// No asset feed either: the asset is not priced, and the cross-check is skipped.
	noFeeds := noStableFeed().Edit(func(s *sdk.Snapshot) {
		s.Asset.Token.OracleCheckDisabled, s.Asset.Token.Oracle = true, nil
		delete(s.Signals, sdk.SignalKey(sdk.RoleChainlinkRound, s.Asset.Market))
	})
	o = eval(t, set, noFeeds)
	if o.Hold == nil || o.Hold.Code != sdk.CodeNotPriced || o.Reasons[len(o.Reasons)-1].Code != sdk.CodeCrossCheckSkipped {
		t.Fatalf("no feeds: %+v %+v", o.Hold, o.Reasons)
	}
	// Without a position there is nothing to value, so the plain dip hold leads.
	wantHold(t, eval(t, set, calm().Edit(func(s *sdk.Snapshot) { s.Stable.OracleCheckDisabled, s.Stable.Oracle = true, nil })), CodeNoDip, "")
}
