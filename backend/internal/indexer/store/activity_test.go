package store_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io/fs"
	"math/big"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/santhosh-tekuri/jsonschema/v6"

	it "github.com/Papi94/frog-farm-xyz/backend/internal/indexer/indexertest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

var (
	house    = common.HexToAddress("0x8959eCE1CC5B6B330598141D82258E96c45Fd05b")
	reporter = common.HexToAddress("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC")
	stableT  = common.HexToAddress("0x600d000000000000000000000000000000000001")
	assetT   = common.HexToAddress("0x9a65000000000000000000000000000000000002")
	planVlt  = common.HexToAddress("0x5FbDB2315678afecb367f032d93F642f64180aa3")
	oldTx    = common.HexToHash("0x" + strings.Repeat("11", 32))
	hireTx   = common.HexToHash("0x" + strings.Repeat("39", 32))
	tradeTx  = common.HexToHash("0x" + strings.Repeat("7a", 32))
	callTx   = common.HexToHash("0x" + strings.Repeat("5a", 32))
	stopTx   = common.HexToHash("0x" + strings.Repeat("3a", 32))
	sig      = "0x" + strings.Repeat("ab", 65)
)

const t0 = 1796357293

// compileSchema compiles schemas/<rel> by its $id with every schema under schemas/ registered by $id, so the
// heartbeat's and activity's report-record.v1 reference resolves.
func compileSchema(t testing.TB, rel string) *jsonschema.Schema {
	t.Helper()
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	var want string
	root := it.SchemasDir
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".schema.json") {
			return err
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			return err
		}
		id, _ := doc.(map[string]any)["$id"].(string)
		if id == "" {
			return nil
		}
		if err := c.AddResource(id, doc); err != nil {
			return err
		}
		if r, _ := filepath.Rel(root, path); filepath.ToSlash(r) == rel {
			want = id
		}
		return nil
	})
	if err != nil || want == "" {
		t.Fatalf("schema %s: %v", rel, err)
	}
	s, err := c.Compile(want)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func validate(t testing.TB, s *jsonschema.Schema, v any) {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Validate(inst); err != nil {
		t.Fatalf("does not validate: %v\n%s", err, b)
	}
}

