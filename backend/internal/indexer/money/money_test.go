package money_test

import (
	"encoding/json"
	"fmt"
	"math/big"
	"math/rand"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/money"
)

// TestVectorNumbersByHand pins the headline numbers of the vectors to values worked out by hand, so -update cannot
// silently bless a regression.
func TestVectorNumbersByHand(t *testing.T) {
	doc := loadVectors(t)
	type want struct{ worth, in, out, net, gain, bps, hold, market, plan string }
	hand := map[string]want{
		// 500 tUSDC at $1.00; now $0.9999.
		"deposit-plain": {"499950000", "500000000", "0", "500000000", "-50000", "-1", "499950000", "-50000", "0"},
		// 450 tUSDC + 97143 sat × $52,976.10 = 51.462572; the swap output is not a deposit.
		"swap-output-not-deposit": {"501462572", "500000000", "0", "500000000", "1462572", "29", "500000000", "0", "1462572"},
		// 300 tUSDC at $1 + 0.01 tWBTC at $50,000 in; 100 tUSDC out at $0.9999; now 200 + 0.01 × 52,000.
		"net-deposited": {"720000000", "800000000", "99990000", "700010000", "19990000", "285", "720000000", "19990000", "0"},
		// Net deposited −50; bps and the comparison are null (the shadow would be −50).
		"gain-loss-bps": {"0", "100000000", "150000000", "-50000000", "50000000", "", "", "", ""},
		// 1000 tUSDC in; 0.005 tWBTC out at $60,000 = 300; the shadow keeps 700/1000 of its tUSDC.
		"hold-comparison-cross-token-withdrawal": {"775000000", "1000000000", "300000000", "700000000", "75000000", "1071", "700000000", "0", "75000000"},
		// 0.01 tWBTC in at $50,000; half sold for 260; now $48,000.
		"market-move-and-plan-effect": {"500000000", "500000000", "0", "500000000", "0", "0", "480000000", "-20000000", "20000000"},
		// 0.01 tWBTC in at $50,000, all sold for 500 tUSDC; tWBTC's price now is stale, so no comparison.
		"hold-unpriced": {"500000000", "500000000", "0", "500000000", "0", "0", "", "", ""},
		// 500 + 10 tUSDC in, 30 out by the owner call; the swap legs give nothing.
		"swap-and-owner-call-same-tx": {"480327295", "510000000", "30000000", "480000000", "327295", "6", "480000000", "0", "327295"},
		// 1234357 + 50664513 + 0, each rounded toward zero before summing.
		"rounding": {"51898870", "51898870", "0", "51898870", "0", "0", "51898870", "0", "0"},
	}
	opt := func(p *string) string {
		if p == nil {
			return ""
		}
		return *p
	}
	for _, c := range doc.Cases {
		w, ok := hand[c.Name]
		if !ok {
			continue
		}
		delete(hand, c.Name)
		var in caseInput
		decodeStrict(t, c.Input, &in)
		m, err := money.Summarize(in.Input)
		if err != nil {
			t.Fatal(err)
		}
		got := want{m.WorthTodayUsdE6, m.TotalDepositedUsdE6, m.TotalWithdrawnUsdE6, m.NetDepositedUsdE6, m.GainLossUsdE6,
			opt(m.GainLossBps), opt(m.HoldDepositsNowUsdE6), opt(m.MarketMoveUsdE6), opt(m.PlanTradesEffectUsdE6)}
		if got != w {
			t.Errorf("%s: got %+v, want %+v", c.Name, got, w)
		}
	}
	if len(hand) != 0 {
		t.Errorf("cases not found: %v", hand)
	}
	r, err := money.PlanResult(money.ResultInput{Fills: []money.Fill{{Side: "sell", Paid: "100000", Got: "52000000"},
		{Side: "buy", Paid: "50000000", Got: "97000"}}, AssetDecimals: 8, StableDecimals: 6, AssetE8: "5297610000000",
		StableE8: "100000000"})
	// 52 − 50 = 2.000000; (97000 − 100000) sat × $52,976.10 = −1.589283.
	if err != nil || !r.Oversell || r.ResultSinceHireUsdE6 != "410717" {
		t.Fatalf("plan result %+v %v", r, err)
	}
}

