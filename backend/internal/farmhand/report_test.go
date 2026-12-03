package farmhand

import (
	"bytes"
	"context"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
)

// Anvil development account 2 (anvil's published test mnemonic) as the reporter. Public test value only.
var anvilDevAccounts = map[int]string{2: "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"}

// attachReporter starts a reporter for the harness's buy grant, authorized by the harness's operator key.
func attachReporter(t *testing.T, h *harness, ingestURL string) *reporter.Reporter {
	t.Helper()
	repKey, err := crypto.HexToECDSA(anvilDevAccounts[2])
	if err != nil {
		t.Fatal(err)
	}
	op := crypto.PubkeyToAddress(h.key.PublicKey)
	a := report.Authorization{Vault: vaultAddr, GrantID: big.NewInt(1), Operator: op,
		Reporter: crypto.PubkeyToAddress(repKey.PublicKey), Nonce: 1, ExpiresAt: uint64(now.Add(24 * time.Hour).Unix())}
	req, err := report.SignAuthorization(8453, a, h.key)
	if err != nil {
		t.Fatal(err)
	}
	seqs, err := reporter.OpenSequences(reporter.SequencePath(h.logPath))
	if err != nil {
		t.Fatal(err)
	}
	client, err := reporter.NewClient(ingestURL, reporter.ClientOptions{Timeout: time.Second, Attempts: 2, Backoff: 10 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	// The reporter appends to the farmhand's own *audit.Log, as cmd/farmhand does.
	r, err := reporter.New(reporter.Options{
		ChainID: 8453, Vault: vaultAddr, Operator: op, Key: repKey,
		Authorizations: []reporter.SignedAuthorization{{ChainID: 8453, Authorization: a, Request: req}},
		Pairing:        reporter.Pairing{BuyGrant: big.NewInt(1), StockToken: nvdac, QuoteToken: usdc},
		Sequences:      seqs, Ingest: client, Redactor: h.fh.Redactor, Audit: h.fh.Audit, Now: h.fh.Now,
	})
	if err != nil {
		t.Fatal(err)
	}
	h.fh.Reports = r
	return r
}

func tickLines(t *testing.T, path string) []string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if !strings.Contains(line, `"report":`) {
			out = append(out, line)
		}
	}
	return out
}

// An unreachable or hanging indexer never delays or changes a tick: the same tick with and without a reporter
// returns the same record, writes the same audit line, and submits the same transaction.
func TestIndexerOutageDoesNotAffectTick(t *testing.T) {
	key, _ := crypto.GenerateKey()
	plain := newHarnessWithKey(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), okSim, key)
	want, wantErr := plain.fh.Tick(context.Background())

	release := make(chan struct{})
	var hits sync.WaitGroup
	hits.Add(1)
	var once sync.Once
	hang := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		once.Do(hits.Done)
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer hang.Close()
	defer close(release)

	h := newHarnessWithKey(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), okSim, key)
	rep := attachReporter(t, h, hang.URL)
	start := time.Now()
	got, gotErr := h.fh.Tick(context.Background())
	if d := time.Since(start); d > 500*time.Millisecond {
		t.Fatalf("tick waited %s for the indexer", d)
	}
	hits.Wait() // the reporter is now blocked on the indexer

	if (wantErr == nil) != (gotErr == nil) || got.Execution == nil || got.Execution.Status != exec.StatusConfirmed {
		t.Fatalf("tick result changed: %v %+v", gotErr, got.Execution)
	}
	wb, _ := json.Marshal(want)
	gb, _ := json.Marshal(got)
	if !bytes.Equal(wb, gb) {
		t.Fatalf("tick record changed by reporting:\nwithout: %s\nwith:    %s", wb, gb)
	}
	if len(h.chain.Sent) != 1 || len(plain.chain.Sent) != 1 || h.chain.Sent[0].Hash() != plain.chain.Sent[0].Hash() {
		t.Fatal("submitted transaction changed by reporting")
	}
	if a, b := tickLines(t, plain.logPath), tickLines(t, h.logPath); len(a) != 1 || len(b) != 1 || a[0] != b[0] {
		t.Fatalf("audit tick line changed by reporting")
	}

	// The next tick is unaffected too, while the indexer still hangs.
	start = time.Now()
	if rec, err := h.fh.Tick(context.Background()); err != nil || rec.Policy.Kind != decision.KindHold || time.Since(start) > 500*time.Millisecond {
		t.Fatalf("second tick: %v %+v", err, rec.Policy)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	_ = rep.Close(ctx)
	text, _ := os.ReadFile(h.logPath)
	if !strings.Contains(string(text), `"report":{"kind":"authorization"`) || strings.Contains(string(text), strings.TrimPrefix(hang.URL, "http://")) {
		t.Fatalf("audit log lacks the failed authorization or carries the indexer address:\n%s", text)
	}
}

