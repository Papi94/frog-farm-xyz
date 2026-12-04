package reporter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/crypto"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

func compilePayloadSchema(t *testing.T, kind string) *jsonschema.Schema {
	t.Helper()
	path, err := filepath.Abs(filepath.Join("../../../schemas/reports/payloads", kind+".v1.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	s, err := c.Compile(path)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestReportsReachIndexerSignedAndVerified(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t))
	r.Enqueue(swapRecord(t))
	closeReporter(t, r)

	got, rejects, authPosts := idx.snapshot()
	if len(rejects) != 0 {
		t.Fatalf("indexer rejected reports: %v", rejects)
	}
	// One authorization per grant, then: a hold for each grant, the decision, and the execution context.
	if authPosts != 2 || len(got) != 4 {
		t.Fatalf("auth posts %d, reports %d", authPosts, len(got))
	}
	type want struct {
		kind  string
		grant int64
		seq   uint64
	}
	wants := []want{{"hold", 1, 1}, {"hold", 2, 1}, {"decision", 1, 2}, {"execution-context", 1, 3}}
	schemas := map[string]*jsonschema.Schema{}
	repAddr := crypto.PubkeyToAddress(s.reporter.PublicKey)
	for i, w := range wants {
		v := got[i].Verified
		if v.Report.Kind != w.kind || v.Report.GrantID.Int64() != w.grant || v.Report.Sequence != w.seq {
			t.Fatalf("report %d: %s grant %s seq %d", i, v.Report.Kind, v.Report.GrantID, v.Report.Sequence)
		}
		if v.Report.Reporter != repAddr || v.Report.IssuedAt != uint64(now.Unix()) || v.ChainID != chainID {
			t.Fatalf("report %d header %+v", i, v.Report)
		}
		// The signature covers keccak256 of exactly the bytes sent.
		if report.PayloadHash(v.Payload) != v.Report.PayloadHash {
			t.Fatal("payload hash")
		}
		if schemas[w.kind] == nil {
			schemas[w.kind] = compilePayloadSchema(t, w.kind)
		}
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(v.Payload))
		if err != nil {
			t.Fatal(err)
		}
		if err := schemas[w.kind].Validate(inst); err != nil {
			t.Fatalf("%s payload fails the JSON Schema: %v\n%s", w.kind, err, v.Payload)
		}
	}

	var hold map[string]any
	_ = json.Unmarshal(got[0].Verified.Payload, &hold)
	if hold["reasonCode"] != "market-hours" {
		t.Fatalf("hold reason %v", hold["reasonCode"])
	}
	var dec struct {
		AssetIn, AssetOut, AmountIn, MinAmountOut, RouteHash, RouteSource, QuotedAmountOut string
		Simulation                                                                         struct {
			OK        bool
			AmountOut string
		}
	}
	_ = json.Unmarshal(got[2].Verified.Payload, &dec)
	if dec.AssetIn != usdc.Hex() || dec.AssetOut != nvdac.Hex() || dec.AmountIn != "25000000" || dec.MinAmountOut != "13000000" ||
		dec.RouteHash != crypto.Keccak256Hash(buyPath).Hex() || dec.RouteSource != "static" || dec.QuotedAmountOut != "13800000" ||
		!dec.Simulation.OK || dec.Simulation.AmountOut != "13700000" {
		t.Fatalf("decision payload %s", got[2].Verified.Payload)
	}
	var ec map[string]any
	_ = json.Unmarshal(got[3].Verified.Payload, &ec)
	if ec["txHash"] != txHash || ec["decisionSequence"] != "2" || ec["simulatedAmountOut"] != "13700000" {
		t.Fatalf("execution context %s", got[3].Verified.Payload)
	}
	if outs := s.audit.outcomes(); len(outs) != 0 {
		t.Fatalf("successful first attempts must not be audited: %+v", outs)
	}
}

// secretRecord puts credentials, hosts, IPs, and paths into every free-text field an audit record has.
func secretRecord(t *testing.T, base func(*testing.T) audit.Record, secrets []string) audit.Record {
	rec := base(t)
	text := strings.Join(secrets, " ")
	rec.Error = "snapshot: " + text
	rec.ProviderError = "provider: " + text
	rec.Policy.Reason = text
	for i := range rec.Policy.Checks {
		rec.Policy.Checks[i].Detail = text
	}
	rec.Policy.RouteNotes = []string{text}
	if rec.Execution != nil {
		rec.Execution.Error = text
		rec.Execution.Simulation.Error = text
	}
	return rec
}

func TestPayloadCarriesNoURLHostIPPathOrKey(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	rpcKey := strings.Repeat("rk", 12) // low-entropy fake credential
	apiKey := strings.Repeat("ts", 16)
	secrets := []string{
		"https://base-mainnet.example-rpc.invalid/v2/" + rpcKey,
		"wss://rpc.example.invalid/ws",
		apiKey,
		"api.typesafe.example.invalid",
		"10.1.2.3", "100.101.102.103:8081", "[fd7a:115c:a1e0::1]",
		"/etc/frog/operator.key", `C:\keys\reporter.key`,
		anvilDevAccounts[1], anvilDevAccounts[2],
	}
	s.red.Add("https://base-mainnet.example-rpc.invalid/v2/"+rpcKey, rpcKey, apiKey)
	r := s.mustStart(t, idx.srv.URL)
	r.Enqueue(secretRecord(t, holdRecord, secrets))
	r.Enqueue(secretRecord(t, swapRecord, secrets))
	closeReporter(t, r)

	got, rejects, _ := idx.snapshot()
	if len(got) != 4 || len(rejects) != 0 {
		t.Fatalf("reports %d, rejects %v", len(got), rejects)
	}
	ipv4 := regexp.MustCompile(`\b[0-9]{1,3}(\.[0-9]{1,3}){3}\b`)
	for _, g := range got {
		p := string(g.Verified.Payload)
		for _, sec := range append(secrets, rpcKey, "example", "typesafe", "frog/", "keys", redactPlaceholder) {
			if strings.Contains(p, sec) {
				t.Fatalf("payload carries %q: %s", sec, p)
			}
		}
		for _, bad := range []string{"://", "/", "\\", "@", "localhost"} {
			if strings.Contains(p, bad) {
				t.Fatalf("payload carries %q: %s", bad, p)
			}
		}
		if ipv4.MatchString(p) {
			t.Fatalf("payload carries an IPv4 address: %s", p)
		}
		// Only the allowlisted members appear, at every level.
		if err := report.ValidatePayload(g.Verified.Report.Kind, g.Verified.Payload); err != nil {
			t.Fatal(err)
		}
		// The whole request carries no secret either.
		for _, sec := range []string{rpcKey, apiKey, anvilDevAccounts[1], anvilDevAccounts[2], "100.101.102.103"} {
			if bytes.Contains(g.Body, []byte(sec)) {
				t.Fatalf("request body carries a secret")
			}
		}
	}
}

const redactPlaceholder = "[redacted]"

// A model name holding a redacted value is never signed or sent. The decision is still reported with the model
// replaced, so the swap keeps its decision and execution-context reports. (A model shaped like a hostname never
// reaches the reporter: the provider and the decision reject it; TestUnreportableModelFallback builds that case
// directly.)
func TestUnsafeModelsAreNeverSent(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	s.red.Add("mock-secret-model-name")
	r := s.mustStart(t, idx.srv.URL)

	secretModel := swapRecord(t)
	secretModel.Decision = bytes.Replace(secretModel.Decision, []byte(`"model":"mock-1"`), []byte(`"model":"mock-secret-model-name"`), 1)
	if _, err := decision.Decode(secretModel.Decision, now); err != nil {
		t.Fatalf("the decision must accept the model: %v", err)
	}
	r.Enqueue(secretModel)
	closeReporter(t, r)

	got, rejects, _ := idx.snapshot()
	if len(got) != 2 || len(rejects) != 0 {
		t.Fatalf("reports %d, rejects %v, outcomes %+v", len(got), rejects, s.audit.outcomes())
	}
	for i, g := range got {
		p := string(g.Verified.Payload)
		if strings.Contains(p, "secret") || strings.Contains(p, redactPlaceholder) {
			t.Fatalf("unsafe payload was signed and sent: %s", p)
		}
		if i == 0 && !strings.Contains(p, `"model":"`+UnreportableModel+`"`) {
			t.Fatalf("decision payload %s", p)
		}
	}
	if outs := s.audit.outcomes(); len(outs) != 0 {
		t.Fatalf("outcomes %+v", outs)
	}

	// Any other string that fails the schema after redaction stops the report before it uses a sequence.
	r = s.mustStart(t, idx.srv.URL)
	secretStrategy := holdRecord(t)
	secretStrategy.Strategy.Name = "mock-secret-model-name"
	r.Enqueue(secretStrategy)
	closeReporter(t, r)
	if got, _, _ := idx.snapshot(); len(got) != 2 {
		t.Fatalf("unsafe hold was sent: %s", got[len(got)-1].Verified.Payload)
	}
	outs := s.audit.outcomes()
	if len(outs) != 2 || outs[0].Code != SkipPayloadInvalid || outs[1].Code != SkipPayloadInvalid || outs[0].Sequence != 0 {
		t.Fatalf("outcomes %+v", outs)
	}
	if seq, _ := r.o.Sequences.Last(CounterKey{ChainID: chainID, Vault: vaultAddr, GrantID: pairing.SellGrant, Operator: r.o.Operator}); seq != 0 {
		t.Fatal("a refused payload used a sequence")
	}
}

func TestSequenceContinuesAcrossReporterRestarts(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	for range 2 {
		r := s.mustStart(t, idx.srv.URL)
		r.Enqueue(swapRecord(t))
		closeReporter(t, r)
	}
	got, rejects, authPosts := idx.snapshot()
	if len(rejects) != 0 || len(got) != 4 {
		t.Fatalf("reports %d, rejects %v", len(got), rejects)
	}
	for i, g := range got {
		if g.Verified.Report.Sequence != uint64(i+1) {
			t.Fatalf("report %d has sequence %d", i, g.Verified.Report.Sequence)
		}
	}
	// Each run submits the authorization once before its first report; the second submission is a duplicate.
	if authPosts != 2 {
		t.Fatalf("authorization posts %d", authPosts)
	}
}

func TestReporterKeyEqualToOperatorKeyIsRefused(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	s.reporter = s.operator
	if _, err := s.start(t, idx.srv.URL); err == nil || !strings.Contains(err.Error(), "operator key") {
		t.Fatalf("reporter key equal to the operator key: %v", err)
	}
}

func TestAuthorizationFileMustMatchFarmhand(t *testing.T) {
	idx := newFakeIndexer(t)
	other := crypto.PubkeyToAddress(devKey(t, 3).PublicKey)
	exp := uint64(now.Add(time.Hour).Unix())
	cases := map[string]func(s *setup){
		"other reporter": func(s *setup) { s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, other, 1, exp)} },
		"other operator": func(s *setup) {
			s.auths = []SignedAuthorization{signAuth(t, devKey(t, 3), 1, crypto.PubkeyToAddress(s.reporter.PublicKey), 1, exp)}
		},
		"other chain": func(s *setup) { s.auths[0].ChainID = 1 },
		"no configured grant": func(s *setup) {
			s.auths = []SignedAuthorization{signAuth(t, s.operator, 9, crypto.PubkeyToAddress(s.reporter.PublicKey), 1, exp)}
		},
	}
	for name, mutate := range cases {
		s := newSetup(t)
		mutate(s)
		_, err := s.start(t, idx.srv.URL)
		if err == nil {
			t.Errorf("%s: accepted", name)
		}
		// Only a file with nothing to send turns reporting off; mismatches are errors. A file that only revokes starts a
		// Reporter that delivers the revocations (TestRevocationsAreDeliveredAndRetried).
		if errors.Is(err, ErrNoAuthorizedGrants) != (name == "no configured grant") {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestRevokedGrantIsNotReported(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	s.auths[1] = signAuth(t, s.operator, 2, [20]byte{}, 2, 0) // grant 2 revoked
	r := s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	got, _, _ := idx.snapshot()
	if len(got) != 1 || got[0].Verified.Report.GrantID.Int64() != 1 {
		t.Fatalf("reports %d", len(got))
	}
}

func TestAuthorizationOutageSkipsWithoutUsingSequences(t *testing.T) {
	idx := newFakeIndexer(t)
	idx.setDown(true)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	r.Enqueue(swapRecord(t))
	closeReporter(t, r)
	outs := s.audit.outcomes()
	if len(outs) != 2 || outs[0].Kind != "authorization" || outs[0].Status != StatusFailed || outs[0].Code != "unavailable" ||
		outs[0].Attempts != 2 || outs[1].Code != SkipAuthorizationPending {
		t.Fatalf("outcomes %+v", outs)
	}

	idx.setDown(false)
	r = s.mustStart(t, idx.srv.URL)
	r.Enqueue(swapRecord(t))
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	if len(rejects) != 0 || len(got) != 2 || got[0].Verified.Report.Sequence != 1 {
		t.Fatalf("after recovery: %d reports, rejects %v", len(got), rejects)
	}
}

func TestReportOutageIsAuditedWithoutAddress(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t)) // authorizes both grants
	deadline := time.Now().Add(5 * time.Second)
	for {
		if got, _, _ := idx.snapshot(); len(got) == 2 || time.Now().After(deadline) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	idx.setDown(true)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	outs := s.audit.outcomes()
	if len(outs) != 2 || outs[0].Status != StatusDropped || outs[0].Sequence != 2 || outs[0].Problem != "http-503" {
		t.Fatalf("outcomes %+v", outs)
	}
	b, _ := json.Marshal(s.audit.recs)
	host := strings.TrimPrefix(idx.srv.URL, "http://")
	if bytes.Contains(b, []byte(host)) || bytes.Contains(b, []byte("127.0.0.1")) {
		t.Fatal("audit records carry the indexer address")
	}
}

func TestExpiredAuthorizationIsSkipped(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	repAddr := crypto.PubkeyToAddress(s.reporter.PublicKey)
	s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, repAddr, 1, uint64(now.Unix()-1))}
	r := s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	got, _, authPosts := idx.snapshot()
	outs := s.audit.outcomes()
	if len(got) != 0 || authPosts != 0 || len(outs) != 1 || outs[0].Code != SkipAuthorizationExpired {
		t.Fatalf("reports %d, auth posts %d, outcomes %+v", len(got), authPosts, outs)
	}
}

