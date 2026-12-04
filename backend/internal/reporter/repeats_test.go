package reporter

import (
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
)

// reply is one scripted answer to an authorization or revocation post, given when the reporter's clock reads at
// (an offset from now).
type reply struct {
	at         time.Duration
	httpStatus int
	body       string // empty: a bodyless reply
}

func misconfigured(at time.Duration, code string) reply { return reply{at, 400, rejectedBody(code)} }

// scriptedIndexer answers the i-th authorization post with script[i] (the last entry repeats) after moving the
// reporter's clock to that entry's time, so each outcome is recorded at a known time without racing the worker. It
// accepts every report.
func scriptedIndexer(t *testing.T, s *setup, script []reply) func() int {
	t.Helper()
	var offset atomic.Int64
	s.now = func() time.Time { return now.Add(time.Duration(offset.Load())) }
	var mu sync.Mutex
	posts := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != AuthorizationsPath {
			respond(w, http.StatusOK, "accepted", "accepted")
			return
		}
		mu.Lock()
		rp := script[min(posts, len(script)-1)]
		posts++
		mu.Unlock()
		offset.Store(int64(rp.at))
		if rp.body != "" {
			w.Header().Set("Content-Type", "application/json")
		}
		w.WriteHeader(rp.httpStatus)
		_, _ = w.Write([]byte(rp.body))
	}))
	t.Cleanup(srv.Close)
	s.ingestURL = srv.URL
	return func() int { mu.Lock(); defer mu.Unlock(); return posts }
}

// runRevocation starts a reporter whose file only revokes grant 1, enqueues ticks holds, and closes it. It returns the
// audit records and the log.
func runRevocation(t *testing.T, s *setup, ticks int) ([]audit.Record, string) {
	t.Helper()
	s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, [20]byte{}, 2, 0)}
	var logs syncBuffer
	s.logger = slog.New(slog.NewTextHandler(&logs, nil))
	r := s.mustStart(t, s.ingestURL)
	for range ticks {
		r.Enqueue(holdRecord(t))
	}
	closeReporter(t, r)
	s.audit.mu.Lock()
	defer s.audit.mu.Unlock()
	return append([]audit.Record(nil), s.audit.recs...), logs.String()
}

type wantRecord struct {
	at      time.Duration
	code    string
	problem string
	repeats int64
}

func checkRecords(t *testing.T, recs []audit.Record, want []wantRecord) {
	t.Helper()
	var got []wantRecord
	for _, rec := range recs {
		got = append(got, wantRecord{rec.Time.Sub(now), rec.Report.Code, rec.Report.Problem, rec.Report.Repeats})
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("records (time offset, code, problem, repeats)\n got %v\nwant %v", got, want)
	}
}

// While an indexer stays misconfigured, a revocation is still submitted before every tick, but its error line and
// audit record are written at most once per RepeatWindow. The first occurrence is written in full; identical
// occurrences within the window of the last written record are counted; the first one at or after the window is
// written with the count; and at shutdown the last counted one is written with its own time and the count before it.
// No occurrence is lost: records plus their Repeats equal the posts.
func TestRepeatedConfigurationErrorIsCounted(t *testing.T) {
	s := newSetup(t)
	posts := scriptedIndexer(t, s, []reply{
		misconfigured(0, "unsupported-chain"),                          // startup: written
		misconfigured(time.Minute, "unsupported-chain"),                // counted
		misconfigured(RepeatWindow-time.Second, "unsupported-chain"),   // counted: still inside the window
		misconfigured(RepeatWindow, "unsupported-chain"),               // written with Repeats 2; the window restarts
		misconfigured(RepeatWindow+time.Minute, "unsupported-chain"),   // counted
		misconfigured(RepeatWindow+2*time.Minute, "unsupported-chain"), // counted, then written at shutdown
	})
	recs, logs := runRevocation(t, s, 5)
	if posts() != 6 {
		t.Fatalf("revocation posted %d times; the repeat window must not slow delivery", posts())
	}
	checkRecords(t, recs, []wantRecord{
		{0, "unsupported-chain", "", 0},
		{RepeatWindow, "unsupported-chain", "", 2},
		{RepeatWindow + 2*time.Minute, "unsupported-chain", "", 1},
	})
	for _, rec := range recs {
		o := rec.Report
		if o.Kind != "revocation" || o.GrantID != "1" || o.Nonce != 2 || o.Status != StatusRejected ||
			o.Effect != EffectReporterStillAuthorized || o.Action != ActionFixIndexerConfiguration || o.Attempts != 1 {
			t.Fatalf("record %+v", o)
		}
	}
	if n := strings.Count(logs, "level=ERROR"); n != 3 {
		t.Fatalf("%d error lines, want one per record:\n%s", n, logs)
	}
	for _, want := range []string{"repeats=2", "repeats=1", "at most once every 10 minutes"} {
		if !strings.Contains(logs, want) {
			t.Fatalf("log lacks %q:\n%s", want, logs)
		}
	}
}

