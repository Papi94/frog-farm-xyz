package api_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// The fee the Hedera testnet mirror node charged the house operator for trade 0x7abf…1b: 40520285 tinybar.
const hederaTradeFeeWei = "405202850000000000"

func mirrorGas(h common.Hash, block uint64, payer common.Address, feeWei string) store.TxGas {
	return store.TxGas{TxHash: h, Block: block, Status: store.GasExact, Source: store.GasSourceMirror, Payer: payer,
		FeeWei: feeWei, ChargedTinybar: "40520285", PaidTinybar: "40520285", GasUsed: "239765", EffectiveGasPrice: "1690000000000"}
}

func commitGas(t *testing.T, st *store.Store, items ...store.TxGas) {
	t.Helper()
	if _, err := st.CommitGas(store.GasBatch{Items: items}); err != nil {
		t.Fatal(err)
	}
}

func bookGasOf(t *testing.T, s store.Summary) *store.GasTotal {
	t.Helper()
	if s.Plan == nil || len(s.Plan.Assets) != 1 || s.Plan.Assets[0].Book == nil || s.Plan.Assets[0].Book.GasPaidByPlatform == nil {
		t.Fatalf("no book gas in %+v", s.Plan)
	}
	return s.Plan.Assets[0].Book.GasPaidByPlatform
}

// TestSummaryBookGas: book.gasPaidByPlatform is null with gas-pending until every fill's fee is stored, then the sum
// of the house operator's fees; it validates against summary.v1 throughout and changes the ETag.
func TestSummaryBookGas(t *testing.T) {
	f := newMoneyFixture(t)
	s, body := f.summaryOf(t, vTD)
	g := bookGasOf(t, s)
	if g.AmountRaw != nil || deref(g.Reason) != store.ReasonGasPending || g.Symbol != "HBAR" || g.Decimals != 18 {
		t.Fatalf("pending gas %+v", g)
	}
	if !bytes.Contains(body, []byte(`"gasPaidByPlatform":{"symbol":"HBAR","decimals":18,"amountRaw":null,"reason":"gas-pending"}`)) {
		t.Fatalf("pending gas JSON: %s", body)
	}
	etag := f.get(t, "/v1/vaults/"+vTD.Hex()+"/summary").Header().Get("ETag")

	// Two of the three fills known: still pending, never a partial sum.
	commitGas(t, f.st, mirrorGas(tx(50), 104, house, hederaTradeFeeWei), mirrorGas(tx(55), 107, house, "1"))
	s, _ = f.summaryOf(t, vTD)
	if g := bookGasOf(t, s); g.AmountRaw != nil || deref(g.Reason) != store.ReasonGasPending {
		t.Fatalf("two of three %+v", g)
	}
	commitGas(t, f.st, mirrorGas(tx(56), 108, house, "2"))
	s, _ = f.summaryOf(t, vTD)
	if g := bookGasOf(t, s); deref(g.AmountRaw) != "405202850000000003" || g.Reason != nil {
		t.Fatalf("exact gas %+v", g)
	}
	if f.get(t, "/v1/vaults/"+vTD.Hex()+"/summary").Header().Get("ETag") == etag {
		t.Error("the ETag did not change with the gas")
	}

	// The BYO plan's agent pays its own gas: Frog Farm paid exactly 0 once both book fills are known. The WBTC→WETH
	// fill (tx 57) is outside the book and does not hold it back.
	s, _ = f.summaryOf(t, vOver)
	if g := bookGasOf(t, s); g.AmountRaw != nil || deref(g.Reason) != store.ReasonGasPending {
		t.Fatalf("byo pending %+v", g)
	}
	commitGas(t, f.st, mirrorGas(tx(51), 104, byoOp, "7"), mirrorGas(tx(53), 105, byoOp, "9"))
	s, _ = f.summaryOf(t, vOver)
	if g := bookGasOf(t, s); deref(g.AmountRaw) != "0" || g.Reason != nil {
		t.Fatalf("byo gas %+v", g)
	}
}

// TestSummaryBookGasUnavailable: one unavailable fee makes the total null with gas-unavailable; a pending one
// outranks it.
func TestSummaryBookGasUnavailable(t *testing.T) {
	f := newMoneyFixture(t)
	commitGas(t, f.st, mirrorGas(tx(50), 104, house, "1"),
		store.TxGas{TxHash: tx(55), Block: 107, Status: store.GasUnavailable, Reason: store.ReasonGasPayerUnresolved, Payer: house})
	s, _ := f.summaryOf(t, vTD)
	if g := bookGasOf(t, s); g.AmountRaw != nil || deref(g.Reason) != store.ReasonGasPending {
		t.Fatalf("pending outranks unavailable %+v", g)
	}
	commitGas(t, f.st, mirrorGas(tx(56), 108, house, "2"))
	s, _ = f.summaryOf(t, vTD)
	if g := bookGasOf(t, s); g.AmountRaw != nil || deref(g.Reason) != store.ReasonGasUnavailable {
		t.Fatalf("unavailable %+v", g)
	}
}

// TestExecutionsServeGas: /executions carries each execution's gas, with the payer and who paid.
func TestExecutionsServeGas(t *testing.T) {
	f := newMoneyFixture(t)
	commitGas(t, f.st, mirrorGas(tx(50), 104, house, hederaTradeFeeWei),
		store.TxGas{TxHash: tx(55), Block: 107, Status: store.GasUnavailable, Reason: store.ReasonGasMismatch})
	rec := f.get(t, "/v1/vaults/"+vTD.Hex()+"/executions")
	if rec.Code != http.StatusOK {
		t.Fatalf("HTTP %d", rec.Code)
	}
	var page struct {
		Items []struct {
			TxHash common.Hash        `json:"txHash"`
			Gas    store.ExecutionGas `json:"gas"`
		} `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil || len(page.Items) != 3 {
		t.Fatalf("%v %s", err, rec.Body)
	}
	g0, g1, g2 := page.Items[0].Gas, page.Items[1].Gas, page.Items[2].Gas
	if g0.Status != store.GasExact || deref(g0.FeeRaw) != hederaTradeFeeWei || deref(g0.Payer) != "0x8959000000000000000000000000000000d05b00" ||
		deref(g0.PaidBy) != store.GasPaidByPlatform || deref(g0.Source) != store.GasSourceMirror || g0.TxExecutions != 1 {
		t.Errorf("exact %+v", g0)
	}
	if g1.Status != store.GasUnavailable || g1.FeeRaw != nil || deref(g1.Reason) != store.ReasonGasMismatch || g1.Payer != nil {
		t.Errorf("unavailable %+v", g1)
	}
	if g2.Status != store.GasPending || g2.FeeRaw != nil || deref(g2.Reason) != store.ReasonGasPending {
		t.Errorf("pending %+v", g2)
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"gas":{"status":"pending","reason":"gas-pending","feeRaw":null,"decimals":18,"payer":null,"paidBy":null,"source":null,"txExecutions":1}`)) {
		t.Errorf("pending JSON: %s", rec.Body)
	}
}
