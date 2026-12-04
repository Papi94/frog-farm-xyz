package fleet

import (
	"context"
	"errors"
	"math/big"
	"path/filepath"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
)

// The vault's price check is the owner's option, and the fleet trades with it on or off. With the asset's check off,
// the hire verifies, the buy goes through the policy with its minimum set from the adapter's own quote less the 50 bps
// default slippage, and the journal notes the check is off. When the adapter cannot quote, the buy holds with
// quote-unavailable rather than trade with no bound.
func TestFleetTradesWithPriceCheckOff(t *testing.T) {
	w := newWorld(t)
	va, vb := vaultAddr(1), vaultAddr(2)
	w.hire(va, tdDoc(tWBTC, "10"), buyGrant(1, tWBTC))
	w.hire(vb, tdDoc(tWETH, "10"), buyGrant(1, tWETH))
	w.signals("BTC-USD", btcE8, 6)
	w.signals("ETH-USD", ethE8, 6)
	w.priceOff[tWBTC], w.priceOff[tWETH] = true, true
	// The OracleSwapAdapter quotes the oracle value less 0.3%, and cannot quote tWETH.
	w.c.Handle(adapter, minout.ABI, "quote", func(_ ethereum.CallMsg, args []any) ([]byte, error) {
		in, out, amt := args[0].(common.Address), args[1].(common.Address), args[2].(*big.Int)
		if out == tWETH {
			return nil, errors.New("execution reverted")
		}
		q := w.fairOut(in, out, amt)
		q.Mul(q, big.NewInt(9970)).Div(q, big.NewInt(10_000))
		return minout.ABI.Methods["quote"].Outputs.Pack(q)
	})

	f := w.fleet(w.fleetConfig())
	rep := f.Tick(context.Background())
	if rep.Err != nil {
		t.Fatal(rep.Err)
	}
	got := unitsByKey(rep)
	a := want(t, got, key(va, "trench-digger", tWBTC), StatusTraded, "")
	if len(a.Notes) != 1 || a.Notes[0].Code != sdk.CodePriceCheckOff {
		t.Fatalf("notes %+v", a.Notes)
	}
	want(t, got, key(vb, "trench-digger", tWETH), StatusHeld, minout.HoldQuoteUnavailable)
	if len(w.c.Sent) != 1 {
		t.Fatalf("sent %d transactions", len(w.c.Sent))
	}

	recs := auditRecords(t, filepath.Join(UnitDir(f.cfg.StateDir, 296, va, "trench-digger", tWBTC), "audit.jsonl"))
	r := recs[0]
	d, err := decision.Decode(r.Decision, now)
	if err != nil {
		t.Fatal(err)
	}
	q := w.fairOut(tUSDC, tWBTC, usdc(10))
	q.Mul(q, big.NewInt(9970)).Div(q, big.NewInt(10_000))
	if d.MinAmountOut.Cmp(minout.LessSlippage(q, 50)) != 0 || d.MinAmountOut.Sign() <= 0 || r.Policy.MinOut == nil ||
		r.Policy.MinOut.Basis != minout.BasisQuote || r.Policy.MinOut.OracleChecked {
		t.Fatalf("minimum %s, quote %s, minOut %+v", d.MinAmountOut, q, r.Policy.MinOut)
	}
}