// An authorization that expires before the issuedAt the reporter would assign is skipped before a sequence is
// reserved. Here the clock went backwards: now is before expiresAt, but the stored last issuedAt is after it. The
// skipped report uses no sequence, so the first report after the authorization is renewed takes the next unused one.
func TestExpiredAuthorizationConsumesNoSequence(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	repAddr := crypto.PubkeyToAddress(s.reporter.PublicKey)
	key := CounterKey{ChainID: chainID, Vault: vaultAddr, GrantID: pairing.BuyGrant, Operator: crypto.PubkeyToAddress(s.operator.PublicKey)}
	s.auths = s.auths[:1]
	r := s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t)) // sequence 1, issuedAt now
	closeReporter(t, r)

	// The clock is an hour behind and the new authorization expires half an hour before the stored issuedAt.
	s.now = func() time.Time { return now.Add(-time.Hour) }
	s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, repAddr, 2, uint64(now.Add(-30*time.Minute).Unix()))}
	r = s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	var skipped []audit.ReportOutcome
	for _, o := range s.audit.outcomes() {
		if o.Kind == report.KindHold {
			skipped = append(skipped, o)
		}
	}
	if len(skipped) != 1 || skipped[0].Status != "skipped" || skipped[0].Code != SkipAuthorizationExpired || skipped[0].Sequence != 0 {
		t.Fatalf("hold outcomes %+v", skipped)
	}
	seqs, err := OpenSequences(s.seqPath)
	if err != nil {
		t.Fatal(err)
	}
	if seq, at := seqs.Last(key); seq != 1 || at != uint64(now.Unix()) {
		t.Fatalf("the skipped report changed the stored counter: sequence %d, issuedAt %d", seq, at)
	}

	// Renewed, with the clock right again: the next report uses sequence 2, leaving no gap.
	s.now = func() time.Time { return now }
	s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, repAddr, 3, uint64(now.Add(time.Hour).Unix()))}
	r = s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	if len(rejects) != 0 || len(got) != 2 || got[0].Verified.Report.Sequence != 1 || got[1].Verified.Report.Sequence != 2 {
		t.Fatalf("reports %d, rejects %v", len(got), rejects)
	}
}