// A change in the outcome is recorded at once, whatever the window: another code, the same code with another
// transport problem, and an acceptance. Before the new outcome, the last counted occurrence of the old one is written
// with its count, so the repeats are never folded into a record of a different outcome. An acceptance writes nothing
// of its own, as before.
func TestChangedOutcomeIsRecordedAtOnce(t *testing.T) {
	s := newSetup(t)
	posts := scriptedIndexer(t, s, []reply{
		misconfigured(0, "unsupported-chain"),
		misconfigured(time.Minute, "unsupported-chain"),
		misconfigured(2*time.Minute, "unsupported-chain"),
		misconfigured(3*time.Minute, "signer-mismatch"),
		misconfigured(4*time.Minute, "signer-mismatch"),
		{5 * time.Minute, 404, ""},
		{6 * time.Minute, 401, ""},
		{7 * time.Minute, 401, ""},
		{8 * time.Minute, 200, `{"schemaVersion":"1","status":"accepted","code":"accepted"}`},
	})
	recs, logs := runRevocation(t, s, 10)
	if posts() != 9 {
		t.Fatalf("revocation posted %d times; it must stop once accepted", posts())
	}
	checkRecords(t, recs, []wantRecord{
		{0, "unsupported-chain", "", 0},
		{2 * time.Minute, "unsupported-chain", "", 1},
		{3 * time.Minute, "signer-mismatch", "", 0},
		{4 * time.Minute, "signer-mismatch", "", 0},
		{5 * time.Minute, "", "http-404", 0},
		{6 * time.Minute, "", "http-401", 0},
		{7 * time.Minute, "", "http-401", 0},
	})
	if n := strings.Count(logs, "level=ERROR"); n != 7 {
		t.Fatalf("%d error lines:\n%s", n, logs)
	}
	if !strings.Contains(logs, "reporter revocation acknowledged") {
		t.Fatalf("no acknowledgement:\n%s", logs)
	}
}

// Shutdown writes the counted repeats of every slot, and a final rejection after a configuration error is recorded at
// once with its own action. Only configuration errors are counted: answers without one (unknown-vault, 5xx) are
// written every time, as before.
func TestRepeatsFlushedAtShutdownAndOnlyForConfigurationErrors(t *testing.T) {
	t.Run("shutdown", func(t *testing.T) {
		s := newSetup(t)
		scriptedIndexer(t, s, []reply{misconfigured(0, "malformed")})
		recs, _ := runRevocation(t, s, 3)
		checkRecords(t, recs, []wantRecord{{0, "malformed", "", 0}, {0, "malformed", "", 2}})
	})
	t.Run("final rejection after a configuration error", func(t *testing.T) {
		s := newSetup(t)
		scriptedIndexer(t, s, []reply{
			misconfigured(0, "unsupported-chain"), misconfigured(time.Minute, "unsupported-chain"),
			{2 * time.Minute, 409, rejectedBody("stale-nonce")},
		})
		recs, logs := runRevocation(t, s, 4)
		checkRecords(t, recs, []wantRecord{
			{0, "unsupported-chain", "", 0}, {time.Minute, "unsupported-chain", "", 0}, {2 * time.Minute, "stale-nonce", "", 0},
		})
		if last := recs[2].Report; last.Action != ActionSignNewRevocation || !strings.Contains(logs, "REJECTED") {
			t.Fatalf("final rejection %+v", last)
		}
	})
	t.Run("no answer is not counted", func(t *testing.T) {
		s := newSetup(t)
		scriptedIndexer(t, s, []reply{{0, 404, rejectedBody("unknown-vault")}})
		recs, _ := runRevocation(t, s, 3)
		checkRecords(t, recs, []wantRecord{
			{0, "unknown-vault", "", 0}, {0, "unknown-vault", "", 0}, {0, "unknown-vault", "", 0}, {0, "unknown-vault", "", 0},
		})
	})
}