// A real tick's reports reach an ingest server and verify with backend/internal/report.
func TestTickReportsVerifyAtIngest(t *testing.T) {
	var mu sync.Mutex
	var auth *report.VerifiedAuthorization
	var reports []report.VerifiedReport
	var problems []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		b, err := report.ReadBody(r.Body)
		if err == nil {
			switch r.URL.Path {
			case reporter.AuthorizationsPath:
				var req report.AuthorizationRequest
				if req, err = report.DecodeAuthorizationRequest(b); err == nil {
					var v report.VerifiedAuthorization
					if v, err = req.Verify(); err == nil {
						auth = &v
					}
				}
			case reporter.ReportsPath:
				var req report.ReportRequest
				if req, err = report.DecodeReportRequest(b); err == nil {
					var v report.VerifiedReport
					if v, err = req.Verify(); err == nil && auth != nil {
						if err = report.Covers(*auth, v); err == nil {
							err = report.ValidatePayload(v.Report.Kind, v.Payload)
						}
					}
					if err == nil {
						reports = append(reports, v)
					}
				}
			}
		}
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			problems = append(problems, err.Error())
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"schemaVersion":"1","status":"rejected","code":"malformed"}`))
			return
		}
		_, _ = w.Write([]byte(`{"schemaVersion":"1","status":"accepted","code":"accepted"}`))
	}))
	defer srv.Close()

	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), okSim)
	rep := attachReporter(t, h, srv.URL)
	rec, err := h.fh.Tick(context.Background())
	if err != nil || rec.Execution == nil || rec.Execution.TxHash == "" {
		t.Fatalf("tick: %v %+v", err, rec.Execution)
	}
	if _, err := h.fh.Tick(context.Background()); err != nil { // cooldown hold
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rep.Close(ctx); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(problems) != 0 || len(reports) != 3 {
		t.Fatalf("reports %d, problems %v", len(reports), problems)
	}
	kinds := []string{reports[0].Report.Kind, reports[1].Report.Kind, reports[2].Report.Kind}
	if strings.Join(kinds, ",") != "decision,execution-context,hold" {
		t.Fatalf("kinds %v", kinds)
	}
	var ec struct{ TxHash, DecisionSequence string }
	_ = json.Unmarshal(reports[1].Payload, &ec)
	if ec.TxHash != strings.ToLower(rec.Execution.TxHash) || ec.DecisionSequence != "1" {
		t.Fatalf("execution context %s", reports[1].Payload)
	}
	var hold struct{ ReasonCode string }
	_ = json.Unmarshal(reports[2].Payload, &hold)
	if hold.ReasonCode != "cooldown" || reports[2].Report.Sequence != 3 {
		t.Fatalf("hold %s seq %d", reports[2].Payload, reports[2].Report.Sequence)
	}
	text, _ := os.ReadFile(h.logPath)
	assertNoSecrets(t, string(text), h.key)
	for _, r := range reports {
		assertNoSecrets(t, string(r.Payload), h.key)
	}
}

// The tick loop and the reporter worker append to one shared *audit.Log, as in cmd/farmhand. With the indexer
// failing, the worker writes outcome records while ticks write theirs; every line must still be one whole record.
func TestTicksAndReporterShareOneAuditLog(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"schemaVersion":"1","status":"retry","code":"unavailable"}`))
	}))
	defer srv.Close()
	h := newHarness(t, provider.NewMock("mock-1", decision.ChoiceBuy, 0.9), okSim)
	if _, ok := h.fh.Audit.(*audit.Log); !ok {
		t.Fatal("the harness must use a real *audit.Log")
	}
	rep := attachReporter(t, h, srv.URL)
	const ticks = 40
	for range ticks {
		if _, err := h.fh.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := rep.Close(ctx); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(h.logPath)
	if err != nil {
		t.Fatal(err)
	}
	var tickRecs, reportRecs int
	for n, line := range strings.Split(strings.TrimSuffix(string(b), "\n"), "\n") {
		var rec audit.Record
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("line %d is torn: %v", n, err)
		}
		if rec.Report != nil {
			reportRecs++
		} else {
			tickRecs++
		}
	}
	if tickRecs != ticks || reportRecs == 0 {
		t.Fatalf("tick records %d, report records %d", tickRecs, reportRecs)
	}
}
