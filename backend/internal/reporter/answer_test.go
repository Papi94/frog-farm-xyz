package reporter

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
)

// occurrences counts the outcomes the records stand for: each record and its Repeats.
func occurrences(outs []audit.ReportOutcome) int {
	n := 0
	for _, o := range outs {
		n += 1 + int(o.Repeats)
	}
	return n
}

type classifyCase struct {
	name       string
	httpStatus int
	body       string // empty: a bodyless reply
	want       Answer
}

// classifyCases holds every code the authorization response schema allows with status rejected, plus answers the
// schema does not define, each with the class the reporter must give it.
var classifyCases = []classifyCase{
	{"stale-nonce", 409, rejectedBody("stale-nonce"), AnswerFinal},
	{"operator-mismatch", 403, rejectedBody("operator-mismatch"), AnswerFinal},
	{"authorization-expired", 403, rejectedBody("authorization-expired"), AnswerFinal},
	{"unknown-vault", 404, rejectedBody("unknown-vault"), AnswerNone},
	{"unsupported-chain", 400, rejectedBody("unsupported-chain"), AnswerMisconfigured},
	{"malformed", 400, rejectedBody("malformed"), AnswerMisconfigured},
	{"payload-too-large", 413, rejectedBody("payload-too-large"), AnswerMisconfigured},
	// The farmhand verified the signature with the indexer's own check before sending it, so these mean the bytes
	// changed on the way or the indexer verifies differently; a new signature would fail the same way.
	{"signer-mismatch", 403, rejectedBody("signer-mismatch"), AnswerMisconfigured},
	{"bad-signature", 403, rejectedBody("bad-signature"), AnswerMisconfigured},
	// Not defined for authorizations: the conservative default.
	{"grant-revoked", 403, rejectedBody("grant-revoked"), AnswerMisconfigured},
	{"some-future-code", 400, rejectedBody("some-future-code"), AnswerMisconfigured},
	{"rate-limited as rejected", 400, rejectedBody("rate-limited"), AnswerMisconfigured},
	// A 4xx without a valid indexer body: a wrong URL path, a proxy, or another service.
	{"bodyless 404", 404, "", AnswerMisconfigured},
	{"bodyless 401", 401, "", AnswerMisconfigured},
	{"bodyless 403", 403, "", AnswerMisconfigured},
	{"404 with a body from another service", 404, `{"error":"not found"}`, AnswerMisconfigured},
	{"accepted", 200, `{"schemaVersion":"1","status":"accepted","code":"accepted"}`, AnswerAccepted},
	{"duplicate", 200, `{"schemaVersion":"1","status":"accepted","code":"duplicate"}`, AnswerAccepted},
	{"unavailable", 503, `{"schemaVersion":"1","status":"retry","code":"unavailable"}`, AnswerNone},
	{"bodyless 500", 500, "", AnswerNone},
}

func rejectedBody(code string) string {
	return `{"schemaVersion":"1","status":"rejected","code":"` + code + `"}`
}

// Each answer gets the class its meaning calls for: only a rejection a new signature fixes (stale-nonce,
// operator-mismatch, authorization-expired) is final; unknown-vault, from an indexer still catching up, counts as no
// answer; and every other refusal, including bad-signature and signer-mismatch for bytes the farmhand verified itself,
// a bodyless 4xx, and any code the authorization endpoint does not define, is a configuration problem.
func TestClassifyAuthorization(t *testing.T) {
	for _, c := range classifyCases {
		t.Run(c.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if c.body != "" {
					w.Header().Set("Content-Type", "application/json")
				}
				w.WriteHeader(c.httpStatus)
				_, _ = w.Write([]byte(c.body))
			}))
			defer srv.Close()
			out := fastClient(t, srv.URL).PostAuthorization(context.Background(), []byte(`{}`))
			if got := ClassifyAuthorization(out); got != c.want {
				t.Fatalf("outcome %+v: class %d, want %d", out, got, c.want)
			}
		})
	}
	for _, o := range []Outcome{{Status: StatusFailed, Problem: ProblemTimeout}, {Status: StatusFailed, Problem: ProblemCanceled}} {
		if got := ClassifyAuthorization(o); got != AnswerNone {
			t.Errorf("%+v: class %d", o, got)
		}
	}
}