func TestEnqueueNeverBlocksAndCountsDrops(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(release)
	s := newSetup(t)
	s.ingest = ClientOptions{Timeout: 2 * time.Second, Attempts: 1}
	seqs, _ := OpenSequences(s.seqPath)
	client, _ := NewClient(srv.URL, s.ingest)
	r, err := New(Options{ChainID: chainID, Vault: vaultAddr, Operator: crypto.PubkeyToAddress(s.operator.PublicKey), Key: s.reporter,
		Authorizations: s.auths, Pairing: pairing, Sequences: seqs, Ingest: client, Redactor: s.red, Audit: s.audit,
		Now: s.now, QueueSize: 2})
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	for range 50 {
		r.Enqueue(holdRecord(t))
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("Enqueue blocked for %s", d)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if err := r.Close(ctx); err == nil {
		t.Fatal("close should time out while the indexer hangs")
	}
	// One tick was taken by the worker, which then hung on the indexer. The other 49 were dropped, either from the
	// full queue or at shutdown, and every one is audited.
	var full, shutdown int64
	for _, o := range s.audit.outcomes() {
		if o.Kind != "queue" {
			continue
		}
		if o.Status != StatusDropped {
			t.Fatalf("queue outcome %+v", o)
		}
		switch o.Code {
		case DropQueueFull:
			full += o.Dropped
		case DropShutdown:
			shutdown += o.Dropped
		}
	}
	if full == 0 || shutdown == 0 || full+shutdown != 49 {
		t.Fatalf("dropped from the full queue %d, at shutdown %d: %+v", full, shutdown, s.audit.outcomes())
	}
	r.Enqueue(holdRecord(t)) // after Close: ignored, no panic
}

func TestEnqueueIgnoresTicksWithoutDecision(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	rec := holdRecord(t)
	rec.Decision = nil
	rec.Error = "snapshot: read head failed"
	r.Enqueue(rec)
	r.Enqueue(audit.Record{})
	closeReporter(t, r)
	if got, _, posts := idx.snapshot(); len(got) != 0 || posts != 0 {
		t.Fatalf("reported a tick without a decision")
	}
}

func TestInvalidProviderAnswerHoldOmitsAnswer(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	rec := holdRecord(t)
	rec.Policy.Checks = rec.Policy.Checks[:1] // no failing check
	rec.Answer = &provider.Answer{Provider: "mock", Model: "mock-1", Choice: decision.ChoiceBuy, Confidence: 1.5}
	r.Enqueue(rec)
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	if len(got) != 2 || len(rejects) != 0 {
		t.Fatalf("reports %d, rejects %v", len(got), rejects)
	}
	var p map[string]any
	_ = json.Unmarshal(got[0].Verified.Payload, &p)
	if p["reasonCode"] != ReasonInvalidProviderAnswer || p["provider"] != nil {
		t.Fatalf("payload %s", got[0].Verified.Payload)
	}
}

func TestAuthorizationResubmittedAfterNotAuthorized(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	s.auths = s.auths[:1]
	r := s.mustStart(t, idx.srv.URL)
	waitReports := func(n int) {
		deadline := time.Now().Add(5 * time.Second)
		for {
			got, rejects, _ := idx.snapshot()
			if len(got)+len(rejects) >= n || time.Now().After(deadline) {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	r.Enqueue(holdRecord(t))
	waitReports(1)
	idx.mu.Lock()
	idx.auths = map[string]report.VerifiedAuthorization{} // the indexer lost its authorization
	idx.mu.Unlock()
	r.Enqueue(holdRecord(t))
	waitReports(2)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	got, rejects, posts := idx.snapshot()
	if posts != 2 || len(rejects) != 1 || rejects[0] != report.CodeReporterNotAuthorized || len(got) != 2 ||
		got[1].Verified.Report.Sequence != 3 {
		t.Fatalf("posts %d, rejects %v, reports %d", posts, rejects, len(got))
	}
}

// A model name every validator accepts, and one every validator rejects (a dotted hostname).
const (
	prereleaseModel = "jev-1.15.0-rc1"
	hostnameModel   = "rpc.example.com"
)

// A hold carries the provider block with a model the provider accepted. A hostname-shaped model is rejected by the
// provider, so the hold omits the answer as invalid.
func TestHoldProviderModel(t *testing.T) {
	for model, want := range map[string]any{prereleaseModel: prereleaseModel, hostnameModel: nil} {
		t.Run(model, func(t *testing.T) {
			idx := newFakeIndexer(t)
			s := newSetup(t)
			r := s.mustStart(t, idx.srv.URL)
			rec := holdRecord(t)
			rec.Answer = &provider.Answer{Provider: "jev", Model: model, Choice: decision.ChoiceHold, Confidence: 0.6}
			if accepted := rec.Answer.Validate() == nil; accepted != (want != nil) {
				t.Fatalf("provider accepts the model: %v", accepted)
			}
			r.Enqueue(rec)
			closeReporter(t, r)
			got, rejects, _ := idx.snapshot()
			if len(got) != 2 || len(rejects) != 0 {
				t.Fatalf("reports %d, rejects %v, outcomes %+v", len(got), rejects, s.audit.outcomes())
			}
			var p struct {
				ReasonCode string
				Provider   *struct{ Model string }
			}
			_ = json.Unmarshal(got[0].Verified.Payload, &p)
			var gotModel any
			if p.Provider != nil {
				gotModel = p.Provider.Model
			}
			if p.ReasonCode != "market-hours" || gotModel != want {
				t.Fatalf("payload %s", got[0].Verified.Payload)
			}
		})
	}
}

// A confirmed swap whose decision carries a pre-release model is reported with that model, and a decision with a
// hostname-shaped model cannot exist: the decision validator rejects it, as the provider does.
func TestSwapReportedWithTheProviderModel(t *testing.T) {
	rec := swapRecord(t)
	d, err := decision.Decode(rec.Decision, now)
	if err != nil {
		t.Fatal(err)
	}
	d.Provider = &decision.Provider{Name: "jev", Model: hostnameModel, Answer: decision.Answer{Choice: decision.ChoiceBuy, Confidence: 0.9}}
	if _, err := decision.Encode(d, now); err == nil {
		t.Fatal("the decision accepted a hostname-shaped model")
	}
	if (&provider.Answer{Provider: "jev", Model: hostnameModel, Choice: decision.ChoiceBuy, Confidence: 0.9}).Validate() == nil {
		t.Fatal("the provider accepted a hostname-shaped model")
	}

	idx := newFakeIndexer(t)
	s := newSetup(t)
	r := s.mustStart(t, idx.srv.URL)
	d.Provider.Model = prereleaseModel
	if rec.Decision, err = decision.Encode(d, now); err != nil {
		t.Fatalf("the decision must accept the model: %v", err)
	}
	rec.Answer = &provider.Answer{Provider: "jev", Model: prereleaseModel, Choice: decision.ChoiceBuy, Confidence: 0.9}
	r.Enqueue(rec)
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	if len(got) != 2 || len(rejects) != 0 || got[0].Verified.Report.Kind != report.KindDecision ||
		got[1].Verified.Report.Kind != report.KindExecutionContext {
		t.Fatalf("reports %d, rejects %v, outcomes %+v", len(got), rejects, s.audit.outcomes())
	}
	var p struct{ Provider struct{ Name, Model string } }
	_ = json.Unmarshal(got[0].Verified.Payload, &p)
	if p.Provider.Name != "jev" || p.Provider.Model != prereleaseModel {
		t.Fatalf("decision payload %s", got[0].Verified.Payload)
	}
	if outs := s.audit.outcomes(); len(outs) != 0 {
		t.Fatalf("outcomes %+v", outs)
	}
}

// The builder keeps its own model check as defence in depth, although the provider and decision validators already
// reject a model the report schema does not allow. Built directly from a tick carrying a hostname-shaped model: a hold
// omits its optional provider block, and a decision, whose provider block is required, reports UnreportableModel, so a
// swap still gets its decision report. Neither payload carries the hostname.
func TestUnreportableModelFallback(t *testing.T) {
	b := builder{red: &redact.Redactor{}}
	swap, ok := summarize(swapRecord(t), pairing, 300)
	if !ok {
		t.Fatal("summarize")
	}
	swap.answer.Model = hostnameModel
	out, err := b.decision(swap)
	if err != nil {
		t.Fatalf("decision: %v", err)
	}
	var dec struct{ Provider struct{ Name, Model string } }
	if err := json.Unmarshal(out, &dec); err != nil || dec.Provider.Name != "mock" || dec.Provider.Model != UnreportableModel {
		t.Fatalf("decision payload %s", out)
	}

	hold, ok := summarize(holdRecord(t), pairing, 300)
	if !ok {
		t.Fatal("summarize")
	}
	hold.answer = &providerJSON{Name: "jev", Model: hostnameModel, Answer: answerJSON{Choice: "hold", Confidence: 0.6}}
	out2, err := b.hold(hold, pairing.BuyGrant)
	if err != nil {
		t.Fatalf("hold: %v", err)
	}
	var h map[string]any
	if err := json.Unmarshal(out2, &h); err != nil || h["provider"] != nil {
		t.Fatalf("hold payload %s", out2)
	}
	for _, p := range [][]byte{out, out2} {
		if bytes.Contains(p, []byte("example")) {
			t.Fatalf("hostname-like model in payload %s", p)
		}
	}
	// With a model that fits, both carry it unchanged.
	swap.answer.Model, hold.answer.Model = prereleaseModel, prereleaseModel
	for _, f := range []func() ([]byte, error){func() ([]byte, error) { return b.decision(swap) },
		func() ([]byte, error) { return b.hold(hold, pairing.BuyGrant) }} {
		p, err := f()
		if err != nil || !bytes.Contains(p, []byte(`"model":"`+prereleaseModel+`"`)) {
			t.Fatalf("payload %s, err %v", p, err)
		}
	}
}

// A revocation whose own submission failed must still reach the indexer: the farmhand delivers the file's
// revocations at startup, retries them before each tick until the indexer answers, and the revoked reporter's later
// reports are then rejected.
func TestRevocationsAreDeliveredAndRetried(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	repAddr := crypto.PubkeyToAddress(s.reporter.PublicKey)
	exp := uint64(now.Add(time.Hour).Unix())

	// The indexer stores the original authorization for both grants.
	r := s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	if got, rejects, _ := idx.snapshot(); len(got) != 2 || len(rejects) != 0 {
		t.Fatalf("setup: reports %d, rejects %v", len(got), rejects)
	}

	// The operator revokes both grants while the indexer is down, so the CLI's --submit failed.
	s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, [20]byte{}, 2, 0), signAuth(t, s.operator, 2, [20]byte{}, 2, 0)}
	idx.setDown(true)
	r = s.mustStart(t, idx.srv.URL)
	if r.Reporting() {
		t.Fatal("a file that revokes every grant must not report")
	}
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	var failed int
	for _, o := range s.audit.outcomes() {
		if o.Kind == "revocation" && o.Status == StatusFailed {
			failed++
		}
	}
	if failed != 4 { // two grants, at startup and before the tick
		t.Fatalf("failed revocation outcomes %d: %+v", failed, s.audit.outcomes())
	}

	// The indexer comes back; the next run delivers both revocations at startup and answers duplicates afterwards.
	idx.setDown(false)
	r = s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	idx.mu.Lock()
	for _, g := range []string{"1", "2"} {
		if a := idx.auths[g]; !a.Authorization.IsRevocation() || a.Authorization.Nonce != 2 {
			idx.mu.Unlock()
			t.Fatalf("grant %s: stored authorization %+v", g, a.Authorization)
		}
	}
	idx.mu.Unlock()

	// A farmhand still holding the old file is now rejected: its authorization is stale and its reports unauthorized.
	s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, repAddr, 1, exp)}
	r = s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	if len(got) != 2 || len(rejects) == 0 || rejects[len(rejects)-1] != "stale-nonce" {
		t.Fatalf("after revocation: reports %d, rejects %v", len(got), rejects)
	}
}

