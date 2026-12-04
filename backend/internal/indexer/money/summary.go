package money

import (
	"fmt"
	"math/big"
	"sort"

	"github.com/ethereum/go-ethereum/common"
)

// Input is everything the money summary of one vault reads: chain facts, token metadata, cached rounds, balanceOf
// at the indexed head, and the head's block time.
type Input struct {
	Vault     common.Address `json:"vault"`
	Tokens    []Token        `json:"tokens"`
	Rounds    []Round        `json:"rounds"`
	Transfers []Transfer     `json:"transfers"`
	Events    []Event        `json:"events"`
	// Balances is balanceOf(vault) per token at Now. A token without an entry uses its replayed balance and adds
	// balance-unread.
	Balances map[common.Address]string `json:"balances"`
	Native   Native                    `json:"native"`
	Now      Unix                      `json:"now"`
	// ExtraPartialReasons are the caller's own codes, such as a token whose history is still being indexed.
	ExtraPartialReasons []string `json:"extraPartialReasons,omitempty"`
}

// Money is summary.v1 money.
type Money struct {
	WorthTodayUsdE6       string    `json:"worthTodayUsdE6"`
	TotalDepositedUsdE6   string    `json:"totalDepositedUsdE6"`
	TotalWithdrawnUsdE6   string    `json:"totalWithdrawnUsdE6"`
	NetDepositedUsdE6     string    `json:"netDepositedUsdE6"`
	GainLossUsdE6         string    `json:"gainLossUsdE6"`
	GainLossBps           *string   `json:"gainLossBps"`
	HoldDepositsNowUsdE6  *string   `json:"holdDepositsNowUsdE6"`
	MarketMoveUsdE6       *string   `json:"marketMoveUsdE6"`
	PlanTradesEffectUsdE6 *string   `json:"planTradesEffectUsdE6"`
	ByToken               []ByToken `json:"byToken"`
	Pricing               Pricing   `json:"pricing"`
	NativeExcluded        Native    `json:"nativeExcluded"`
}

// ByToken is summary.v1 money.byToken[].
type ByToken struct {
	Token           string  `json:"token"`
	Symbol          string  `json:"symbol"`
	Decimals        uint8   `json:"decimals"`
	DepositedRaw    string  `json:"depositedRaw"`
	WithdrawnRaw    string  `json:"withdrawnRaw"`
	BalanceNowRaw   string  `json:"balanceNowRaw"`
	PriceE8         *string `json:"priceE8"`
	PriceRoundID    *string `json:"priceRoundId"`
	PriceUpdatedAt  *Unix   `json:"priceUpdatedAt"`
	PriceStatus     string  `json:"priceStatus"`
	WorthTodayUsdE6 *string `json:"worthTodayUsdE6"`
}

// Pricing is summary.v1 money.pricing.
type Pricing struct {
	Partial        bool     `json:"partial"`
	PartialReasons []string `json:"partialReasons"`
	OldestPriceAt  *Unix    `json:"oldestPriceAt"`
}

// facts is an Input parsed once: tokens by address, cashflows, swaps, and the price book.
type parsed struct {
	in     Input
	tokens map[common.Address]Token
	order  []common.Address
	flows  []Cashflow
	swaps  []fact // Executed events
	trs    []fact // transfers
	book   *PriceBook
}

func parse(in Input) (*parsed, error) {
	p := &parsed{in: in, tokens: map[common.Address]Token{}}
	for _, t := range in.Tokens {
		if _, dup := p.tokens[t.Address]; dup {
			return nil, fmt.Errorf("money: token %s listed twice", Hex(t.Address))
		}
		if t.Decimals > maxDecimals || !symbolRE.MatchString(t.Symbol) {
			return nil, fmt.Errorf("money: token %s has bad decimals or symbol", Hex(t.Address))
		}
		p.tokens[t.Address] = t
		p.order = append(p.order, t.Address)
	}
	facts, err := sortFacts(in.Transfers, in.Events)
	if err != nil {
		return nil, err
	}
	need := func(a common.Address) error {
		if _, ok := p.tokens[a]; !ok {
			return fmt.Errorf("%w: %s", errNoToken, Hex(a))
		}
		return nil
	}
	for _, f := range facts {
		switch {
		case f.tr != nil:
			if f.tr.From == in.Vault && f.tr.To == in.Vault {
				continue
			}
			if f.tr.From != in.Vault && f.tr.To != in.Vault {
				return nil, fmt.Errorf("money: transfer at %d:%d does not involve the vault", f.l.Block, f.l.LogIndex)
			}
			if err := need(f.tr.Token); err != nil {
				return nil, err
			}
			p.trs = append(p.trs, f)
		case f.ev.Kind == EventExecuted:
			if err := need(*f.ev.TokenIn); err != nil {
				return nil, err
			}
			if err := need(*f.ev.TokenOut); err != nil {
				return nil, err
			}
			p.swaps = append(p.swaps, f)
		case f.ev.Kind == EventWithdrawn:
			if err := need(*f.ev.Token); err != nil {
				return nil, err
			}
		}
	}
	if p.flows, err = Cashflows(in.Vault, in.Transfers, in.Events); err != nil {
		return nil, err
	}
	if p.book, err = NewPriceBook(in.Rounds); err != nil {
		return nil, err
	}
	return p, nil
}