var (
	vault   = common.HexToAddress("0xc27ee903d5dba3bb844a3aa15f303231ed9a1272")
	owner   = common.HexToAddress("0x53aa000000000000000000000000000000c092c9")
	adapter = common.HexToAddress("0xada0000000000000000000000000000000000001")
	usdc    = common.HexToAddress("0x600d000000000000000000000000000000000001")
	wbtc    = common.HexToAddress("0x9a65000000000000000000000000000000000002")
	fUSDC   = common.HexToAddress("0xfeed000000000000000000000000000000000001")
	fBTC    = common.HexToAddress("0xfeed000000000000000000000000000000000002")
)

// randomHistory builds an honest vault history: deposits, swaps with exact legs (sometimes with a refund),
// Withdrawn withdrawals, and owner-call transfers out, never overdrawing a balance.
func randomHistory(r *rand.Rand) (money.Input, map[common.Address]*big.Int, map[common.Address]*big.Int) {
	in := money.Input{Vault: vault, Now: 2_000_000, Balances: map[common.Address]string{},
		Tokens: []money.Token{{Address: usdc, Symbol: "tUSDC", Decimals: 6, Feed: &fUSDC, MaxStaleness: 1 << 40},
			{Address: wbtc, Symbol: "tWBTC", Decimals: 8, Feed: &fBTC, MaxStaleness: 1 << 40}}}
	for i := 0; i < 20; i++ {
		at := money.Unix(1_000_000 + i*50_000)
		in.Rounds = append(in.Rounds,
			money.Round{Feed: fUSDC, RoundID: fmt.Sprint(100 + i), Answer: fmt.Sprint(99_000_000 + r.Intn(2_000_000)), Decimals: 8, UpdatedAt: at},
			money.Round{Feed: fBTC, RoundID: fmt.Sprint(100 + i), Answer: fmt.Sprint(4_000_000_000_000 + r.Int63n(2_000_000_000_000)), Decimals: 8, UpdatedAt: at})
	}
	bal := map[common.Address]*big.Int{usdc: new(big.Int), wbtc: new(big.Int)}
	ext := map[common.Address]*big.Int{usdc: new(big.Int), wbtc: new(big.Int)}
	block := uint64(100)
	for i := 0; i < 40; i++ {
		block += uint64(1 + r.Intn(3))
		tx := common.BigToHash(big.NewInt(int64(i + 1)))
		li := uint(r.Intn(3))
		loc := func() money.Loc {
			l := money.Loc{Block: block, LogIndex: li, TxHash: tx, Time: money.Unix(1_000_000 + block*1000)}
			li++
			return l
		}
		tr := func(tok, from, to common.Address, a int64) {
			in.Transfers = append(in.Transfers, money.Transfer{Token: tok, From: from, To: to, AmountRaw: fmt.Sprint(a), Loc: loc()})
		}
		toks := []common.Address{usdc, wbtc}
		tok := toks[r.Intn(2)]
		switch k := r.Intn(4); {
		case k == 0 || bal[tok].Sign() == 0:
			a := 1 + r.Int63n(1_000_000_000)
			tr(tok, owner, vault, a)
			bal[tok].Add(bal[tok], big.NewInt(a))
			ext[tok].Add(ext[tok], big.NewInt(a))
		case k == 1:
			other := toks[0]
			if tok == other {
				other = toks[1]
			}
			a := 1 + r.Int63n(bal[tok].Int64())
			refund := int64(0)
			if r.Intn(2) == 0 {
				refund = r.Int63n(a)
			}
			got := 1 + r.Int63n(1_000_000)
			tr(tok, vault, adapter, a)
			if refund > 0 {
				tr(tok, adapter, vault, refund)
			}
			tr(other, adapter, vault, got)
			tok2 := other
			l := loc()
			in.Events = append(in.Events, money.Event{Kind: money.EventExecuted, TokenIn: &tok, TokenOut: &tok2,
				AmountIn: fmt.Sprint(a - refund), AmountOut: fmt.Sprint(got), Loc: l})
			bal[tok].Sub(bal[tok], big.NewInt(a-refund))
			bal[other].Add(bal[other], big.NewInt(got))
		case k == 2:
			a := 1 + r.Int63n(bal[tok].Int64())
			tr(tok, vault, owner, a)
			to, tk := owner, tok
			in.Events = append(in.Events, money.Event{Kind: money.EventWithdrawn, Token: &tk, To: &to, AmountRaw: fmt.Sprint(a), Loc: loc()})
			bal[tok].Sub(bal[tok], big.NewInt(a))
			ext[tok].Sub(ext[tok], big.NewInt(a))
		default:
			a := 1 + r.Int63n(bal[tok].Int64())
			tk := tok
			// The token's Transfer comes before the OwnerCallExecuted the vault emits after the call.
			tr(tok, vault, owner, a)
			in.Events = append(in.Events, money.Event{Kind: money.EventOwnerCall, Target: &tk, Loc: loc()})
			bal[tok].Sub(bal[tok], big.NewInt(a))
			ext[tok].Sub(ext[tok], big.NewInt(a))
		}
	}
	for a, b := range bal {
		in.Balances[a] = b.String()
	}
	return in, bal, ext
}