// syncBuffer is a bytes.Buffer safe for the reporter's worker and the test to share.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

// A revocation the indexer rejects with stale-nonce is not in effect: the indexer keeps the newer authorization,
// which still names the old reporter. The rejection is final for those bytes, so the farmhand does not resend them
// during a run, but it submits them once at each startup while the revocation stays in the file, and each time logs
// at error level and audits that the old reporter is still authorized. A new revocation with a higher nonce then
// takes effect. Against the fake indexer's real checks; TestRevocationAnswersAreHandledByClass covers each class.
func TestRejectedRevocationIsReportedAsNotInEffect(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	repAddr := crypto.PubkeyToAddress(s.reporter.PublicKey)
	// The indexer holds nonce 5 for the reporter on grant 1, for example from an earlier file.
	s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, repAddr, 5, uint64(now.Add(time.Hour).Unix()))}
	r := s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)

	// The owner's file revokes grant 1 with a stale nonce, 2.
	s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, [20]byte{}, 2, 0)}
	for run := 1; run <= 2; run++ {
		var logs syncBuffer
		s.logger = slog.New(slog.NewTextHandler(&logs, nil))
		s.audit = &memAudit{}
		_, _, postsBefore := idx.snapshot()
		r = s.mustStart(t, idx.srv.URL)
		for range 3 {
			r.Enqueue(holdRecord(t))
		}
		closeReporter(t, r)
		_, _, posts := idx.snapshot()
		if posts-postsBefore != 1 {
			t.Fatalf("run %d: a rejected revocation was posted %d times", run, posts-postsBefore)
		}
		outs := s.audit.outcomes()
		if len(outs) != 1 || outs[0].Kind != "revocation" || outs[0].Status != StatusRejected || outs[0].Code != "stale-nonce" ||
			outs[0].Nonce != 2 || outs[0].Effect != EffectReporterStillAuthorized || outs[0].Action != ActionSignNewRevocation {
			t.Fatalf("run %d: outcomes %+v", run, outs)
		}
		l := logs.String()
		for _, want := range []string{"level=ERROR", "REJECTED", "STILL AUTHORIZED", "--nonce", "restart",
			"not retried during this run", "submitted once at each startup", "effect=" + EffectReporterStillAuthorized,
			"action=" + ActionSignNewRevocation, "code=stale-nonce", "grant=1"} {
			if !strings.Contains(l, want) {
				t.Fatalf("run %d: log lacks %q:\n%s", run, want, l)
			}
		}
		if strings.Contains(l, strings.TrimPrefix(idx.srv.URL, "http://")) {
			t.Fatal("log carries the indexer address")
		}
		idx.mu.Lock()
		stored := idx.auths["1"].Authorization
		idx.mu.Unlock()
		if stored.IsRevocation() || stored.Reporter != repAddr || stored.Nonce != 5 {
			t.Fatalf("run %d: indexer holds %+v", run, stored)
		}
	}

	// A revocation above the indexer's nonce is accepted, with no error and no effect.
	var logs syncBuffer
	s.logger = slog.New(slog.NewTextHandler(&logs, nil))
	s.audit = &memAudit{}
	s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, [20]byte{}, 6, 0)}
	r = s.mustStart(t, idx.srv.URL)
	closeReporter(t, r)
	if outs := s.audit.outcomes(); len(outs) != 0 || strings.Contains(logs.String(), "level=ERROR") {
		t.Fatalf("accepted revocation: outcomes %+v, logs %s", outs, logs.String())
	}
	idx.mu.Lock()
	defer idx.mu.Unlock()
	if a := idx.auths["1"].Authorization; !a.IsRevocation() || a.Nonce != 6 {
		t.Fatalf("indexer holds %+v", a)
	}
}