// Every code the authorization response schema allows with status rejected has an explicit case in
// classifyRejection, not the conservative default, and a case in the table above, so a code added to the schema must
// be classified on purpose.
func TestClassifyAuthorizationCoversSchemaCodes(t *testing.T) {
	b, err := os.ReadFile("../../../schemas/reports/envelopes/authorization-response.v1.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var s struct {
		Properties struct {
			Code struct {
				Enum []string `json:"enum"`
			} `json:"code"`
		} `json:"properties"`
	}
	if err := json.Unmarshal(b, &s); err != nil {
		t.Fatal(err)
	}
	if len(s.Properties.Code.Enum) == 0 {
		t.Fatal("no codes in the schema")
	}
	notRejected := []string{"accepted", "duplicate", "rate-limited", "unavailable"}
	for _, code := range s.Properties.Code.Enum {
		if slices.Contains(notRejected, code) {
			continue
		}
		if _, known := classifyRejection(code); !known {
			t.Errorf("rejection code %q falls through to the default case of classifyRejection", code)
		}
		if !slices.ContainsFunc(classifyCases, func(c classifyCase) bool { return c.body == rejectedBody(code) }) {
			t.Errorf("rejection code %q has no classification case", code)
		}
	}
	// The default case reports itself, so the check above can catch a fall-through.
	if a, known := classifyRejection("some-future-code"); known || a != AnswerMisconfigured {
		t.Errorf("default case: %d, known %v", a, known)
	}
}

// answerServer answers every authorization with the given reply and accepts every report. It counts both.
func answerServer(t *testing.T, httpStatus int, body string) (*httptest.Server, func() (auths, reports int)) {
	t.Helper()
	var mu sync.Mutex
	var a, r int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		mu.Lock()
		if req.URL.Path == AuthorizationsPath {
			a++
		} else {
			r++
		}
		mu.Unlock()
		if req.URL.Path != AuthorizationsPath {
			respond(w, http.StatusOK, "accepted", "accepted")
			return
		}
		if body != "" {
			w.Header().Set("Content-Type", "application/json")
		}
		w.WriteHeader(httpStatus)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv, func() (int, int) { mu.Lock(); defer mu.Unlock(); return a, r }
}

