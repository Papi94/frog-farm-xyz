package store_test

import (
	"errors"
	"fmt"
	"testing"

	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// TestEpochsAndUsageSurviveReplay (Codex I7, I4): reports keep the epoch of the authorization they were accepted
// under across a restart, the exact-duplicate index and the byte usage are rebuilt, and a quota refuses a record
// after replay exactly as before it.
func TestEpochsAndUsageSurviveReplay(t *testing.T) {
	dir := t.TempDir()
	m := store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}
	st, err := store.Open(dir, m, nil)
	if err != nil {
		t.Fatal(err)
	}
	authorize := func(nonce string) {
		auth := store.AuthorizationRecord{ChainID: it.VectorChainID, Signature: sig, ReceivedAt: t0,
			Authorization: report.AuthorizationMessage{Vault: planVlt.Hex(), GrantID: "1", Operator: house.Hex(),
				Reporter: reporter.Hex(), Nonce: nonce, ExpiresAt: "1899999999"}}
		if err := st.CommitAuthorization(auth, func(*store.Authorization) error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	authorize("1")
	commitReport(t, st, 1, 7, report.KindHold, holdV2("watching", "x-a", 100, 1), t0)
	// A new authorization (nonce 2) starts a new epoch on grant 1.
	authorize("2")
	var lastInEpoch *store.Report
	rec := reportRecord(1, 1, report.KindHold, holdV2("watching", "x-b", 200, 1), t0+1)
	if err := st.CommitReport(rec, func(c store.ReportContext) error { lastInEpoch = c.LastInEpoch; return nil }); err != nil {
		t.Fatal(err)
	}
	if lastInEpoch != nil {
		t.Fatalf("a new epoch has no last report, got sequence %d", lastInEpoch.Parsed.Sequence)
	}
	_, usedBefore := st.AgentUsage(planVlt, house, t0+2)
	st.Close()

	if st, err = store.Open(dir, m, nil); err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, used := st.AgentUsage(planVlt, house, t0+2); used != usedBefore || used == 0 {
		t.Fatalf("usage after replay %d, before %d", used, usedBefore)
	}
	if !st.IsDuplicateReport(rec) {
		t.Fatal("the replayed report is not found as a duplicate")
	}
	next := reportRecord(1, 2, report.KindHold, holdV2("watching", "x-c", 300, 1), t0+2)
	err = st.CommitReport(next, func(c store.ReportContext) error {
		if c.LastInEpoch == nil || c.LastInEpoch.Parsed.Sequence != 1 || c.LastInEpoch.Epoch != 2 || c.Last.Epoch != 2 {
			return fmt.Errorf("epoch context after replay: %+v", c.LastInEpoch)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	q := &store.AgentQuota{OperatorBytesPerDay: usedBefore}
	over := reportRecord(1, 3, report.KindHold, holdV2("watching", "x-d", 400, 1), t0+3)
	if err := st.CommitReportWith(over, store.CommitOptions{Quota: q}, func(store.ReportContext) error { return nil }); !errors.Is(err, store.ErrQuota) {
		t.Fatalf("over quota: %v", err)
	}
}
