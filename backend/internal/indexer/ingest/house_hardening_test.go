package ingest_test

import (
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// TestHouseRefusesExpiredHigherNonceAuthorization (review item 2): on the private house ingest, an operator-signed
// authorization with a higher nonce but an expiry already past at receipt is refused and never becomes current, so
// the reporter it would have replaced keeps reporting.
func TestHouseRefusesExpiredHigherNonceAuthorization(t *testing.T) {
	payload := decisionPayload(t)
	e := newEnv(t, indexertest.VectorChainID)
	e.expect(ingest.PathAuthorizations, e.authorize(1, reporter(t), expiresAt), ingest.CodeAccepted)
	e.expect(ingest.PathAuthorizations, e.authorize(2, indexertest.DevAddress(t, 3), issuedAt0), report.CodeAuthorizationExpired)
	e.expect(ingest.PathAuthorizations, e.authorize(3, indexertest.DevAddress(t, 3), issuedAt0-1), report.CodeAuthorizationExpired)
	// The nonce-1 authorization is still current: its reporter's report is covered.
	e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindDecision, payload), ingest.CodeAccepted)
	// A revocation is accepted whatever its expiresAt.
	e.expect(ingest.PathAuthorizations, e.authorize(4, common.Address{}, 0), ingest.CodeAccepted)
}

// TestHighWaterStillTakesRevocations (review item 3): above the storage high-water mark a report or a new reporter is
// refused, but the operator's revocation is still recorded, within RevocationAllowance.
func TestHighWaterStillTakesRevocations(t *testing.T) {
	payload := decisionPayload(t)
	e := newEnv(t, indexertest.VectorChainID)
	e.expect(ingest.PathAuthorizations, e.authorize(1, reporter(t), expiresAt), ingest.CodeAccepted)
	e.st.SetStorageLimits(store.StorageLimits{MaxLogBytes: 1})
	r := e.expect(ingest.PathReports, e.signReport(2, 1, issuedAt0, report.KindDecision, payload), ingest.CodeUnavailable)
	if r.Status != "retry" {
		t.Fatalf("report above the high-water mark: %+v", r)
	}
	e.expect(ingest.PathAuthorizations, e.authorize(2, indexertest.DevAddress(t, 3), expiresAt), ingest.CodeUnavailable)
	e.expect(ingest.PathAuthorizations, e.authorize(3, common.Address{}, 0), ingest.CodeAccepted)
	e.expect(ingest.PathReports, e.signReport(2, 2, issuedAt0, report.KindDecision, payload), report.CodeReporterNotAuthorized)
	// The allowance is bounded: with free space below MinFreeBytes - RevocationAllowance even a revocation waits.
	e.st.SetStorageLimits(store.StorageLimits{MinFreeBytes: 1 << 62})
	e.expect(ingest.PathAuthorizations, e.authorize(4, common.Address{}, 0), ingest.CodeUnavailable)
}