// planFixture indexes a vault with a replaced plan (grants 1 and 2 in oldTx), a Replace hire (hireTx revokes them
// and creates grants 3 and 4), a trade on grant 3, an owner call, and a stop that revokes grant 4.
func planFixture(t testing.TB) *store.Store {
	t.Helper()
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	// The fixture grants have budgets of 300 raw units, so the stable has 0 decimals: minTrade is then 5 raw units
	// and the plan is not budget-used.
	st.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{house}, Stables: []store.Stable{{Address: stableT, Decimals: 0}}})
	at := func(block uint64, idx uint, tx common.Hash) it.At {
		return it.At{Block: block, Time: t0 + (block-1)*2, Index: idx, Tx: tx}
	}
	logs := []store.RawLog{
		it.VaultCreated(it.Factory, it.Owner, planVlt, at(1, 0, common.Hash{1})),
		grantCreated(t, 1, stableT, assetT, at(2, 0, oldTx)),
		grantCreated(t, 2, assetT, stableT, at(2, 1, oldTx)),
		it.GrantRevoked(planVlt, 1, at(10, 0, hireTx)),
		it.GrantRevoked(planVlt, 2, at(10, 1, hireTx)),
		grantCreated(t, 3, stableT, assetT, at(10, 2, hireTx)),
		grantCreated(t, 4, assetT, stableT, at(10, 3, hireTx)),
		executed(t, 3, at(12, 0, tradeTx)),
		ownerCall(t, at(13, 0, callTx)),
		it.GrantRevoked(planVlt, 4, at(14, 0, stopTx)),
	}
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 20, ToHash: it.BlockHash(20), Logs: logs}, true); err != nil {
		t.Fatal(err)
	}
	for _, g := range []int64{1, 3} {
		auth := store.AuthorizationRecord{ChainID: it.VectorChainID, Signature: sig, ReceivedAt: t0,
			Authorization: report.AuthorizationMessage{Vault: planVlt.Hex(), GrantID: fmt.Sprint(g), Operator: house.Hex(),
				Reporter: reporter.Hex(), Nonce: "1", ExpiresAt: "1899999999"}}
		if err := st.CommitAuthorization(auth, func(*store.Authorization) error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	return st
}

// Builders for the fixture vault's logs.
func grantCreated(t testing.TB, id int64, in, out common.Address, at it.At) store.RawLog {
	return it.GrantCreated(t, planVlt, id, house, in, out, at)
}

func executed(t testing.TB, id int64, at it.At) store.RawLog {
	return it.Executed(t, planVlt, id, house, stableT, assetT, 50, at)
}

func ownerCall(t testing.TB, at it.At) store.RawLog {
	return it.OwnerCallExecuted(t, planVlt, common.HexToAddress("0x00000000000000000000000000000000000000ce"), 0, [4]byte{0xa9, 0x05, 0x9c, 0xbb}, at)
}

func holdV2(state, code string, checkedAt uint64, count int) string {
	return fmt.Sprintf(`{"schemaVersion":"2","strategy":{"name":"trench-digger","version":"2.0.0"},"provider":{"name":"rules"},`+
		`"settingsHash":"0x%s","dryRun":false,"state":%q,"reasonCode":%q,"reasons":[{"code":%q,"fields":[]}],"watch":[],`+
		`"checkedAt":"%d","nextCheckAt":"%d","coalesce":{"count":"%d","sinceAt":"%d"},"checks":[]}`,
		strings.Repeat("5c", 32), state, code, code, checkedAt, checkedAt+300, count, checkedAt)
}

func reportRecord(grant int64, seq uint64, kind, payload string, receivedAt int64) store.ReportRecord {
	return store.ReportRecord{SchemaVersion: "1", ChainID: it.VectorChainID, Signature: sig, ReceivedAt: receivedAt,
		PayloadBase64: base64.StdEncoding.EncodeToString([]byte(payload)),
		Report: report.ReportMessage{Vault: planVlt.Hex(), GrantID: fmt.Sprint(grant), Operator: house.Hex(),
			Reporter: reporter.Hex(), Sequence: fmt.Sprint(seq), IssuedAt: fmt.Sprint(receivedAt), Kind: kind,
			PayloadHash: strings.ToLower(crypto.Keccak256Hash([]byte(payload)).Hex())}}
}

func commitReport(t testing.TB, st *store.Store, grant int64, seq uint64, kind, payload string, receivedAt int64) {
	t.Helper()
	if err := st.CommitReport(reportRecord(grant, seq, kind, payload, receivedAt), func(store.ReportContext) error { return nil }); err != nil {
		t.Fatal(err)
	}
}

func TestActivityAndHeartbeat(t *testing.T) {
	st := planFixture(t)
	now := uint64(t0 + 3000)
	// An older plan's report, then six identical holds, a trade's decision and execution context, and two holds of
	// another code.
	commitReport(t, st, 1, 1, report.KindHold, holdV2("waiting", "in-cash", t0, 1), t0)
	for i := uint64(1); i <= 6; i++ {
		commitReport(t, st, 3, i, report.KindHold, holdV2("waiting", "no-dip", t0+100+i*300, int(i)), int64(t0+101+i*300))
	}
	decision := fmt.Sprintf(`{"schemaVersion":"2","strategy":{"name":"trench-digger","version":"2.0.0"},"provider":{"name":"rules"},`+
		`"state":"buying","reasons":[{"code":"dip-buy","fields":[]}],"checkedAt":"%d","nextCheckAt":"%d"}`, t0+2200, t0+2500)
	commitReport(t, st, 3, 7, report.KindDecision, decision, t0+2201)
	commitReport(t, st, 3, 8, report.KindExecutionContext,
		fmt.Sprintf(`{"schemaVersion":"2","txHash":"%s","decisionSequence":"7"}`, strings.ToLower(tradeTx.Hex())), t0+2230)
	commitReport(t, st, 3, 9, report.KindHold, holdV2("holding", "take-profit-waiting", t0+2500, 1), t0+2501)
	commitReport(t, st, 3, 10, report.KindHold, holdV2("holding", "take-profit-waiting", t0+2800, 2), t0+2801)

	page, found, err := st.Activity(planVlt, "", 100)
	if err != nil || !found {
		t.Fatalf("activity: %v %v", found, err)
	}
	validate(t, compileSchema(t, "indexer/activity.v1.schema.json"), page)
	b, _ := json.Marshal(page.Items)
	var items []map[string]any
	json.Unmarshal(b, &items)
	byKind := map[string][]map[string]any{}
	for _, item := range items {
		byKind[item["kind"].(string)] = append(byKind[item["kind"].(string)], item)
	}

	// Six identical holds are one checks item with count 6.
	var six map[string]any
	for _, c := range byKind["checks"] {
		if c["reasonCode"] == "no-dip" {
			six = c
		}
	}
	if six == nil || six["count"] != "6" || six["id"] != "checks:3:1-6" || six["state"] != "waiting" ||
		six["from"] != fmt.Sprint(t0+400) || six["to"] != fmt.Sprint(t0+1900) {
		t.Fatalf("no-dip run: %v", six)
	}
	if n := len(byKind["checks"]); n != 3 {
		t.Errorf("%d checks items, want 3 (in-cash on grant 1, no-dip x6, take-profit-waiting x2)", n)
	}
	// The hire of the replacing plan names the replaced plan.
	hires := byKind["hire"]
	if len(hires) != 2 {
		t.Fatalf("%d hires", len(hires))
	}
	for _, h := range hires {
		switch h["planId"] {
		case strings.ToLower(hireTx.Hex()):
			if h["replacedPlanId"] != strings.ToLower(oldTx.Hex()) || len(h["raw"].([]any)) != 4 {
				t.Errorf("replacing hire: %v", h)
			}
		case strings.ToLower(oldTx.Hex()):
			if h["replacedPlanId"] != nil {
				t.Errorf("first hire has replacedPlanId %v", h["replacedPlanId"])
			}
		}
	}
	trades := byKind["trade"]
	if len(trades) != 1 || trades[0]["side"] != "buy" || len(trades[0]["reports"].([]any)) != 2 {
		t.Fatalf("trades: %v", trades)
	}
	stops := byKind["stop"]
	if len(stops) != 1 || stops[0]["partial"] != true || stops[0]["planId"] != strings.ToLower(hireTx.Hex()) {
		t.Fatalf("stops: %v", stops)
	}
	if len(byKind["owner-call"]) != 1 || byKind["owner-call"][0]["selector"] != "0xa9059cbb" {
		t.Fatalf("owner calls: %v", byKind["owner-call"])
	}
	// Newest first, and pages of 2 walk the same items without gaps or repeats.
	var ids []string
	cursor := ""
	for {
		p, _, err := st.Activity(planVlt, cursor, 2)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range p.Items {
			b, _ := json.Marshal(item)
			var m map[string]any
			json.Unmarshal(b, &m)
			ids = append(ids, m["id"].(string))
		}
		if p.NextCursor == nil {
			break
		}
		cursor = *p.NextCursor
	}
	var all []string
	for _, item := range items {
		all = append(all, item["id"].(string))
	}
	if strings.Join(ids, ",") != strings.Join(all, ",") {
		t.Errorf("paged ids %v, want %v", ids, all)
	}
	if _, _, err := st.Activity(planVlt, "nope", 2); err == nil {
		t.Error("bad cursor accepted")
	}

	hb, found := st.Heartbeat(planVlt, now)
	if !found {
		t.Fatal("heartbeat: unknown vault")
	}
	validate(t, compileSchema(t, "indexer/heartbeat.v1.schema.json"), hb)
	if hb.PlanID == nil || *hb.PlanID != strings.ToLower(hireTx.Hex()) || hb.Liveness.Status != store.LivenessLive ||
		*hb.Liveness.LastCheckAt != fmt.Sprint(t0+2800) || len(hb.Reports) != 1 || hb.Reports[0].Report.Sequence != "10" ||
		hb.LatestExecution == nil || hb.LatestExecution.GrantID != "3" || hb.Vault != strings.ToLower(planVlt.Hex()) {
		b, _ := json.Marshal(hb)
		t.Fatalf("heartbeat: %s", b)
	}
	plans, _ := st.Plans(planVlt, now)
	t.Logf("current %s %s %s", plans.Current.State, plans.Current.Activity, plans.Current.EndReason)
	if plans.Current.State != store.StateRunning || plans.Current.Activity != store.ActivityHolding ||
		len(plans.Previous) != 1 || plans.Previous[0].EndReason != store.EndReplaced {
		t.Fatalf("plans: %+v", plans)
	}
	// The cached feed is rebuilt when the vault changes: a seventh no-dip hold is not possible after the run broke,
	// but another take-profit-waiting hold extends that run, and a new owner call adds an item.
	commitReport(t, st, 3, 11, report.KindHold, holdV2("holding", "take-profit-waiting", t0+3100, 3), t0+3101)
	if err := st.CommitChain(store.ChainBatch{From: 21, To: 21, ToHash: it.BlockHash(21), Logs: []store.RawLog{
		ownerCall(t, it.At{Block: 21, Time: t0 + 3200, Tx: common.HexToHash("0x" + strings.Repeat("5b", 32))}),
	}}, true); err != nil {
		t.Fatal(err)
	}
	again, _, _ := st.Activity(planVlt, "", 100)
	b, _ = json.Marshal(again.Items)
	var after []map[string]any
	json.Unmarshal(b, &after)
	if len(after) != len(items)+1 || after[0]["kind"] != "owner-call" || after[1]["id"] != "checks:3:9-11" || after[1]["count"] != "3" {
		t.Fatalf("feed after changes: %d items, head %v %v", len(after), after[0], after[1])
	}
	if _, found, err := st.Activity(common.Address{9}, "", 10); err != nil || found {
		t.Fatalf("unknown vault: %v %v", found, err)
	}
}

func TestHeartbeatNoPlan(t *testing.T) {
	st, err := store.Open(t.TempDir(), store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if err := st.CommitChain(store.ChainBatch{From: 1, To: 2, ToHash: it.BlockHash(2), Logs: []store.RawLog{
		it.VaultCreated(it.Factory, it.Owner, planVlt, it.At{Block: 1, Time: t0}),
	}}, true); err != nil {
		t.Fatal(err)
	}
	hb, found := st.Heartbeat(planVlt, t0)
	if !found || hb.PlanID != nil || hb.Liveness != nil || len(hb.Reports) != 0 || hb.IndexedBlock != 2 {
		t.Fatalf("heartbeat: %+v", hb)
	}
	validate(t, compileSchema(t, "indexer/heartbeat.v1.schema.json"), hb)
	if _, found := st.Heartbeat(common.Address{7}, t0); found {
		t.Error("unknown vault found")
	}
}

// TestHeartbeatP95 times the heartbeat on a vault whose plan grant has 10,000 stored reports: p95 must stay under
// 40 ms (PLAN B3).
func TestHeartbeatP95(t *testing.T) {
	if testing.Short() {
		t.Skip("slow")
	}
	st := planFixture(t)
	path := store.LogPath(st)
	st.Close()
	dir := writeReportLog(t, path, 10_000)
	st2, err := store.Open(dir, store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()
	// A balance source like B4's cached balanceOf, so no-cash is evaluated on every heartbeat.
	st2.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{house}, Stables: []store.Stable{{Address: stableT, Decimals: 0}},
		Balances: func(common.Address, common.Address, uint64) (*big.Int, bool) { return big.NewInt(1_000_000), true }})
	if n, _ := st2.Reports(planVlt, "3", store.Page{Limit: 1}); len(n) != 1 {
		t.Fatal("no reports after replay")
	}
	_, total := st2.Reports(planVlt, "3", store.Page{Limit: 1})
	if total != 10_000 {
		t.Fatalf("%d reports, want 10000", total)
	}
	now := uint64(t0 + 10_000*300 + 100)
	var times []time.Duration
	for range 200 {
		start := time.Now()
		hb, _ := st2.Heartbeat(planVlt, now)
		if _, err := json.Marshal(hb); err != nil {
			t.Fatal(err)
		}
		times = append(times, time.Since(start))
	}
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	p95 := times[len(times)*95/100]
	t.Logf("heartbeat p50 %v p95 %v over 10000 reports", times[len(times)/2], p95)
	if p95 >= 40*time.Millisecond {
		t.Errorf("heartbeat p95 %v, want < 40ms", p95)
	}
	// The activity feed over the same store stays usable too.
	start := time.Now()
	if _, _, err := st2.Activity(planVlt, "", 30); err != nil {
		t.Fatal(err)
	}
	t.Logf("activity first page %v over 10000 reports", time.Since(start))
}

// writeReportLog copies the fixture's log and appends n hold report records for grant 3 in the store's line
// format, so the benchmark does not pay n fsyncs. Open replays them through the normal path.
func writeReportLog(t testing.TB, path string, n int) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	buf.Write(b)
	for i := 1; i <= n; i++ {
		code := "no-dip"
		if i%7 == 0 {
			code = "cooldown"
		}
		at := uint64(t0 + i*300)
		payload := holdV2("waiting", code, at, 1)
		rec := store.ReportRecord{SchemaVersion: "1", ChainID: it.VectorChainID, Signature: sig, ReceivedAt: int64(at + 1),
			PayloadBase64: base64.StdEncoding.EncodeToString([]byte(payload)),
			Report: report.ReportMessage{Vault: planVlt.Hex(), GrantID: "3", Operator: house.Hex(), Reporter: reporter.Hex(),
				Sequence: fmt.Sprint(i), IssuedAt: fmt.Sprint(at), Kind: report.KindHold,
				PayloadHash: strings.ToLower(crypto.Keccak256Hash([]byte(payload)).Hex())},
			Authorization: store.SignedAuthorization{Signature: sig, Authorization: report.AuthorizationMessage{Vault: planVlt.Hex(),
				GrantID: "3", Operator: house.Hex(), Reporter: reporter.Hex(), Nonce: "1", ExpiresAt: "1899999999"}}}
		line, err := store.EncodeReportLine(rec)
		if err != nil {
			t.Fatal(err)
		}
		buf.Write(line)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, store.FileName), buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

// BenchmarkHeartbeat10k measures one heartbeat, JSON included, on a plan grant with 10,000 stored reports.
func BenchmarkHeartbeat10k(b *testing.B) {
	st := planFixture(b)
	path := store.LogPath(st)
	st.Close()
	st2, err := store.Open(writeReportLog(b, path, 10_000), store.Meta{ChainID: it.VectorChainID, Factory: it.Factory, StartBlock: 1}, nil)
	if err != nil {
		b.Fatal(err)
	}
	defer st2.Close()
	st2.SetPlanConfig(store.PlanConfig{HouseOperators: []common.Address{house}})
	now := uint64(t0 + 10_000*300 + 100)
	for b.Loop() {
		hb, _ := st2.Heartbeat(planVlt, now)
		if _, err := json.Marshal(hb); err != nil {
			b.Fatal(err)
		}
	}
}

// TestStoreReportOrder checks that the store's newest report per stream follows the plan report order: a hold
// with a lower sequence but a later checkedAt stays the latest.
func TestStoreReportOrder(t *testing.T) {
	st := planFixture(t)
	commitReport(t, st, 3, 1, report.KindHold, holdV2("paused", "cooldown", t0+1000, 1), t0+1001)
	commitReport(t, st, 3, 2, report.KindHold, holdV2("waiting", "no-dip", t0+500, 1), t0+1002)
	plans, _ := st.Plans(planVlt, t0+1100)
	if l := plans.Current.Latest; l == nil || l.Sequence != 1 || plans.Current.Activity != store.ActivityPaused {
		t.Fatalf("latest %+v activity %s", l, plans.Current.Activity)
	}
}

// TestNoCashFromBalanceFunc checks the store path from PlanConfig.Balances to the no-cash state: the configured
// reader is asked for the plan's stable, and a balance below the minimum trade reports no-cash.
func TestNoCashFromBalanceFunc(t *testing.T) {
	st := planFixture(t)
	commitReport(t, st, 3, 1, report.KindHold, holdV2("waiting", "no-dip", t0+1000, 1), t0+1001)
	var asked []common.Address
	for _, c := range []struct {
		balance int64
		want    string
	}{{4, store.ActivityNoCash}, {5, store.ActivityWaiting}} {
		asked = nil
		// No house operators: the plan is BYO, to which no-cash applies. minTrade is 5 raw units (0 decimals).
		st.SetPlanConfig(store.PlanConfig{Stables: []store.Stable{{Address: stableT, Decimals: 0}},
			Balances: func(v, token common.Address, _ uint64) (*big.Int, bool) {
				asked = append(asked, token)
				return big.NewInt(c.balance), v == planVlt
			}})
		plans, _ := st.Plans(planVlt, t0+1100)
		if plans.Current.Kind != store.PlanBYO || plans.Current.Activity != c.want || len(asked) == 0 || asked[0] != stableT {
			t.Errorf("balance %d: kind %s activity %s asked %v", c.balance, plans.Current.Kind, plans.Current.Activity, asked)
		}
	}
}

// TestActivityConcurrentWrites reads the feed while reports and chain batches commit. The feed is built outside the
// store lock from a snapshot; -race checks that the snapshot shares nothing a writer mutates.
func TestActivityConcurrentWrites(t *testing.T) {
	st := planFixture(t)
	done := make(chan error, 1)
	go func() {
		for i := uint64(1); i <= 40; i++ {
			rec := reportRecord(3, i, report.KindHold, holdV2("waiting", "no-dip", t0+i*300, int(i)), int64(t0+i*300+1))
			if err := st.CommitReport(rec, func(store.ReportContext) error { return nil }); err != nil {
				done <- err
				return
			}
		}
		done <- nil
	}()
	for {
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
			page, _, err := st.Activity(planVlt, "", 100)
			if err != nil {
				t.Fatal(err)
			}
			validate(t, compileSchema(t, "indexer/activity.v1.schema.json"), page)
			return
		default:
			if _, _, err := st.Activity(planVlt, "", 5); err != nil {
				t.Fatal(err)
			}
			st.Heartbeat(planVlt, t0+500)
		}
	}
}