// TestRandomHistories checks the invariants on honest histories: the cashflows' net per token equals the external
// transfers (so no swap leg or refund is ever a deposit), the replay matches the balances, the totals add up, the
// comparison is an exact split of the gain, and the result does not depend on the order of the inputs.
func TestRandomHistories(t *testing.T) {
	r := rand.New(rand.NewSource(7))
	for n := 0; n < 300; n++ {
		in, _, ext := randomHistory(r)
		flows, err := money.Cashflows(vault, in.Transfers, in.Events)
		if err != nil {
			t.Fatal(err)
		}
		net := map[common.Address]*big.Int{usdc: new(big.Int), wbtc: new(big.Int)}
		for _, c := range flows {
			if c.Kind == money.KindDeposit {
				if c.Counterparty == money.Hex(adapter) {
					t.Fatalf("history %d: a swap leg became a deposit: %+v", n, c)
				}
				net[c.TokenAddress()].Add(net[c.TokenAddress()], c.Amount())
			} else {
				net[c.TokenAddress()].Sub(net[c.TokenAddress()], c.Amount())
				if c.Source != money.SourceVaultWithdraw && c.Source != money.SourceOwnerCall {
					t.Fatalf("history %d: outflow with source %s", n, c.Source)
				}
			}
		}
		for a := range ext {
			if net[a].Cmp(ext[a]) != 0 {
				t.Fatalf("history %d token %s: cashflows net %s, external %s", n, money.Hex(a), net[a], ext[a])
			}
		}
		m, err := money.Summarize(in)
		if err != nil {
			t.Fatal(err)
		}
		if m.Pricing.Partial {
			t.Fatalf("history %d: partial %v", n, m.Pricing.PartialReasons)
		}
		bi := func(s string) *big.Int { v, _ := new(big.Int).SetString(s, 10); return v }
		if new(big.Int).Sub(bi(m.TotalDepositedUsdE6), bi(m.TotalWithdrawnUsdE6)).Cmp(bi(m.NetDepositedUsdE6)) != 0 ||
			new(big.Int).Sub(bi(m.WorthTodayUsdE6), bi(m.NetDepositedUsdE6)).Cmp(bi(m.GainLossUsdE6)) != 0 {
			t.Fatalf("history %d: totals do not add up: %+v", n, m)
		}
		if m.MarketMoveUsdE6 != nil {
			if new(big.Int).Add(bi(*m.MarketMoveUsdE6), bi(*m.PlanTradesEffectUsdE6)).Cmp(bi(m.GainLossUsdE6)) != 0 {
				t.Fatalf("history %d: market + plan != gain", n)
			}
		}
		// Reversed input order gives byte-identical output.
		rev := in
		rev.Transfers = append([]money.Transfer(nil), in.Transfers...)
		rev.Events = append([]money.Event(nil), in.Events...)
		rev.Rounds = append([]money.Round(nil), in.Rounds...)
		for i, j := 0, len(rev.Transfers)-1; i < j; i, j = i+1, j-1 {
			rev.Transfers[i], rev.Transfers[j] = rev.Transfers[j], rev.Transfers[i]
		}
		for i, j := 0, len(rev.Events)-1; i < j; i, j = i+1, j-1 {
			rev.Events[i], rev.Events[j] = rev.Events[j], rev.Events[i]
		}
		for i, j := 0, len(rev.Rounds)-1; i < j; i, j = i+1, j-1 {
			rev.Rounds[i], rev.Rounds[j] = rev.Rounds[j], rev.Rounds[i]
		}
		m2, err := money.Summarize(rev)
		if err != nil {
			t.Fatal(err)
		}
		a, _ := json.Marshal(m)
		b, _ := json.Marshal(m2)
		if string(a) != string(b) {
			t.Fatalf("history %d: order changed the result\n%s\n%s", n, a, b)
		}
	}
}