type reasons map[string]bool

func (r reasons) list() []string {
	out := make([]string, 0, len(r))
	for k := range r {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// Summarize computes summary.v1 money:
//
//   - worthTodayUsdE6 is Σ balanceOf × the fresh price now over the tokens that have one;
//   - totalDeposited and totalWithdrawn price each cashflow at its own block time; a flow without a fresh price
//     there is left out and adds flow-unpriced;
//   - netDeposited = totalDeposited − totalWithdrawn, gainLoss = worthToday − netDeposited, and gainLossBps =
//     gainLoss × 10000 / netDeposited rounded toward zero, null unless netDeposited > 0;
//   - holdDepositsNow is the pro-rata shadow portfolio (Hold); marketMove = holdDepositsNow − netDeposited and
//     planTradesEffect = worthToday − holdDepositsNow. All three are null when pricing is partial; when the shadow
//     needs a price that is not fresh, which adds hold-unpriced; and when it is negative (the owner took out more
//     than the held deposits were worth), the one case where they are null with pricing not partial.
//
// A held token (balance > 0) without a fresh price adds price-missing or price-stale and has a null worth. A token
// whose replayed balance (deposits − withdrawals + swap outputs − swap inputs) differs from balanceOf adds
// balance-replay-mismatch. byToken lists, in Input.Tokens order, every token with a fact or a balance.
func Summarize(in Input) (Money, error) {
	p, err := parse(in)
	if err != nil {
		return Money{}, err
	}
	now := uint64(in.Now)
	why := reasons{}
	for _, r := range in.ExtraPartialReasons {
		if !codeRE.MatchString(r) {
			return Money{}, fmt.Errorf("money: bad partial reason %q", r)
		}
		why[r] = true
	}
	type acc struct{ dep, wd, swapIn, swapOut *big.Int }
	per := map[common.Address]*acc{}
	get := func(a common.Address) *acc {
		x := per[a]
		if x == nil {
			x = &acc{new(big.Int), new(big.Int), new(big.Int), new(big.Int)}
			per[a] = x
		}
		return x
	}
	totalIn, totalOut := new(big.Int), new(big.Int)
	for _, c := range p.flows {
		x := get(c.token)
		if c.Kind == KindDeposit {
			x.dep.Add(x.dep, c.amount)
		} else {
			x.wd.Add(x.wd, c.amount)
		}
		tok := p.tokens[c.token]
		pr := p.book.At(tok, uint64(c.Time))
		if !pr.Fresh() {
			why[ReasonFlowUnpriced] = true
			continue
		}
		usd := USDE6(c.amount, pr.E8, tok.Decimals)
		if c.Kind == KindDeposit {
			totalIn.Add(totalIn, usd)
		} else {
			totalOut.Add(totalOut, usd)
		}
	}
	for _, f := range p.swaps {
		x := get(*f.ev.TokenIn)
		x.swapIn.Add(x.swapIn, f.amt)
		x = get(*f.ev.TokenOut)
		x.swapOut.Add(x.swapOut, f.amt2)
	}
	for _, f := range p.trs {
		get(f.tr.Token)
	}
	m := Money{ByToken: []ByToken{}, NativeExcluded: in.Native}
	if m.NativeExcluded.BalanceRaw == "" {
		m.NativeExcluded.BalanceRaw = "0"
	}
	if _, err := parseUint(m.NativeExcluded.BalanceRaw, "native balanceRaw"); err != nil {
		return Money{}, err
	}
	worth := new(big.Int)
	var oldest *Unix
	for _, a := range p.order {
		tok := p.tokens[a]
		x := per[a]
		balText, read := in.Balances[a]
		if x == nil && (!read || balText == "0") {
			continue
		}
		if x == nil {
			x = get(a)
		}
		replay := new(big.Int).Sub(x.dep, x.wd)
		replay.Add(replay, x.swapOut).Sub(replay, x.swapIn)
		bal := replay
		if read {
			if bal, err = parseUint(balText, "balance"); err != nil {
				return Money{}, err
			}
			if bal.Cmp(replay) != 0 {
				why[ReasonBalanceMismatch] = true
			}
		} else {
			why[ReasonBalanceUnread] = true
			if bal.Sign() < 0 {
				bal = new(big.Int)
			}
		}
		pr := p.book.At(tok, now)
		row := ByToken{Token: Hex(a), Symbol: tok.Symbol, Decimals: tok.Decimals, DepositedRaw: x.dep.String(),
			WithdrawnRaw: x.wd.String(), BalanceNowRaw: bal.String(), PriceStatus: pr.Status}
		if pr.Status != StatusMissing {
			u := Unix(pr.UpdatedAt)
			id := pr.RoundID
			row.PriceE8, row.PriceRoundID, row.PriceUpdatedAt = strPtr(pr.E8), &id, &u
		}
		switch {
		case bal.Sign() == 0:
			row.WorthTodayUsdE6 = strPtr(new(big.Int))
		case pr.Fresh():
			w := USDE6(bal, pr.E8, tok.Decimals)
			row.WorthTodayUsdE6 = strPtr(w)
			worth.Add(worth, w)
			if u := Unix(pr.UpdatedAt); oldest == nil || u < *oldest {
				oldest = &u
			}
		case pr.Status == StatusStale:
			why[ReasonPriceStale] = true
		default:
			why[ReasonPriceMissing] = true
		}
		m.ByToken = append(m.ByToken, row)
	}
	net := new(big.Int).Sub(totalIn, totalOut)
	gain := new(big.Int).Sub(worth, net)
	m.WorthTodayUsdE6, m.TotalDepositedUsdE6, m.TotalWithdrawnUsdE6 = worth.String(), totalIn.String(), totalOut.String()
	m.NetDepositedUsdE6, m.GainLossUsdE6 = net.String(), gain.String()
	if net.Sign() > 0 {
		bps := new(big.Int).Mul(gain, big.NewInt(10000))
		m.GainLossBps = strPtr(bps.Quo(bps, net))
	}
	if len(why) == 0 {
		hold := p.hold(p.flows, now)
		switch {
		case hold == nil:
			why[ReasonHoldUnpriced] = true
		case hold.Sign() >= 0:
			m.HoldDepositsNowUsdE6 = strPtr(hold)
			m.MarketMoveUsdE6 = strPtr(new(big.Int).Sub(hold, net))
			m.PlanTradesEffectUsdE6 = strPtr(new(big.Int).Sub(worth, hold))
		}
	}
	m.Pricing = Pricing{Partial: len(why) > 0, PartialReasons: why.list(), OldestPriceAt: oldest}
	return m, nil
}

// hold replays the pro-rata shadow portfolio over flows (in chain order) and values it at time t. It returns nil
// when a price it needs is not fresh.
//
// Deposit (q of k): H[k] += q. Withdrawal (q of k) at time s: H[k] −= min(q, H[k]); a remainder rem was not
// deposited (the plan bought it), so the shadow gives up the same USD value: Vrem = USD(rem, P_k(s)) and
// VH = Σ_j USD(H[j], P_j(s)). With VH = 0 all of Vrem goes to surplus; with Vrem ≥ VH every H[j] becomes 0 and
// Vrem − VH goes to surplus; otherwise every H[j] = H[j] × (VH − Vrem) / VH, rounded down. The result is
// Σ_k USD(H[k], P_k(t)) − surplus.
func (p *parsed) hold(flows []Cashflow, t uint64) *big.Int {
	h := map[common.Address]*big.Int{}
	surplus := new(big.Int)
	valueAt := func(s uint64) *big.Int {
		v := new(big.Int)
		for _, a := range p.order {
			q := h[a]
			if q == nil || q.Sign() == 0 {
				continue
			}
			pr := p.book.At(p.tokens[a], s)
			if !pr.Fresh() {
				return nil
			}
			v.Add(v, USDE6(q, pr.E8, p.tokens[a].Decimals))
		}
		return v
	}
	for _, c := range flows {
		q := h[c.token]
		if q == nil {
			q = new(big.Int)
			h[c.token] = q
		}
		if c.Kind == KindDeposit {
			q.Add(q, c.amount)
			continue
		}
		direct := new(big.Int).Set(c.amount)
		if direct.Cmp(q) > 0 {
			direct.Set(q)
		}
		q.Sub(q, direct)
		rem := new(big.Int).Sub(c.amount, direct)
		if rem.Sign() == 0 {
			continue
		}
		pr := p.book.At(p.tokens[c.token], uint64(c.Time))
		if !pr.Fresh() {
			return nil
		}
		vrem := USDE6(rem, pr.E8, p.tokens[c.token].Decimals)
		vh := valueAt(uint64(c.Time))
		if vh == nil {
			return nil
		}
		switch {
		case vh.Sign() == 0:
			surplus.Add(surplus, vrem)
		case vrem.Cmp(vh) >= 0:
			for _, x := range h {
				x.SetInt64(0)
			}
			surplus.Add(surplus, vrem.Sub(vrem, vh))
		default:
			keep := new(big.Int).Sub(vh, vrem)
			for _, x := range h {
				x.Mul(x, keep).Quo(x, vh)
			}
		}
	}
	v := valueAt(t)
	if v == nil {
		return nil
	}
	return v.Sub(v, surplus)
}