func TestInvalidatedPlanFinishesAndHeartbeatGoesQuiet(t *testing.T) {
	s := planFixture(t)
	cursor, ok := s.Cursor()
	if !ok {
		t.Fatal("fixture has no cursor")
	}
	block := cursor.Block + 1
	at := it.At{Block: block, Time: t0 + 3000, Tx: it.BlockHash(block)}
	if err := s.CommitChain(store.ChainBatch{From: block, To: block, ToHash: it.BlockHash(block), Logs: []store.RawLog{
		it.TokenProtectionWeakened(t, planVlt, stableT, big.NewInt(5), at),
	}}, false); err != nil {
		t.Fatal(err)
	}
	hb, ok := s.Heartbeat(planVlt, at.Time+1)
	if !ok || hb.Liveness == nil || hb.Liveness.Status != store.LivenessQuiet || len(hb.InvalidatedGrants) == 0 {
		t.Fatalf("heartbeat: %+v", hb)
	}
	summary, ok, err := s.Summary(context.Background(), planVlt, at.Time+1, store.SummaryConfig{})
	if err != nil || !ok || summary.Plan == nil || summary.Plan.State != store.StateFinished || summary.Plan.EndReason == nil ||
		*summary.Plan.EndReason != store.EndStopped {
		t.Fatalf("summary: %+v %v", summary, err)
	}
}

