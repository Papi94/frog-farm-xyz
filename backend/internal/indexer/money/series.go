package money

import (
	"errors"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
)

// Point is one history.v1 point.
type Point struct {
	T                 Unix     `json:"t"`
	VaultValueUsdE6   *string  `json:"vaultValueUsdE6"`
	NetDepositedUsdE6 string   `json:"netDepositedUsdE6"`
	HoldDepositsUsdE6 *string  `json:"holdDepositsUsdE6"`
	Partial           bool     `json:"partial"`
	StaleTokens       []string `json:"staleTokens"`
}

// MaxPoints is history.v1's cap on points.
const MaxPoints = 240

// Series values the vault at each time in times, which must be strictly increasing and at most MaxPoints long,
// and returns the partial reasons of all points, sorted. Only facts with a block time ≤ t count at t:
//
//   - the vault's balance of each token is replayed from its transfer logs (in − out);
//   - vaultValueUsdE6 is Σ balance × price at t, null when a held token has no fresh price at t, which is then
//     listed in staleTokens;
//   - netDepositedUsdE6 is the flow-time USD of deposits minus withdrawals so far, leaving unpriced flows out;
//   - holdDepositsUsdE6 is the shadow portfolio of Summarize valued at t, null when it cannot be priced or is
//     negative, or the point is partial;
//   - partial is true when a token is stale or missing at t (price-stale, price-missing), a flow so far was
//     unpriced (flow-unpriced), a replayed balance is negative (balance-replay-mismatch; the value is then null),
//     the shadow cannot be priced (hold-unpriced), or the input carries ExtraPartialReasons, such as
//     history-incomplete while transfers are still being backfilled, which mark every point.
func Series(in Input, times []uint64) ([]Point, []string, error) {
	if len(times) > MaxPoints {
		return nil, nil, errors.New("money: too many points")
	}
	for i := 1; i < len(times); i++ {
		if times[i] <= times[i-1] {
			return nil, nil, errors.New("money: times must be strictly increasing")
		}
	}
	p, err := parse(in)
	if err != nil {
		return nil, nil, err
	}
	why := reasons{}
	for _, r := range in.ExtraPartialReasons {
		if !codeRE.MatchString(r) {
			return nil, nil, fmt.Errorf("money: bad partial reason %q", r)
		}
		why[r] = true
	}
	extra := len(why) > 0
	out := make([]Point, 0, len(times))
	bal := map[common.Address]*big.Int{}
	ti, fi := 0, 0
	net := new(big.Int)
	unpriced := false
	for _, t := range times {
		for ; ti < len(p.trs) && uint64(p.trs[ti].l.Time) <= t; ti++ {
			tr := p.trs[ti].tr
			b := bal[tr.Token]
			if b == nil {
				b = new(big.Int)
				bal[tr.Token] = b
			}
			if tr.To == in.Vault {
				b.Add(b, p.trs[ti].amt)
			} else {
				b.Sub(b, p.trs[ti].amt)
			}
		}
		for ; fi < len(p.flows) && uint64(p.flows[fi].Time) <= t; fi++ {
			c := p.flows[fi]
			tok := p.tokens[c.token]
			pr := p.book.At(tok, uint64(c.Time))
			if !pr.Fresh() {
				unpriced = true
				why[ReasonFlowUnpriced] = true
				continue
			}
			usd := USDE6(c.amount, pr.E8, tok.Decimals)
			if c.Kind == KindDeposit {
				net.Add(net, usd)
			} else {
				net.Sub(net, usd)
			}
		}
		pt := Point{T: Unix(t), NetDepositedUsdE6: net.String(), StaleTokens: []string{}, Partial: unpriced || extra}
		value := new(big.Int)
		negative := false
		for _, a := range p.order {
			b := bal[a]
			if b == nil || b.Sign() == 0 {
				continue
			}
			if b.Sign() < 0 {
				negative = true
				why[ReasonBalanceMismatch] = true
				continue
			}
			pr := p.book.At(p.tokens[a], t)
			if !pr.Fresh() {
				pt.StaleTokens = append(pt.StaleTokens, Hex(a))
				if pr.Status == StatusStale {
					why[ReasonPriceStale] = true
				} else {
					why[ReasonPriceMissing] = true
				}
				continue
			}
			value.Add(value, USDE6(b, pr.E8, p.tokens[a].Decimals))
		}
		if len(pt.StaleTokens) > 0 || negative {
			pt.Partial = true
		} else {
			pt.VaultValueUsdE6 = strPtr(value)
		}
		if !pt.Partial {
			hold := p.hold(p.flows[:fi], t)
			switch {
			case hold == nil:
				pt.Partial = true
				why[ReasonHoldUnpriced] = true
			case hold.Sign() >= 0:
				pt.HoldDepositsUsdE6 = strPtr(hold)
			}
		}
		out = append(out, pt)
	}
	return out, why.list(), nil
}