// A revocation the indexer did not store is handled by class. A final rejection is posted once per run, logged at
// error level with advice to sign a new revocation, and audited with sign-new-revocation-and-restart. A refusal a new
// signature cannot fix is posted at startup and before each tick, logged at error level with advice to fix the
// configuration and never to sign again, and audited with fix-indexer-configuration; with the clock standing still,
// the repeats are counted, not written, and the last one is written at shutdown with the count of the others
// (Repeats). unknown-vault is retried like no answer, at warn level, with no effect or action, and every attempt is
// written. In every case but the last the old reporter is reported as still authorized.
func TestRevocationAnswersAreHandledByClass(t *testing.T) {
	for _, c := range []struct {
		name       string
		httpStatus int
		body       string
		posts      int // over startup and 3 ticks
		action     string
		logWant    []string
		logNotWant []string
	}{
		{"stale-nonce", 409, rejectedBody("stale-nonce"), 1, ActionSignNewRevocation,
			[]string{"level=ERROR", "REJECTED", "STILL AUTHORIZED", "--nonce", "not retried during this run",
				"submitted once at each startup"}, []string{"fix the indexer configuration"}},
		{"operator-mismatch", 403, rejectedBody("operator-mismatch"), 1, ActionSignNewRevocation,
			[]string{"level=ERROR", "REJECTED", "STILL AUTHORIZED", "signed by the grant's current on-chain operator"},
			[]string{"fix the indexer configuration", "operator key", "signer-mismatch"}},
		{"signer-mismatch", 403, rejectedBody("signer-mismatch"), 4, ActionFixIndexerConfiguration,
			[]string{"level=ERROR", "NOT STORED", "STILL AUTHORIZED", "Do not sign a new revocation",
				"the request was altered on the way or the indexer verifies differently (check the indexer version and any proxy)",
				"submitted again before each tick"}, []string{"--nonce", "REJECTED", "restart", "operator key", "on-chain operator"}},
		{"bad-signature", 403, rejectedBody("bad-signature"), 4, ActionFixIndexerConfiguration,
			[]string{"level=ERROR", "NOT STORED", "STILL AUTHORIZED", "Do not sign a new revocation",
				"the request was altered on the way or the indexer verifies differently"},
			[]string{"--nonce", "REJECTED", "restart", "operator key", "on-chain operator"}},
		{"unsupported-chain", 400, rejectedBody("unsupported-chain"), 4, ActionFixIndexerConfiguration,
			[]string{"level=ERROR", "NOT STORED", "STILL AUTHORIZED", "Do not sign a new revocation", "fix the indexer configuration",
				"submitted again before each tick"}, []string{"--nonce", "REJECTED", "restart"}},
		{"bodyless 404", 404, "", 4, ActionFixIndexerConfiguration,
			[]string{"level=ERROR", "NOT STORED", "fix the indexer configuration", "problem=http-404"}, []string{"--nonce", "REJECTED"}},
		{"unknown code", 400, rejectedBody("some-future-code"), 4, ActionFixIndexerConfiguration,
			[]string{"level=ERROR", "NOT STORED", "code=some-future-code"}, []string{"--nonce", "REJECTED"}},
		{"unknown-vault", 404, rejectedBody("unknown-vault"), 4, "",
			[]string{"level=WARN", "code=unknown-vault"}, []string{"level=ERROR", "--nonce", "STILL AUTHORIZED", "NOT STORED"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			srv, count := answerServer(t, c.httpStatus, c.body)
			s := newSetup(t)
			s.auths = []SignedAuthorization{signAuth(t, s.operator, 1, [20]byte{}, 2, 0)}
			var logs syncBuffer
			s.logger = slog.New(slog.NewTextHandler(&logs, nil))
			r := s.mustStart(t, srv.URL)
			for range 3 {
				r.Enqueue(holdRecord(t))
			}
			closeReporter(t, r)
			if a, _ := count(); a != c.posts {
				t.Fatalf("revocation posted %d times, want %d", a, c.posts)
			}
			outs := s.audit.outcomes()
			records := c.posts
			if c.action == ActionFixIndexerConfiguration {
				records = 2 // the first, and the last carrying the repeats between
			}
			if len(outs) != records || occurrences(outs) != c.posts {
				t.Fatalf("outcomes %+v", outs)
			}
			effect := EffectReporterStillAuthorized
			if c.action == "" {
				effect = ""
			}
			for _, o := range outs {
				if o.Kind != "revocation" || o.Status != StatusRejected || o.Nonce != 2 || o.Effect != effect || o.Action != c.action {
					t.Fatalf("outcome %+v", o)
				}
			}
			l := logs.String()
			for _, w := range c.logWant {
				if !strings.Contains(l, w) {
					t.Errorf("log lacks %q:\n%s", w, l)
				}
			}
			for _, w := range c.logNotWant {
				if strings.Contains(l, w) {
					t.Errorf("log holds %q:\n%s", w, l)
				}
			}
			if strings.Contains(l, strings.TrimPrefix(srv.URL, "http://")) {
				t.Error("log carries the indexer address")
			}
		})
	}
}