func TestPartialRevocationIsDeliveredBesideReports(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	s.auths[1] = signAuth(t, s.operator, 2, [20]byte{}, 2, 0) // grant 2 revoked, grant 1 still reported
	r := s.mustStart(t, idx.srv.URL)
	if !r.Reporting() {
		t.Fatal("grant 1 is authorized")
	}
	r.Enqueue(holdRecord(t))
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	got, rejects, posts := idx.snapshot()
	// One revocation at startup and one authorization before the first report; nothing is resubmitted.
	if len(got) != 2 || len(rejects) != 0 || posts != 2 {
		t.Fatalf("reports %d, rejects %v, authorization posts %d", len(got), rejects, posts)
	}
	idx.mu.Lock()
	defer idx.mu.Unlock()
	if a := idx.auths["2"]; !a.Authorization.IsRevocation() {
		t.Fatal("revocation for grant 2 not stored")
	}
}

// Delivery is bounded. Retries resend the identical signed bytes; a report still undelivered after the bounded
// attempts is dropped and audited with its sequence, which is never reused, so the next report leaves a visible gap.
func TestUndeliveredReportIsDroppedAndItsSequenceNeverReused(t *testing.T) {
	idx := newFakeIndexer(t)
	s := newSetup(t)
	s.auths = s.auths[:1]
	idx.failReports = 1 // the first attempt of the first report fails; its retry succeeds
	r := s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t))
	closeReporter(t, r)
	idx.mu.Lock()
	bodies := append([][]byte(nil), idx.bodies...)
	idx.failReports = 2 // both attempts of the next report fail
	idx.mu.Unlock()
	got, _, _ := idx.snapshot()
	if len(bodies) != 2 || !bytes.Equal(bodies[0], bodies[1]) || len(got) != 1 || !bytes.Equal(got[0].Body, bodies[0]) {
		t.Fatalf("retry did not resend the identical signed bytes: %d bodies, %d reports", len(bodies), len(got))
	}
	if outs := s.audit.outcomes(); len(outs) != 1 || outs[0].Status != StatusAccepted || outs[0].Attempts != 2 {
		t.Fatalf("retried report outcomes %+v", outs)
	}

	r = s.mustStart(t, idx.srv.URL)
	r.Enqueue(holdRecord(t)) // sequence 2: dropped
	r.Enqueue(holdRecord(t)) // sequence 3: delivered
	closeReporter(t, r)
	got, rejects, _ := idx.snapshot()
	if len(got) != 2 || len(rejects) != 0 || got[1].Verified.Report.Sequence != 3 {
		t.Fatalf("reports %d, rejects %v", len(got), rejects)
	}
	idx.mu.Lock()
	dropped := idx.bodies[2:4]
	idx.mu.Unlock()
	if !bytes.Equal(dropped[0], dropped[1]) {
		t.Fatal("the dropped report's retry changed its bytes")
	}
	var drops []audit.ReportOutcome
	for _, o := range s.audit.outcomes() {
		if o.Status == StatusDropped {
			drops = append(drops, o)
		}
	}
	if len(drops) != 1 || drops[0].Kind != report.KindHold || drops[0].Sequence != 2 || drops[0].Attempts != 2 ||
		drops[0].Problem != "http-503" {
		t.Fatalf("drop outcomes %+v", drops)
	}
	if seq, _ := r.o.Sequences.Last(CounterKey{ChainID: chainID, Vault: vaultAddr, GrantID: pairing.BuyGrant, Operator: r.o.Operator}); seq != 3 {
		t.Fatalf("stored sequence %d", seq)
	}
}