func TestHeartbeatCapsInvalidatedIDsAtSchemaLimit(t *testing.T) {
	s := open(t, t.TempDir())
	defer s.Close()
	v := it.VectorVault
	op := it.DevAddress(t, 1)
	logs := []store.RawLog{it.VaultCreated(it.Factory, it.Owner, v, it.At{Block: 10, Time: t0, Tx: tx(1)})}
	for id := int64(1); id <= 65; id++ {
		logs = append(logs, it.GrantCreated(t, v, id, op, tokenA, tokenB,
			it.At{Block: 11, Time: t0 + 1, Index: uint(id - 1), Tx: tx(2)}))
	}
	logs = append(logs, it.TokenProtectionWeakened(t, v, tokenA, big.NewInt(66), it.At{Block: 12, Time: t0 + 2, Tx: tx(3)}))
	if err := s.CommitChain(store.ChainBatch{From: 10, To: 12, ToHash: it.BlockHash(12), Logs: logs}, false); err != nil {
		t.Fatal(err)
	}
	hb, ok := s.Heartbeat(v, t0+3)
	if !ok || len(hb.InvalidatedGrants) != 64 {
		t.Fatalf("heartbeat contains %d invalidated grants", len(hb.InvalidatedGrants))
	}
	validate(t, compileSchema(t, "indexer/heartbeat.v1.schema.json"), hb)
}
