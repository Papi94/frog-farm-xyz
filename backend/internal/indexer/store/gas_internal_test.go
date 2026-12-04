package store

import (
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

// TestBookGasSharedTx: a fill whose transaction also executed a trade outside the book makes the total null with
// gas-shared-tx; two fills in one transaction count its fee once; an agent-paid fee adds nothing.
func TestBookGasSharedTx(t *testing.T) {
	house := common.Address{0x11}
	agent := common.Address{0x22}
	h1, h2, h3 := common.Hash{1}, common.Hash{2}, common.Hash{3}
	fact := func(h common.Hash, payer common.Address, fee string) *TxGas {
		return &TxGas{TxHash: h, Status: GasExact, Source: GasSourceReceipt, Payer: payer, FeeWei: fee}
	}
	f1, f2, f3 := fact(h1, house, "100"), fact(h2, house, "20"), fact(h3, agent, "5")
	fills := []Execution{{TxHash: h1, Gas: f1}, {TxHash: h1, Gas: f1}, {TxHash: h2, Gas: f2}, {TxHash: h3, Gas: f3}}
	g := bookGas(fills, map[common.Hash]int{h1: 2, h2: 1, h3: 1}, []common.Address{house}, "ETH")
	if g.AmountRaw == nil || *g.AmountRaw != "120" || g.Reason != nil || g.Symbol != "ETH" || g.Decimals != 18 {
		t.Fatalf("total %+v", g)
	}
	g = bookGas(fills, map[common.Hash]int{h1: 3, h2: 1, h3: 1}, []common.Address{house}, "ETH")
	if g.AmountRaw != nil || g.Reason == nil || *g.Reason != ReasonGasSharedTx {
		t.Fatalf("shared %+v", g)
	}
	if g := bookGas(nil, nil, nil, "ETH"); g.AmountRaw == nil || *g.AmountRaw != "0" {
		t.Fatalf("no fills %+v", g)
	}
}

// TestPaidByAddressForms: a house operator matches by EVM address, or by the long-zero address of the payer's
// Hedera account; a long-zero house entry never matches a payer without an account, and an agent stays an agent.
func TestPaidByAddressForms(t *testing.T) {
	alias := common.HexToAddress("0x8959ece1cc5b6b330598141d82258e96c45fd05b")
	longZero := common.HexToAddress("0x0000000000000000000000000000000000b2ce8c") // 0.0.11718284
	agent := common.HexToAddress("0x0c43180872f59b904cd78510d40da114909a1b98")
	for _, c := range []struct {
		name  string
		fact  TxGas
		house []common.Address
		want  string
	}{
		{"alias house, alias payer", TxGas{Payer: alias, PayerAccount: 11718284}, []common.Address{alias}, GasPaidByPlatform},
		{"long-zero house, alias payer", TxGas{Payer: alias, PayerAccount: 11718284}, []common.Address{longZero}, GasPaidByPlatform},
		{"alias house, long-zero payer kept", TxGas{Payer: longZero, PayerAccount: 11718284}, []common.Address{longZero}, GasPaidByPlatform},
		{"long-zero house, EVM payer without account", TxGas{Payer: alias}, []common.Address{longZero}, GasPaidByAgent},
		{"agent", TxGas{Payer: agent, PayerAccount: 11725088}, []common.Address{alias, longZero}, GasPaidByAgent},
	} {
		if got := paidBy(&c.fact, c.house); got != c.want {
			t.Errorf("%s: %s, want %s", c.name, got, c.want)
		}
	}
}
