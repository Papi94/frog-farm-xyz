package money

import (
	"fmt"
	"math/big"
	"sort"

	"github.com/ethereum/go-ethereum/common"
)

// maxDecimals bounds token and feed decimals, as summary.v1 does.
const maxDecimals = 36

// Price is a token's price at a time.
type Price struct {
	Status string
	// E8, RoundID, and UpdatedAt are set unless Status is missing. A stale price keeps them for display.
	E8        *big.Int
	RoundID   string
	UpdatedAt uint64
}

// Fresh reports whether the price can value an amount.
func (p Price) Fresh() bool { return p.Status == StatusFresh }

type bookRound struct {
	id        *big.Int
	idText    string
	e8        *big.Int
	updatedAt uint64
}

// PriceBook answers price-at-time questions from cached rounds.
type PriceBook struct {
	feeds map[common.Address][]bookRound
}

// NewPriceBook indexes rounds by feed. Rounds with an answer ≤ 0 are kept out: they never price anything. The same
// round given twice must be identical.
func NewPriceBook(rounds []Round) (*PriceBook, error) {
	b := &PriceBook{feeds: map[common.Address][]bookRound{}}
	seen := map[common.Address]map[string]Round{}
	for _, r := range rounds {
		id, err := parseUint(r.RoundID, "roundId")
		if err != nil {
			return nil, err
		}
		ans, err := parseInt(r.Answer, "answer")
		if err != nil {
			return nil, err
		}
		if r.Decimals > maxDecimals {
			return nil, fmt.Errorf("money: feed %s has %d decimals", Hex(r.Feed), r.Decimals)
		}
		if seen[r.Feed] == nil {
			seen[r.Feed] = map[string]Round{}
		}
		key := id.String()
		if prev, ok := seen[r.Feed][key]; ok {
			if prev != r {
				return nil, fmt.Errorf("money: feed %s round %s given twice with different data", Hex(r.Feed), key)
			}
			continue
		}
		seen[r.Feed][key] = r
		if ans.Sign() <= 0 {
			continue
		}
		b.feeds[r.Feed] = append(b.feeds[r.Feed], bookRound{id: id, idText: key, e8: toE8(ans, r.Decimals),
			updatedAt: uint64(r.UpdatedAt)})
	}
	for _, rs := range b.feeds {
		sort.Slice(rs, func(i, j int) bool {
			if rs[i].updatedAt != rs[j].updatedAt {
				return rs[i].updatedAt < rs[j].updatedAt
			}
			return rs[i].id.Cmp(rs[j].id) < 0
		})
	}
	return b, nil
}

// At returns the token's price at time t: the newest usable round of its feed with updatedAt ≤ t, fresh when
// t − updatedAt ≤ MaxStaleness. Among rounds with the same updatedAt the highest round ID wins.
func (b *PriceBook) At(tok Token, t uint64) Price {
	if tok.Feed == nil {
		return Price{Status: StatusMissing}
	}
	rs := b.feeds[*tok.Feed]
	i := sort.Search(len(rs), func(i int) bool { return rs[i].updatedAt > t })
	if i == 0 {
		return Price{Status: StatusMissing}
	}
	r := rs[i-1]
	p := Price{Status: StatusFresh, E8: new(big.Int).Set(r.e8), RoundID: r.idText, UpdatedAt: r.updatedAt}
	if t-r.updatedAt > tok.MaxStaleness {
		p.Status = StatusStale
	}
	return p
}
