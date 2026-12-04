package money

import (
	"fmt"
	"math/big"
	"sort"

	"github.com/ethereum/go-ethereum/common"
)

// Cashflow is an external deposit into the vault or withdrawal out of it.
type Cashflow struct {
	// ID is "tx:<txHash>:<logIndex>" of the log the cashflow is attributed to, as in activity.v1 item IDs.
	ID     string `json:"id"`
	Kind   string `json:"kind"`
	Source string `json:"source"`
	Token  string `json:"token"`
	// AmountRaw is positive.
	AmountRaw string `json:"amountRaw"`
	// Counterparty is the sender of a deposit or the recipient of a withdrawal.
	Counterparty string `json:"counterparty"`
	Block        uint64 `json:"block"`
	LogIndex     uint   `json:"logIndex"`
	TxHash       string `json:"txHash"`
	Time         Unix   `json:"time"`

	token  common.Address
	amount *big.Int
}

// TokenAddress returns the cashflow's token.
func (c Cashflow) TokenAddress() common.Address { return c.token }

// Amount returns a copy of the amount.
func (c Cashflow) Amount() *big.Int { return new(big.Int).Set(c.amount) }

type fact struct {
	l   Loc
	tr  *Transfer
	ev  *Event
	amt *big.Int
	// amt2 is an Executed event's amountOut.
	amt2 *big.Int
}

// sortFacts parses and orders transfers and events in chain order.
func sortFacts(transfers []Transfer, events []Event) ([]fact, error) {
	facts := make([]fact, 0, len(transfers)+len(events))
	for i := range transfers {
		t := &transfers[i]
		a, err := parseUint(t.AmountRaw, "transfer amountRaw")
		if err != nil {
			return nil, err
		}
		facts = append(facts, fact{l: t.Loc, tr: t, amt: a})
	}
	for i := range events {
		e := &events[i]
		f := fact{l: e.Loc, ev: e}
		var err error
		switch e.Kind {
		case EventExecuted:
			if e.TokenIn == nil || e.TokenOut == nil {
				return nil, fmt.Errorf("money: executed event at %d:%d needs tokenIn and tokenOut", e.Block, e.LogIndex)
			}
			if f.amt, err = parseUint(e.AmountIn, "amountIn"); err != nil {
				return nil, err
			}
			if f.amt2, err = parseUint(e.AmountOut, "amountOut"); err != nil {
				return nil, err
			}
		case EventWithdrawn:
			if e.Token == nil || e.To == nil {
				return nil, fmt.Errorf("money: withdrawn event at %d:%d needs token and to", e.Block, e.LogIndex)
			}
			if f.amt, err = parseUint(e.AmountRaw, "withdrawn amountRaw"); err != nil {
				return nil, err
			}
		case EventOwnerCall:
		default:
			return nil, fmt.Errorf("money: unknown event kind %q", e.Kind)
		}
		facts = append(facts, f)
	}
	sort.SliceStable(facts, func(i, j int) bool { return facts[i].l.before(facts[j].l) })
	for i := 1; i < len(facts); i++ {
		if !facts[i-1].l.before(facts[i].l) {
			return nil, fmt.Errorf("money: two facts at block %d log %d", facts[i].l.Block, facts[i].l.LogIndex)
		}
	}
	return facts, nil
}

// Cashflows derives the vault's external deposits and withdrawals from its transfer logs and vault events, in chain
// order. Transfers from the vault to itself are ignored. Each Withdrawn event is one withdrawal (vault-withdraw).
//
// A transaction's logs are split into segments, each ending at a vault event: a token's Transfer logs inside a vault
// call come before the event that call emits. When every segment ending at an Executed event moves exactly the
// swap's amounts (in − out = −amountIn of tokenIn, +amountOut of tokenOut, 0 of anything else; Executed amounts are
// the vault's own balance deltas, so refunds are included) and every segment ending at a Withdrawn event moves
// exactly the withdrawal, those transfers are legs and give no cashflow. Every other transfer is one cashflow of its
// full amount: inbound ones are deposits (erc20-transfer); outbound ones are withdrawals with source owner-call in a
// segment that ends at an OwnerCallExecuted, and transfer-out otherwise. So a swap output is never a deposit, a
// swap input is never an owner-call outflow, and a deposit and an outflow in one transaction stay gross.
//
// If a segment does not balance (a token moved in a way its event does not account for), the transaction falls
// back to netting per token: residual = in − out − swapOut + swapIn + withdrawn. A positive residual, at most in, is
// deposited by the inbound transfers in log order, those from addresses the vault did not pay in the transaction
// first; a negative one, at most out, is withdrawn by the outbound transfers, those to addresses that neither paid
// the vault, received a swap input, nor received a Withdrawn first.
func Cashflows(vault common.Address, transfers []Transfer, events []Event) ([]Cashflow, error) {
	facts, err := sortFacts(transfers, events)
	if err != nil {
		return nil, err
	}
	var out []Cashflow
	for start := 0; start < len(facts); {
		end := start + 1
		for end < len(facts) && facts[end].l.TxHash == facts[start].l.TxHash && facts[end].l.Block == facts[start].l.Block {
			end++
		}
		out = append(out, txCashflows(vault, facts[start:end])...)
		start = end
	}
	return out, nil
}

