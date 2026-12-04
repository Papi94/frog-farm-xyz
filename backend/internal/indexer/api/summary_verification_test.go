package api

import (
	"bytes"
	"net/http"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/money"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

func TestVerifiedSummaryByteLimit(t *testing.T) {
	sum := store.Summary{Verification: &store.SummaryVerification{
		Input: money.Input{Native: money.Native{Symbol: strings.Repeat("x", maxVerifiedSummaryBytes)}},
	}}
	body, status, _ := encodeVerifiedSummary(sum)
	if status != http.StatusOK || len(body.data) > maxVerifiedSummaryBytes || bytes.Contains(body.data, []byte(`"verification"`)) {
		t.Fatal("oversized inputs should be omitted from the bounded summary response")
	}
	sum.ChainNote = &sum.Verification.Input.Native.Symbol
	body, status, code := encodeVerifiedSummary(sum)
	if status != http.StatusServiceUnavailable || code != "summary-too-large" || len(body.data) != 0 {
		t.Fatal("oversized summary should be rejected")
	}
}