// A final authorization rejection (AnswerFinal) is audited once and not resubmitted before every later report. Only a report
// rejected as reporter-not-authorized resubmits an acknowledged authorization; other report rejections do not.
func TestRejectedAuthorizationIsNotResubmitted(t *testing.T) {
	type counts struct{ auths, reports int }
	serve := func(authCode, reportCode string) (*httptest.Server, func() counts) {
		var mu sync.Mutex
		var c counts
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			defer mu.Unlock()
			code := reportCode
			if r.URL.Path == AuthorizationsPath {
				c.auths++
				code = authCode
			} else {
				c.reports++
			}
			if code == "accepted" {
				respond(w, http.StatusOK, "accepted", "accepted")
				return
			}
			respond(w, http.StatusBadRequest, "rejected", code)
		}))
		t.Cleanup(srv.Close)
		return srv, func() counts { mu.Lock(); defer mu.Unlock(); return c }
	}
	for _, code := range []string{"stale-nonce", "operator-mismatch", "authorization-expired"} {
		t.Run(code, func(t *testing.T) {
			srv, got := serve(code, "accepted")
			s := newSetup(t)
			s.auths = s.auths[:1]
			r := s.mustStart(t, srv.URL)
			for range 3 {
				r.Enqueue(holdRecord(t))
			}
			closeReporter(t, r)
			if c := got(); c.auths != 1 || c.reports != 0 {
				t.Fatalf("authorization posts %d, report posts %d", c.auths, c.reports)
			}
			outs := s.audit.outcomes()
			if len(outs) != 1 || outs[0].Kind != "authorization" || outs[0].Status != StatusRejected || outs[0].Code != code ||
				outs[0].Effect != EffectGrantNotReported || outs[0].Action != ActionSignNewAuthorization {
				t.Fatalf("outcomes %+v", outs)
			}
			// A restart submits it again, once.
			r = s.mustStart(t, srv.URL)
			r.Enqueue(holdRecord(t))
			r.Enqueue(holdRecord(t))
			closeReporter(t, r)
			if c := got(); c.auths != 2 || c.reports != 0 {
				t.Fatalf("after restart: authorization posts %d, report posts %d", c.auths, c.reports)
			}
		})
	}
	t.Run("other report rejections", func(t *testing.T) {
		srv, got := serve("accepted", "sequence-not-increasing")
		s := newSetup(t)
		s.auths = s.auths[:1]
		r := s.mustStart(t, srv.URL)
		for range 3 {
			r.Enqueue(holdRecord(t))
		}
		closeReporter(t, r)
		if c := got(); c.auths != 1 || c.reports != 3 {
			t.Fatalf("authorization posts %d, report posts %d", c.auths, c.reports)
		}
	})
}
