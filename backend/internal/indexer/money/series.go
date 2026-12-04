package money

import (
	"errors"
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

// Series values the vault at each time in times, which must be strictly increasing and at most MaxPoints long.
// Only facts with a block time ≤ t count at t:
//
//   - the vault's balance of each token is replayed from its transfer logs (in − out);
//   - vaultValueUsdE6 is Σ balance × price at t, null when a held token has no fresh price at t, which is then
//     listed in staleTokens;
//   - netDepositedUsdE6 is the flow-time USD of deposits minus withdrawals so far, leaving unpriced flows out;
//   - holdDepositsUsdE6 is the shadow portfolio of Summarize valued at t, null when it cannot be priced or is
//     negative, or the point is partial;
//   - partial is true when a token is stale or missing at t or a flow so far was unpriced.
func Series(in Input, times []uint64) ([]Point, error) {
	if len(times) > MaxPoints {
		return nil, errors.New("money: too many points")
	}
	for i := 1; i < len(times); i++ {
		if times[i] <= times[i-1] {
			return nil, errors.New("money: times must be strictly increasing")
		}
	}
	p, err := parse(in)
	if err != nil {
		return nil, err
	}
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
				continue
			}
			usd := USDE6(c.amount, pr.E8, tok.Decimals)
			if c.Kind == KindDeposit {
				net.Add(net, usd)
			} else {
				net.Sub(net, usd)
			}
		}
		pt := Point{T: Unix(t), NetDepositedUsdE6: net.String(), StaleTokens: []string{}, Partial: unpriced}
		value := new(big.Int)
		for _, a := range p.order {
			b := bal[a]
			if b == nil || b.Sign() <= 0 {
				continue
			}
			pr := p.book.At(p.tokens[a], t)
			if !pr.Fresh() {
				pt.StaleTokens = append(pt.StaleTokens, Hex(a))
				continue
			}
			value.Add(value, USDE6(b, pr.E8, p.tokens[a].Decimals))
		}
		if len(pt.StaleTokens) > 0 {
			pt.Partial = true
		} else {
			pt.VaultValueUsdE6 = strPtr(value)
		}
		if !pt.Partial {
			if hold := p.hold(p.flows[:fi], t); hold != nil && hold.Sign() >= 0 {
				pt.HoldDepositsUsdE6 = strPtr(hold)
			}
		}
		out = append(out, pt)
	}
	return out, nil
}