// An authorization the indexer did not store is handled by class too. A final rejection is posted once and audited
// with sign-new-authorization-and-restart, and the grant is not reported. A refusal a new signature cannot fix is
// retried before each report, logged at error level, and audited with fix-indexer-configuration, never advising a new
// signature; repeats are counted as for revocations. unknown-vault is retried with no action. Neither of the last two
// stops the grant for the run.
func TestAuthorizationAnswersAreHandledByClass(t *testing.T) {
	for _, c := range []struct {
		name       string
		httpStatus int
		body       string
		posts      int // over 3 ticks
		action     string
		logWant    []string
		logNotWant []string
	}{
		{"stale-nonce", 409, rejectedBody("stale-nonce"), 1, ActionSignNewAuthorization,
			[]string{"level=WARN", "REJECTED", "--nonce", "not retried during this run", "submitted once at each startup"},
			[]string{"level=ERROR", "fix the indexer configuration"}},
		{"unsupported-chain", 400, rejectedBody("unsupported-chain"), 3, ActionFixIndexerConfiguration,
			[]string{"level=ERROR", "NOT STORED", "Do not sign a new authorization", "submitted again before each report"},
			[]string{"--nonce", "REJECTED", "restart"}},
		{"authorization-expired", 403, rejectedBody("authorization-expired"), 1, ActionSignNewAuthorization,
			[]string{"level=WARN", "REJECTED", "for authorization-expired, with a later expiry"},
			[]string{"level=ERROR", "fix the indexer configuration", "operator key"}},
		{"signer-mismatch", 403, rejectedBody("signer-mismatch"), 3, ActionFixIndexerConfiguration,
			[]string{"level=ERROR", "NOT STORED", "Do not sign a new authorization",
				"the request was altered on the way or the indexer verifies differently (check the indexer version and any proxy)"},
			[]string{"--nonce", "REJECTED", "restart", "operator key", "on-chain operator"}},
		{"bad-signature", 403, rejectedBody("bad-signature"), 3, ActionFixIndexerConfiguration,
			[]string{"level=ERROR", "NOT STORED", "Do not sign a new authorization",
				"the request was altered on the way or the indexer verifies differently"},
			[]string{"--nonce", "REJECTED", "restart", "operator key", "on-chain operator"}},
		{"bodyless 404", 404, "", 3, ActionFixIndexerConfiguration,
			[]string{"level=ERROR", "NOT STORED", "problem=http-404"}, []string{"--nonce", "REJECTED"}},
		{"unknown-vault", 404, rejectedBody("unknown-vault"), 3, "",
			[]string{"code=unknown-vault"}, []string{"level=ERROR", "--nonce", "REJECTED", "NOT STORED"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			srv, count := answerServer(t, c.httpStatus, c.body)
			s := newSetup(t)
			s.auths = s.auths[:1]
			var logs syncBuffer
			s.logger = slog.New(slog.NewTextHandler(&logs, nil))
			r := s.mustStart(t, srv.URL)
			for range 3 {
				r.Enqueue(holdRecord(t))
			}
			closeReporter(t, r)
			if a, rep := count(); a != c.posts || rep != 0 {
				t.Fatalf("authorization posts %d (want %d), report posts %d", a, c.posts, rep)
			}
			effect := EffectGrantNotReported
			if c.action == "" {
				effect = ""
			}
			var auths []audit.ReportOutcome
			for _, o := range s.audit.outcomes() {
				if o.Kind != "authorization" {
					continue
				}
				auths = append(auths, o)
				if o.Status != StatusRejected || o.Effect != effect || o.Action != c.action {
					t.Fatalf("outcome %+v", o)
				}
			}
			records := c.posts
			if c.action == ActionFixIndexerConfiguration {
				records = 2
			}
			if len(auths) != records || occurrences(auths) != c.posts {
				t.Fatalf("authorization outcomes %d: %+v", len(auths), s.audit.outcomes())
			}
			l := logs.String()
			for _, w := range c.logWant {
				if !strings.Contains(l, w) {
					t.Errorf("log lacks %q:\n%s", w, l)
				}
			}
			for _, w := range c.logNotWant {
				if strings.Contains(l, w) {
					t.Errorf("log holds %q:\n%s", w, l)
				}
			}
		})
	}
}