func TestRejectsBadInput(t *testing.T) {
	tok := usdc
	cases := map[string]money.Input{
		"token without metadata": {Vault: vault, Transfers: []money.Transfer{{Token: usdc, From: owner, To: vault, AmountRaw: "1"}}},
		"bad amount": {Vault: vault, Tokens: []money.Token{{Address: usdc, Symbol: "tUSDC", Decimals: 6}},
			Transfers: []money.Transfer{{Token: usdc, From: owner, To: vault, AmountRaw: "01"}}},
		"transfer not involving the vault": {Vault: vault, Tokens: []money.Token{{Address: usdc, Symbol: "tUSDC", Decimals: 6}},
			Transfers: []money.Transfer{{Token: usdc, From: owner, To: adapter, AmountRaw: "1"}}},
		"two facts at one log": {Vault: vault, Tokens: []money.Token{{Address: usdc, Symbol: "tUSDC", Decimals: 6}},
			Transfers: []money.Transfer{{Token: usdc, From: owner, To: vault, AmountRaw: "1"}},
			Events:    []money.Event{{Kind: money.EventOwnerCall, Target: &tok}}},
		"decimals": {Vault: vault, Tokens: []money.Token{{Address: usdc, Symbol: "tUSDC", Decimals: 77}}},
		"symbol":   {Vault: vault, Tokens: []money.Token{{Address: usdc, Symbol: "t USDC", Decimals: 6}}},
		"conflicting rounds": {Vault: vault, Rounds: []money.Round{{Feed: fUSDC, RoundID: "1", Answer: "1", Decimals: 8},
			{Feed: fUSDC, RoundID: "1", Answer: "2", Decimals: 8}}},
		"reason": {Vault: vault, ExtraPartialReasons: []string{"Not A Code"}},
	}
	for name, in := range cases {
		if _, err := money.Summarize(in); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, _, err := money.Series(money.Input{Vault: vault}, []uint64{2, 1}); err == nil {
		t.Error("decreasing times accepted")
	}
}

// TestSwapAndOwnerCallSameTx (review finding 5): in a transaction that swaps, makes an owner-call outflow of the
// swap's input token, and receives a deposit of it, the outflow goes to the owner call's recipient, not to the swap's
// counterparty, and the deposit and the outflow stay gross instead of netting to one flow.
func TestSwapAndOwnerCallSameTx(t *testing.T) {
	doc := loadVectors(t)
	for _, c := range doc.Cases {
		if c.Name != "swap-and-owner-call-same-tx" {
			continue
		}
		var in caseInput
		decodeStrict(t, c.Input, &in)
		flows, err := money.Cashflows(in.Vault, in.Transfers, in.Events)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, f := range flows {
			got = append(got, f.Kind+" "+f.Source+" "+f.AmountRaw+" "+f.Counterparty[:6])
		}
		want := []string{"deposit erc20-transfer 500000000 0x53aa", "withdraw owner-call 30000000 0x3333",
			"deposit erc20-transfer 10000000 0x53aa"}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("got %v, want %v", got, want)
		}
		return
	}
	t.Fatal("case not found")
}

// TestSeriesPartialReasons (review finding 2): ExtraPartialReasons mark every point, and a negative replayed balance
// makes a point partial with a null value and reports balance-replay-mismatch.
func TestSeriesPartialReasons(t *testing.T) {
	doc := loadVectors(t)
	seen := 0
	for _, c := range doc.Cases {
		var in caseInput
		decodeStrict(t, c.Input, &in)
		times := make([]uint64, len(in.Times))
		for i, x := range in.Times {
			times[i] = uint64(x)
		}
		switch c.Name {
		case "value-series-history-incomplete":
			seen++
			pts, why, err := money.Series(in.Input, times)
			if err != nil {
				t.Fatal(err)
			}
			for _, p := range pts {
				if !p.Partial || p.HoldDepositsUsdE6 != nil {
					t.Fatalf("point %+v is not partial during backfill", p)
				}
			}
			if fmt.Sprint(why) != "[history-incomplete]" {
				t.Fatalf("reasons %v", why)
			}
		case "value-series-negative-balance":
			seen++
			pts, why, err := money.Series(in.Input, times)
			if err != nil {
				t.Fatal(err)
			}
			last := pts[len(pts)-1]
			if !last.Partial || last.VaultValueUsdE6 != nil || pts[0].Partial {
				t.Fatalf("points %+v", pts)
			}
			if fmt.Sprint(why) != "[balance-replay-mismatch]" {
				t.Fatalf("reasons %v", why)
			}
		}
	}
	if seen != 2 {
		t.Fatal("series cases not found")
	}
}