// An authorization refused for a configuration reason is counted the same way, by grant, while the report-level
// records are unchanged: every report skipped for want of an acknowledged authorization is still audited.
func TestRepeatedAuthorizationConfigurationErrorIsCounted(t *testing.T) {
	s := newSetup(t)
	posts := scriptedIndexer(t, s, []reply{misconfigured(0, "unsupported-chain")})
	repAddr := crypto.PubkeyToAddress(s.reporter.PublicKey)
	exp := uint64(now.Add(time.Hour).Unix())
	s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, repAddr, 1, exp)}
	r := s.mustStart(t, s.ingestURL)
	for range 4 {
		r.Enqueue(holdRecord(t))
	}
	closeReporter(t, r)
	if posts() != 4 {
		t.Fatalf("authorization posted %d times", posts())
	}
	var auths []audit.ReportOutcome
	skips := 0
	for _, o := range s.audit.outcomes() {
		switch {
		case o.Kind == "authorization":
			auths = append(auths, o)
		case o.Code == SkipAuthorizationPending:
			skips++
		}
	}
	if len(auths) != 2 || auths[0].Repeats != 0 || auths[1].Repeats != 2 || occurrences(auths) != 4 ||
		auths[1].Action != ActionFixIndexerConfiguration || skips != 4 {
		t.Fatalf("authorization records %+v, skips %d", auths, skips)
	}
}

// The window the messages announce is RepeatWindow.
func TestRepeatWindowMatchesMessages(t *testing.T) {
	want := fmt.Sprintf("at most once every %d minutes", int(RepeatWindow/time.Minute))
	for _, m := range []string{RevocationMisconfiguredMessage, AuthorizationMisconfiguredMessage} {
		if !strings.Contains(m, want) {
			t.Errorf("message lacks %q: %s", want, m)
		}
	}
}

// A revocation the farmhand cannot encode never reaches the indexer, so it is not in effect. It is not dropped
// silently: it is logged at error level and audited as leaving the old reporter authorized, with the action to sign a
// new revocation. Encoding fails the same way every time, so it is not retried during the run, and each restart tries
// it once more. The encode failure comes through the authorization file, an existing seam: New does not re-verify
// requests, and a signature longer than the ingest size limit makes MarshalRequest fail.
func TestUnencodableRevocationIsNotSilent(t *testing.T) {
	s := newSetup(t)
	posts := scriptedIndexer(t, s, []reply{{0, 200, `{"schemaVersion":"1","status":"accepted","code":"accepted"}`}})
	bad := signAuth(t, s.operator, 1, [20]byte{}, 2, 0)
	bad.Request.Signature = "0x" + strings.Repeat("ab", 9000)
	if _, err := MarshalRequest(bad.Request); err == nil {
		t.Fatal("the request must fail to encode")
	}
	for run := 1; run <= 2; run++ {
		s.auths = []SignedAuthorization{bad}
		s.audit = &memAudit{}
		var logs syncBuffer
		s.logger = slog.New(slog.NewTextHandler(&logs, nil))
		r := s.mustStart(t, s.ingestURL)
		for range 3 {
			r.Enqueue(holdRecord(t))
		}
		closeReporter(t, r)
		if posts() != 0 {
			t.Fatalf("run %d: %d posts", run, posts())
		}
		outs := s.audit.outcomes()
		if len(outs) != 1 || outs[0].Kind != "revocation" || outs[0].GrantID != "1" || outs[0].Nonce != 2 ||
			outs[0].Status != StatusFailed || outs[0].Code != FailEncode || outs[0].Effect != EffectReporterStillAuthorized ||
			outs[0].Action != ActionSignNewRevocation {
			t.Fatalf("run %d: outcomes %+v", run, outs)
		}
		l := logs.String()
		for _, want := range []string{"level=ERROR", "NOT SENT", "STILL AUTHORIZED", "--revoke", "not retried during this run",
			"tried once at each startup", "code=encode", "effect=" + EffectReporterStillAuthorized,
			"action=" + ActionSignNewRevocation} {
			if !strings.Contains(l, want) {
				t.Fatalf("run %d: log lacks %q:\n%s", run, want, l)
			}
		}
		if strings.Contains(l, "REJECTED") || strings.Contains(l, "abab") {
			t.Fatalf("run %d: log claims an indexer rejection or carries the request:\n%s", run, l)
		}
	}
}
