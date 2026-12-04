package costbasis

import (
	"bytes"
	"encoding/json"
	"errors"
	"math/big"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

const vectorsPath = "../../../schemas/farmhands/costbasis-vectors.json"

type vecPrices struct {
	AssetE8        string `json:"assetE8"`
	StableE8       string `json:"stableE8"`
	AssetDecimals  uint8  `json:"assetDecimals"`
	StableDecimals uint8  `json:"stableDecimals"`
}

func (p vecPrices) prices(t *testing.T) Prices {
	t.Helper()
	a, err1 := strconv.ParseInt(p.AssetE8, 10, 64)
	s, err2 := strconv.ParseInt(p.StableE8, 10, 64)
	if err1 != nil || err2 != nil {
		t.Fatalf("bad prices %+v", p)
	}
	return Prices{AssetE8: a, StableE8: s, AssetDecimals: p.AssetDecimals, StableDecimals: p.StableDecimals}
}

type vecFile struct {
	Description string   `json:"description"`
	Rule        []string `json:"rule"`
	Cases       []struct {
		Name  string `json:"name"`
		Fills []struct {
			Side string `json:"side"`
			Paid string `json:"paid"`
			Got  string `json:"got"`
		} `json:"fills"`
		Prices       vecPrices `json:"prices"`
		UpPct        int64     `json:"upPct"`
		SellSharePct int64     `json:"sellSharePct"`
		Error        string    `json:"error"`
		Expect       *struct {
			Units, Cost, Bought, Sold, Paid, Proceeds, Realized string
			Buys, Sells, BuysSinceSell                          int
			BasisE8, ValueE8, AvgCostE8, UpBps, TargetBps       string
			HasPosition, Reached                                bool
			SellAmount                                          string
		} `json:"expect"`
	} `json:"cases"`
	SellGrantRule string `json:"sellGrantRule"`
	SellGrant     []struct {
		Name      string    `json:"name"`
		BuyBudget string    `json:"buyBudget"`
		Prices    vecPrices `json:"prices"`
		Expect    struct {
			MaxAmountPerTrade string `json:"maxAmountPerTrade"`
			TotalBudget       string `json:"totalBudget"`
		} `json:"expect"`
	} `json:"sellGrant"`
	ExitRule string `json:"exitRule"`
	Exit     []struct {
		Name         string `json:"name"`
		SellSharePct int64  `json:"sellSharePct"`
		ResetAt      int64  `json:"resetAt"`
		Fills        []struct {
			Side string `json:"side"`
			Paid string `json:"paid"`
			Got  string `json:"got"`
			At   int64  `json:"at"`
		} `json:"fills"`
		Expect struct {
			Open                    bool
			Target, Sold, Remaining string
		} `json:"expect"`
	} `json:"exit"`
	Fingerprint []struct {
		Name     string        `json:"name"`
		TxHashes []common.Hash `json:"txHashes"`
		Expect   common.Hash   `json:"expect"`
	} `json:"fingerprint"`
}

func bigOf(t *testing.T, s string) *big.Int {
	t.Helper()
	v, ok := new(big.Int).SetString(s, 10)
	if !ok {
		t.Fatalf("bad integer %q", s)
	}
	return v
}

// TestGoldenVectors runs every case in schemas/farmhands/costbasis-vectors.json, the file the TypeScript port reads.
func TestGoldenVectors(t *testing.T) {
	b, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatal(err)
	}
	var f vecFile
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) < 10 || len(f.SellGrant) == 0 || len(f.Fingerprint) == 0 {
		t.Fatal("vector file is missing cases")
	}
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			var fills []Fill
			for _, x := range c.Fills {
				fills = append(fills, Fill{Side: Side(x.Side), Paid: bigOf(t, x.Paid), Got: bigOf(t, x.Got)})
			}
			pos, err := Compute(fills)
			var prog Progress
			if err == nil {
				prog, err = Evaluate(pos, c.Prices.prices(t), c.UpPct)
			}
			switch c.Error {
			case "oversell":
				if !errors.Is(err, ErrOversell) {
					t.Fatalf("err = %v, want oversell", err)
				}
				return
			case "price":
				if !errors.Is(err, ErrPrice) {
					t.Fatalf("err = %v, want price", err)
				}
				return
			case "":
			default:
				t.Fatalf("unknown expected error %q", c.Error)
			}
			if err != nil {
				t.Fatal(err)
			}
			e := c.Expect
			for _, cmp := range []struct {
				name string
				got  *big.Int
				want string
			}{{"units", pos.Units, e.Units}, {"cost", pos.Cost, e.Cost}, {"bought", pos.Bought, e.Bought}, {"sold", pos.Sold, e.Sold},
				{"paid", pos.Paid, e.Paid}, {"proceeds", pos.Proceeds, e.Proceeds}, {"realized", pos.Realized, e.Realized},
				{"basisE8", big.NewInt(prog.BasisE8), e.BasisE8}, {"valueE8", big.NewInt(prog.ValueE8), e.ValueE8},
				{"avgCostE8", big.NewInt(prog.AvgCostE8), e.AvgCostE8}, {"upBps", big.NewInt(prog.UpBps), e.UpBps},
				{"targetBps", big.NewInt(prog.TargetBps), e.TargetBps}, {"sellAmount", SellAmount(pos.Units, c.SellSharePct), e.SellAmount},
			} {
				if cmp.got.String() != cmp.want {
					t.Errorf("%s = %s, want %s", cmp.name, cmp.got, cmp.want)
				}
			}
			if pos.Buys != e.Buys || pos.Sells != e.Sells || pos.BuysSinceSell != e.BuysSinceSell {
				t.Errorf("counts = %d %d %d, want %d %d %d", pos.Buys, pos.Sells, pos.BuysSinceSell, e.Buys, e.Sells, e.BuysSinceSell)
			}
			if prog.HasPosition != e.HasPosition || prog.Reached != e.Reached {
				t.Errorf("hasPosition, reached = %v %v, want %v %v", prog.HasPosition, prog.Reached, e.HasPosition, e.Reached)
			}
			if prog.HasPosition && prog.Reached != (prog.UpBps >= prog.TargetBps) {
				t.Errorf("reached %v disagrees with upBps %d >= targetBps %d", prog.Reached, prog.UpBps, prog.TargetBps)
			}
		})
	}
	for _, c := range f.SellGrant {
		t.Run("sell-grant/"+c.Name, func(t *testing.T) {
			per, total, err := SellGrantLimits(bigOf(t, c.BuyBudget), c.Prices.prices(t))
			if err != nil || per.String() != c.Expect.MaxAmountPerTrade || total.String() != c.Expect.TotalBudget {
				t.Fatalf("SellGrantLimits = %v %v %v; want %+v", per, total, err, c.Expect)
			}
		})
	}
	if len(f.Exit) < 5 {
		t.Fatal("exit vectors missing")
	}
	for _, c := range f.Exit {
		t.Run("exit/"+c.Name, func(t *testing.T) {
			var fills []Fill
			for _, x := range c.Fills {
				f := Fill{Side: Side(x.Side), Paid: bigOf(t, x.Paid), Got: bigOf(t, x.Got)}
				if x.At > 0 {
					f.At = time.Unix(x.At, 0)
				}
				fills = append(fills, f)
			}
			var since time.Time
			if c.ResetAt > 0 {
				since = time.Unix(c.ResetAt, 0)
			}
			e, err := ExitOf(fills, c.SellSharePct, since)
			if err != nil {
				t.Fatal(err)
			}
			if e.Open != c.Expect.Open || e.Target.String() != c.Expect.Target || e.Sold.String() != c.Expect.Sold ||
				e.Remaining.String() != c.Expect.Remaining {
				t.Fatalf("ExitOf = %v %v %v %v, want %+v", e.Open, e.Target, e.Sold, e.Remaining, c.Expect)
			}
		})
	}
	for _, c := range f.Fingerprint {
		t.Run("fingerprint/"+c.Name, func(t *testing.T) {
			if got := Fingerprint(c.TxHashes); got != c.Expect {
				t.Fatalf("Fingerprint = %s, want %s", got.Hex(), c.Expect.Hex())
			}
		})
	}
}
