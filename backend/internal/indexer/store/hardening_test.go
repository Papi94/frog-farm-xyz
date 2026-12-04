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

// TestUsageIndexTrimsHouseStreams (review item 7): records committed without a quota, as the house ingest does, are
// still dropped from the usage index once they leave the day, so a long-running house stream keeps it bounded.
func TestUsageIndexTrimsHouseStreams(t *testing.T) {
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	auth := store.AuthorizationRecord{ChainID: it.VectorChainID, Signature: sig, ReceivedAt: t0,
		Authorization: report.AuthorizationMessage{Vault: planVlt.Hex(), GrantID: "1", Operator: house.Hex(),
			Reporter: reporter.Hex(), Nonce: "1", ExpiresAt: "1899999999"}}
	if err := st.CommitAuthorization(auth, func(*store.Authorization) error { return nil }); err != nil {
		t.Fatal(err)
	}
	// Five days of one report an hour.
	const hours = 5 * 24
	for h := int64(1); h <= hours; h++ {
		commitReport(t, st, 1, uint64(h), report.KindHold, holdV2("watching", "x-a", uint64(t0+h*3600), 1), t0+h*3600)
	}
	entries, addrs := store.UsageSize(st)
	if entries > 25 || addrs != 2 {
		t.Fatalf("after %d hourly house reports the index holds %d entries and %d addresses, want at most 25 and 2", hours, entries, addrs)
	}
	if v, o := st.AgentUsage(planVlt, house, t0+hours*3600+2*24*3600); v != 0 || o != 0 {
		t.Fatalf("usage two days after the last report: %d, %d", v, o)
	}
	if entries, addrs = store.UsageSize(st); entries != 0 || addrs != 0 {
		t.Fatalf("an idle day later the index holds %d entries and %d addresses", entries, addrs)
	}
}
