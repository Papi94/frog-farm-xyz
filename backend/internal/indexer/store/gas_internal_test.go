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
