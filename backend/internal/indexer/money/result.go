package money

import (
	"fmt"
	"math/big"
)

// Fill is one Executed event of a plan's grants against its stable token: a buy pays Paid stable for Got asset, a
// sell pays Paid asset for Got stable.
type Fill struct {
	Side string `json:"side"`
	Paid string `json:"paid"`
	Got  string `json:"got"`
}

// ResultInput is a plan's fills, oldest first, and the asset and stable prices now.
type ResultInput struct {
	Fills          []Fill `json:"fills"`
	AssetDecimals  uint8  `json:"assetDecimals"`
	StableDecimals uint8  `json:"stableDecimals"`
	AssetE8        string `json:"assetE8"`
	StableE8       string `json:"stableE8"`
}

// Result is a plan's result since hire (DMS 8b).
type Result struct {
	Bought   string `json:"bought"`
	Sold     string `json:"sold"`
	Paid     string `json:"paid"`
	Received string `json:"received"`
	// Oversell is true when a sell took the plan's own position below zero: the plan sold tokens it did not buy.
	// costbasis.Compute rejects such a book, so the summary's avgCostE8 is null; this result stays defined.
	Oversell bool `json:"oversell"`
	// ResultSinceHireUsdE6 = USD(received − paid at stableE8) + USD((bought − sold) at assetE8), each rounded toward
	// zero.
	ResultSinceHireUsdE6 string `json:"resultSinceHireUsdE6"`
}

// PlanResult is the oversell-safe result since hire: stable received − stable paid + (asset bought − asset sold) ×
// price now. It does not need a cost basis, so it is defined for any fills.
func PlanResult(in ResultInput) (Result, error) {
	if in.AssetDecimals > maxDecimals || in.StableDecimals > maxDecimals {
		return Result{}, fmt.Errorf("money: decimals above %d", maxDecimals)
	}
	assetE8, err := parseUint(in.AssetE8, "assetE8")
	if err != nil {
		return Result{}, err
	}
	stableE8, err := parseUint(in.StableE8, "stableE8")
	if err != nil {
		return Result{}, err
	}
	bought, sold, paid, received := new(big.Int), new(big.Int), new(big.Int), new(big.Int)
	oversell := false
	for i, f := range in.Fills {
		a, err := parseUint(f.Paid, "paid")
		if err != nil {
			return Result{}, err
		}
		b, err := parseUint(f.Got, "got")
		if err != nil {
			return Result{}, err
		}
		switch f.Side {
		case "buy":
			paid.Add(paid, a)
			bought.Add(bought, b)
		case "sell":
			sold.Add(sold, a)
			received.Add(received, b)
			if sold.Cmp(bought) > 0 {
				oversell = true
			}
		default:
			return Result{}, fmt.Errorf("money: fill %d has side %q", i, f.Side)
		}
	}
	stable := USDE6(new(big.Int).Sub(received, paid), stableE8, in.StableDecimals)
	asset := USDE6(new(big.Int).Sub(bought, sold), assetE8, in.AssetDecimals)
	return Result{Bought: bought.String(), Sold: sold.String(), Paid: paid.String(), Received: received.String(),
		Oversell: oversell, ResultSinceHireUsdE6: stable.Add(stable, asset).String()}, nil
}