type tokenSums struct {
	in, out, swapIn, swapOut, withdrawn *big.Int
}

func txCashflows(vault common.Address, tx []fact) []Cashflow {
	var flows []Cashflow
	for _, f := range tx {
		if f.ev != nil && f.ev.Kind == EventWithdrawn && *f.ev.To != vault && f.amt.Sign() != 0 {
			flows = append(flows, newFlow(KindWithdraw, SourceVaultWithdraw, *f.ev.Token, *f.ev.To, f.amt, f.l))
		}
	}
	gross, ok := segmentFlows(vault, tx)
	if !ok {
		gross = residualFlows(vault, tx)
	}
	flows = append(flows, gross...)
	sort.SliceStable(flows, func(i, j int) bool { return flows[i].LogIndex < flows[j].LogIndex })
	return flows
}

// segmentFlows classifies the transfers by the vault event that ends their segment. It reports false when a swap or
// withdrawal segment does not balance.
func segmentFlows(vault common.Address, tx []fact) ([]Cashflow, bool) {
	var flows []Cashflow
	var seg []fact
	for i := 0; i <= len(tx); i++ {
		if i < len(tx) && tx[i].tr != nil {
			seg = append(seg, tx[i])
			continue
		}
		var ev *Event
		var f fact
		if i < len(tx) {
			f = tx[i]
			ev = f.ev
		}
		switch {
		case ev != nil && ev.Kind == EventExecuted:
			want := map[common.Address]*big.Int{*ev.TokenIn: new(big.Int).Neg(f.amt)}
			if *ev.TokenOut == *ev.TokenIn {
				want[*ev.TokenIn].Add(want[*ev.TokenIn], f.amt2)
			} else {
				want[*ev.TokenOut] = new(big.Int).Set(f.amt2)
			}
			if !balances(vault, seg, want) {
				return nil, false
			}
		case ev != nil && ev.Kind == EventWithdrawn:
			want := map[common.Address]*big.Int{}
			if *ev.To != vault {
				want[*ev.Token] = new(big.Int).Neg(f.amt)
			}
			if !balances(vault, seg, want) {
				return nil, false
			}
		default:
			// An OwnerCallExecuted, or the transfers after the last vault event.
			src := SourceTransferOut
			if ev != nil && ev.Kind == EventOwnerCall {
				src = SourceOwnerCall
			}
			for _, g := range seg {
				t := g.tr
				switch {
				case t.From == vault && t.To == vault, g.amt.Sign() == 0:
				case t.To == vault:
					flows = append(flows, newFlow(KindDeposit, SourceTransfer, t.Token, t.From, g.amt, g.l))
				case t.From == vault:
					flows = append(flows, newFlow(KindWithdraw, src, t.Token, t.To, g.amt, g.l))
				}
			}
		}
		seg = seg[:0]
	}
	return flows, true
}

// balances reports whether the segment's transfers change the vault's balance of each token by exactly want.
func balances(vault common.Address, seg []fact, want map[common.Address]*big.Int) bool {
	got := map[common.Address]*big.Int{}
	for _, g := range seg {
		t := g.tr
		if t.From == vault && t.To == vault {
			continue
		}
		d := got[t.Token]
		if d == nil {
			d = new(big.Int)
			got[t.Token] = d
		}
		if t.To == vault {
			d.Add(d, g.amt)
		} else if t.From == vault {
			d.Sub(d, g.amt)
		}
	}
	for tok, d := range got {
		w := want[tok]
		if w == nil {
			w = new(big.Int)
		}
		if d.Cmp(w) != 0 {
			return false
		}
	}
	for tok, w := range want {
		if got[tok] == nil && w.Sign() != 0 {
			return false
		}
	}
	return true
}

