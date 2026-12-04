package store

import (
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/money"
)

func TestSummaryVerificationCopiesBalancesAndPartialReasons(t *testing.T) {
	token := common.HexToAddress("0x01")
	in := money.Input{
		Balances:            map[common.Address]string{token: "10"},
		ExtraPartialReasons: []string{"native-unread"},
	}
	prices, err := money.NewPriceBook(nil)
	if err != nil {
		t.Fatal(err)
	}
	proof := summaryVerification(in, []common.Address{token}, prices)
	if proof == nil {
		t.Fatal("missing verification inputs")
	}
	in.Balances[token] = "20"
	in.ExtraPartialReasons[0] = "history-incomplete"
	if proof.Input.Balances[token] != "10" || proof.Input.ExtraPartialReasons[0] != "native-unread" {
		t.Fatal("mutating the summary inputs changed the verification projection")
	}
	delete(proof.Input.Balances, token)
	proof.Input.ExtraPartialReasons[0] = "token-meta-missing"
	if in.Balances[token] != "20" || in.ExtraPartialReasons[0] != "history-incomplete" {
		t.Fatal("mutating the verification projection changed the summary inputs")
	}
}
