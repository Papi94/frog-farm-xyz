package book

import (
	"context"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/chainlink"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

var (
	hire   = time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	tokens = Tokens{QuoteDecimals: 6, BaseDecimals: 8}
)

const (
	p100k = int64(100_000_00000000)
	p110k = int64(110_000_00000000)
	p90k  = int64(90_000_00000000)
)

// buyAt is a buy of usd dollars at price (E8) through a 50 bps spread, like the Hedera demo adapter.
func buyAt(t time.Time, usd int64, priceE8 int64, block uint64) Fill {
	in := big.NewInt(usd * 1_000_000)
	// out = usd / price * 0.995, in sats.
	out := new(big.Int).Mul(big.NewInt(usd), big.NewInt(1e8*1e8))
	out.Quo(out, big.NewInt(priceE8))
	out.Mul(out, big.NewInt(9950)).Quo(out, big.NewInt(10000))
	return Fill{Block: block, Time: t, Side: SideBuy, AmountIn: in, AmountOut: out, PriceE8: priceE8, GrantID: big.NewInt(3)}
}

func sellAt(t time.Time, sats int64, priceE8 int64, block uint64) Fill {
	in := big.NewInt(sats)
	// out = sats * price / 1e8 / 1e8 dollars * 0.995, in micro-dollars.
	out := new(big.Int).Mul(big.NewInt(sats), big.NewInt(priceE8))
	out.Mul(out, big.NewInt(1_000_000)).Quo(out, big.NewInt(1e16))
	out.Mul(out, big.NewInt(9950)).Quo(out, big.NewInt(10000))
	return Fill{Block: block, Time: t, Side: SideSell, AmountIn: in, AmountOut: out, PriceE8: priceE8, GrantID: big.NewInt(2)}
}

func TestWindowResultBenchAndTiming(t *testing.T) {
	b := Book{Tokens: tokens, Hire: hire, HirePriceE8: p100k, Fills: []Fill{buyAt(hire, 10, p100k, 1)}}
	if err := b.Validate(); err != nil {
		t.Fatal(err)
	}
	now := hire.Add(48 * time.Hour)
	w := b.Window(hire, now, p100k, p110k)
	// 9950 sats; result = -10 + 9950e-8 * 110000 = 0.945; bench = 9950e-8 * 10000 = 0.995; timing = -0.05 (the fee).
	if w.ResultE6 != 945_000 || w.BenchE6 != 995_000 || w.TimingE6 != -50_000 || w.FeesE6 != 50_000 || w.Fills != 1 {
		t.Fatalf("window %+v", w)
	}
	// Buying halfway through a rise: the benchmark holds the average units (half), so timing shows the late entry.
	late := Book{Tokens: tokens, Hire: hire, HirePriceE8: p100k, Fills: []Fill{buyAt(hire.Add(24*time.Hour), 10, p110k, 1)}}
	w = late.Window(hire, now, p100k, p110k)
	// 9044 sats bought at 110k (integer rounding); result = -10 + 9044e-8*110000 = -0.0516; bench = 4522e-8 * 10000.
	if w.ResultE6 != -51_600 || w.BenchE6 != 452_200 || w.TimingE6 != -503_800 {
		t.Fatalf("late window %+v", w)
	}
	// A window that starts after the buy: the units held at the start are valued at the start price.
	w = b.Window(hire.Add(24*time.Hour), now, p110k, p90k)
	if w.ResultE6 != -1_990_000 || w.BenchE6 != -1_990_000 || w.TimingE6 != 0 || w.Fills != 0 {
		t.Fatalf("later window %+v", w)
	}
}

func TestRealizedAndStreak(t *testing.T) {
	b := Book{Tokens: tokens, Hire: hire, HirePriceE8: p100k, Fills: []Fill{
		buyAt(hire.Add(time.Hour), 20, p100k, 1),      // 19900 sats for $20
		sellAt(hire.Add(2*time.Hour), 9950, p110k, 2), // half at a gain
		sellAt(hire.Add(3*time.Hour), 4975, p90k, 3),  // a quarter at a loss
		sellAt(hire.Add(4*time.Hour), 4975, p90k, 4),  // the rest at a loss
		sellAt(hire.Add(5*time.Hour), 1000, p100k, 5), // inventory found at hire, basis at the hire price: loses the spread
		buyAt(hire.Add(6*time.Hour), 10, p100k, 6),
	}}
	if err := b.Validate(); err != nil {
		t.Fatal(err)
	}
	r := b.Realized(hire.Add(7 * time.Hour))
	if len(r) != 4 || r[0].RealizedE6 <= 0 || r[1].RealizedE6 >= 0 || r[2].RealizedE6 >= 0 || r[3].RealizedE6 != -5_000 {
		t.Fatalf("realized %+v", r)
	}
	if n, last := b.LosingSellStreak(hire.Add(7 * time.Hour)); n != 3 || !last.Equal(hire.Add(5*time.Hour)) {
		t.Fatalf("streak %d at %v", n, last)
	}
	if n, _ := b.LosingSellStreak(hire.Add(150 * time.Minute)); n != 0 {
		t.Fatalf("streak before the losses: %d", n)
	}
	if n, last := b.DirectionChanges(hire.Add(7*time.Hour), 7*24*time.Hour); n != 2 || !last.Equal(hire.Add(6*time.Hour)) {
		t.Fatalf("direction changes %d at %v", n, last)
	}
	if got := b.LastFill(SideSell, hire.Add(7*time.Hour)); got == nil || !got.Equal(hire.Add(5*time.Hour)) {
		t.Fatalf("last sell %v", got)
	}
	gaps := b.RecentFeeGapsBps(hire.Add(7*time.Hour), 5)
	if len(gaps) != 5 {
		t.Fatalf("gaps %v", gaps)
	}
	for _, g := range gaps {
		if g < 49 || g > 51 {
			t.Errorf("fee gap %d bps, want the 50 bps spread", g)
		}
	}
}

func TestValidateRejectsBadBooks(t *testing.T) {
	good := buyAt(hire.Add(time.Hour), 10, p100k, 5)
	cases := map[string]Book{
		"no hire price": {Tokens: tokens, Hire: hire},
		"before hire":   {Tokens: tokens, Hire: hire, HirePriceE8: p100k, Fills: []Fill{buyAt(hire.Add(-time.Hour), 10, p100k, 1)}},
		"out of order":  {Tokens: tokens, Hire: hire, HirePriceE8: p100k, Fills: []Fill{good, buyAt(hire.Add(2*time.Hour), 10, p100k, 4)}},
		"bad side":      {Tokens: tokens, Hire: hire, HirePriceE8: p100k, Fills: []Fill{func() Fill { f := good; f.Side = "x"; return f }()}},
		"zero amount":   {Tokens: tokens, Hire: hire, HirePriceE8: p100k, Fills: []Fill{func() Fill { f := good; f.AmountOut = big.NewInt(0); return f }()}},
	}
	for name, b := range cases {
		if b.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestToE6Rounds(t *testing.T) {
	cases := map[[2]int64]int64{{1, 2_000_000}: 1, {-1, 2_000_000}: -1, {1, 3_000_000}: 0, {5, 10}: 500_000}
	for in, want := range cases {
		if got := ToE6(big.NewRat(in[0], in[1])); got != want {
			t.Errorf("ToE6(%d/%d) = %d, want %d", in[0], in[1], got, want)
		}
	}
}

// fakeSource is a chain with fixed executions and a price per hour.
type fakeSource struct {
	head    uint64
	execs   []Execution
	failAt  time.Time
	failAll bool
}

func (f *fakeSource) Head(context.Context) (uint64, time.Time, error) {
	if f.failAll {
		return 0, time.Time{}, errors.New("rpc down")
	}
	return f.head, hire.Add(48 * time.Hour), nil
}

func (f *fakeSource) Executions(context.Context, common.Address, []*big.Int, uint64, uint64) ([]Execution, error) {
	return f.execs, nil
}

func (f *fakeSource) RoundAt(_ context.Context, feedAddr common.Address, at time.Time) (chainlink.Round, error) {
	if !f.failAt.IsZero() && at.Equal(f.failAt) {
		return chainlink.Round{}, chainlink.ErrNoRound
	}
	return chainlink.Round{Feed: feedAddr, ID: big.NewInt(at.Unix()), Answer: big.NewInt(p100k), Decimals: 8, UpdatedAt: at}, nil
}

var (
	tUSDC = common.HexToAddress("0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb")
	tWBTC = common.HexToAddress("0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1")
	cfg   = Config{Vault: common.HexToAddress("0xc9Ba16C1BE988E2D541948dcc09f68B096872E25"), Grants: []*big.Int{big.NewInt(3), big.NewInt(2)},
		Quote: tUSDC, Base: tWBTC, Tokens: tokens, HireBlock: 10, Hire: hire}
)

func exec(block uint64, at time.Time, in, out common.Address, amtIn, amtOut int64) Execution {
	return Execution{Block: block, Time: at, Executed: vault.Executed{GrantID: big.NewInt(3), TokenIn: in, TokenOut: out,
		AmountIn: big.NewInt(amtIn), AmountOut: big.NewInt(amtOut)}}
}

func TestLoadFromChain(t *testing.T) {
	src := &fakeSource{head: 100, execs: []Execution{
		exec(12, hire.Add(time.Hour), tUSDC, tWBTC, 10_000_000, 9950),
		exec(13, hire.Add(2*time.Hour), tWBTC, tUSDC, 9950, 9_900_250),
	}}
	b, head, err := Load(context.Background(), src, cfg)
	if err != nil || head != 100 || len(b.Fills) != 2 || b.Fills[0].Side != SideBuy || b.Fills[1].Side != SideSell || b.HirePriceE8 != p100k {
		t.Fatalf("book %+v head %d err %v", b, head, err)
	}
	// Fail closed: an event off the pair, a missing price, or an RPC failure leaves the book unreadable.
	bad := []*fakeSource{
		{head: 100, execs: []Execution{exec(12, hire.Add(time.Hour), tUSDC, common.HexToAddress("0x01"), 1, 1)}},
		{head: 100, execs: src.execs, failAt: hire.Add(2 * time.Hour)},
		{head: 100, failAt: hire},
		{failAll: true},
		{head: 5},
	}
	for i, s := range bad {
		if _, _, err := Load(context.Background(), s, cfg); !errors.Is(err, ErrUnreadable) {
			t.Errorf("case %d: err = %v", i, err)
		}
	}
}