// residualFlows nets each token over the whole transaction (see Cashflows).
func residualFlows(vault common.Address, tx []fact) []Cashflow {
	var order []common.Address
	sums := map[common.Address]*tokenSums{}
	get := func(t common.Address) *tokenSums {
		s := sums[t]
		if s == nil {
			s = &tokenSums{new(big.Int), new(big.Int), new(big.Int), new(big.Int), new(big.Int)}
			sums[t] = s
			order = append(order, t)
		}
		return s
	}
	paid := map[common.Address]bool{}       // addresses the vault sent tokens to
	payers := map[common.Address]bool{}     // addresses that sent tokens to the vault
	recipients := map[common.Address]bool{} // Withdrawn recipients
	swapTo := map[common.Address]bool{}     // recipients of a swap's tokenIn before its Executed event
	ownerCall := false
	var flows []Cashflow
	for i, f := range tx {
		switch {
		case f.tr != nil:
			t := f.tr
			switch {
			case t.From == vault && t.To == vault:
			case t.To == vault:
				get(t.Token).in.Add(get(t.Token).in, f.amt)
				payers[t.From] = true
			case t.From == vault:
				get(t.Token).out.Add(get(t.Token).out, f.amt)
				paid[t.To] = true
			}
		case f.ev.Kind == EventExecuted:
			s := get(*f.ev.TokenIn)
			s.swapIn.Add(s.swapIn, f.amt)
			s = get(*f.ev.TokenOut)
			s.swapOut.Add(s.swapOut, f.amt2)
			for _, g := range tx[:i] {
				if g.tr != nil && g.tr.From == vault && g.tr.Token == *f.ev.TokenIn {
					swapTo[g.tr.To] = true
				}
			}
		case f.ev.Kind == EventWithdrawn:
			if *f.ev.To == vault || f.amt.Sign() == 0 {
				continue
			}
			s := get(*f.ev.Token)
			s.withdrawn.Add(s.withdrawn, f.amt)
			recipients[*f.ev.To] = true
		case f.ev.Kind == EventOwnerCall:
			ownerCall = true
		}
	}
	for _, tok := range order {
		s := sums[tok]
		r := new(big.Int).Sub(s.in, s.out)
		r.Sub(r, s.swapOut).Add(r, s.swapIn).Add(r, s.withdrawn)
		switch r.Sign() {
		case 1:
			if r.Cmp(s.in) > 0 {
				r.Set(s.in)
			}
			flows = append(flows, allocate(tx, r, func(t *Transfer) (bool, bool) {
				ok := t.Token == tok && t.To == vault && t.From != vault
				return ok, ok && !paid[t.From]
			}, func(t *Transfer, a *big.Int, l Loc) Cashflow {
				return newFlow(KindDeposit, SourceTransfer, tok, t.From, a, l)
			})...)
		case -1:
			r.Neg(r)
			if r.Cmp(s.out) > 0 {
				r.Set(s.out)
			}
			src := SourceTransferOut
			if ownerCall {
				src = SourceOwnerCall
			}
			flows = append(flows, allocate(tx, r, func(t *Transfer) (bool, bool) {
				ok := t.Token == tok && t.From == vault && t.To != vault
				return ok, ok && !payers[t.To] && !recipients[t.To] && !swapTo[t.To]
			}, func(t *Transfer, a *big.Int, l Loc) Cashflow {
				return newFlow(KindWithdraw, src, tok, t.To, a, l)
			})...)
		}
	}
	return flows
}

// allocate spends r over the matching transfers in log order, preferred ones first, each up to its own value.
func allocate(tx []fact, r *big.Int, match func(*Transfer) (ok, preferred bool),
	mk func(*Transfer, *big.Int, Loc) Cashflow) []Cashflow {
	left := new(big.Int).Set(r)
	var out []Cashflow
	for pass := 0; pass < 2 && left.Sign() > 0; pass++ {
		for _, f := range tx {
			if f.tr == nil || left.Sign() == 0 {
				continue
			}
			ok, pref := match(f.tr)
			if !ok || pref != (pass == 0) || f.amt.Sign() == 0 {
				continue
			}
			a := new(big.Int).Set(f.amt)
			if a.Cmp(left) > 0 {
				a.Set(left)
			}
			left.Sub(left, a)
			out = append(out, mk(f.tr, a, f.l))
		}
	}
	return out
}

func newFlow(kind, source string, token, counterparty common.Address, amount *big.Int, l Loc) Cashflow {
	return Cashflow{
		ID: fmt.Sprintf("tx:%s:%d", hashHex(l.TxHash), l.LogIndex), Kind: kind, Source: source,
		Token: Hex(token), AmountRaw: amount.String(), Counterparty: Hex(counterparty),
		Block: l.Block, LogIndex: l.LogIndex, TxHash: hashHex(l.TxHash), Time: l.Time,
		token: token, amount: new(big.Int).Set(amount),
	}
}
