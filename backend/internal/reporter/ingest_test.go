package reporter

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type scripted struct {
	mu     sync.Mutex
	steps  []func(w http.ResponseWriter)
	bodies [][]byte
	paths  []string
}

func (s *scripted) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	s.bodies = append(s.bodies, b)
	s.paths = append(s.paths, r.URL.Path)
	i := len(s.bodies) - 1
	s.mu.Unlock()
	if i < len(s.steps) {
		s.steps[i](w)
		return
	}
	respond(w, http.StatusOK, "accepted", "accepted")
}

func raw(status int, body string) func(w http.ResponseWriter) {
	return func(w http.ResponseWriter) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
}

func fastClient(t *testing.T, url string) *Client {
	t.Helper()
	c, err := NewClient(url, ClientOptions{Timeout: 200 * time.Millisecond, Attempts: 3, Backoff: time.Millisecond, MaxRetryAfter: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestIngestRetriesTheSameBytes(t *testing.T) {
	s := &scripted{steps: []func(http.ResponseWriter){
		func(w http.ResponseWriter) { respond(w, http.StatusServiceUnavailable, "retry", "unavailable") },
		raw(http.StatusBadGateway, "<html>proxy error</html>"),
	}}
	srv := httptest.NewServer(s)
	defer srv.Close()
	body := []byte(`{"x":1}`)
	out := fastClient(t, srv.URL+"/prefix/").PostReport(context.Background(), body)
	if out.Status != StatusAccepted || out.Attempts != 3 {
		t.Fatalf("outcome %+v", out)
	}
	for i, b := range s.bodies {
		if !bytes.Equal(b, body) || s.paths[i] != "/prefix"+ReportsPath {
			t.Fatalf("attempt %d sent %q to %s", i, b, s.paths[i])
		}
	}
}

func TestIngestOutcomes(t *testing.T) {
	cases := map[string]struct {
		steps    []func(http.ResponseWriter)
		status   string
		code     string
		attempts int
		problem  string
	}{
		"duplicate": {
			steps:  []func(http.ResponseWriter){func(w http.ResponseWriter) { respond(w, 200, "accepted", "duplicate") }},
			status: StatusAccepted, code: "duplicate", attempts: 1,
		},
		"rejected is final": {
			steps:  []func(http.ResponseWriter){func(w http.ResponseWriter) { respond(w, 400, "rejected", "sequence-not-increasing") }},
			status: StatusRejected, code: "sequence-not-increasing", attempts: 1,
		},
		"404 without body is not resent and keeps its status": {
			steps:  []func(http.ResponseWriter){raw(404, "not found")},
			status: StatusRejected, attempts: 1, problem: "http-404",
		},
		"keeps failing": {
			steps:  []func(http.ResponseWriter){raw(500, ""), raw(500, ""), raw(500, "")},
			status: StatusFailed, attempts: 3, problem: ProblemBadResponse,
		},
		"retry after too long": {
			steps:  []func(http.ResponseWriter){raw(429, `{"schemaVersion":"1","status":"retry","code":"rate-limited","retryAfterSeconds":60}`)},
			status: StatusFailed, code: "rate-limited", attempts: 1, problem: ProblemRetryAfterLong,
		},
		"retry after honored": {
			steps:  []func(http.ResponseWriter){raw(429, `{"schemaVersion":"1","status":"retry","code":"rate-limited","retryAfterSeconds":1}`)},
			status: StatusAccepted, code: "accepted", attempts: 2,
		},
		"response with unknown member": {
			steps:  []func(http.ResponseWriter){raw(200, `{"schemaVersion":"1","status":"accepted","code":"accepted","echo":"x"}`)},
			status: StatusAccepted, code: "accepted", attempts: 2,
		},
		"redirect not followed": {
			steps: []func(http.ResponseWriter){func(w http.ResponseWriter) {
				w.Header().Set("Location", "https://elsewhere.example.invalid/")
				w.WriteHeader(http.StatusTemporaryRedirect)
			}, raw(307, ""), raw(307, "")},
			status: StatusFailed, attempts: 3, problem: ProblemBadResponse,
		},
	}
	for name, c := range cases {
		s := &scripted{steps: c.steps}
		srv := httptest.NewServer(s)
		out := fastClient(t, srv.URL).PostAuthorization(context.Background(), []byte(`{}`))
		srv.Close()
		if out.Status != c.status || out.Code != c.code || out.Attempts != c.attempts || out.Problem != c.problem {
			t.Errorf("%s: %+v", name, out)
		}
		if len(s.paths) > 0 && s.paths[0] != AuthorizationsPath {
			t.Errorf("%s: path %s", name, s.paths[0])
		}
	}
}

func TestIngestTimeoutAndUnreachable(t *testing.T) {
	block := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-block:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(block)
	start := time.Now()
	out := fastClient(t, srv.URL).PostReport(context.Background(), []byte(`{}`))
	if out.Status != StatusFailed || out.Problem != ProblemTimeout || out.Attempts != 3 {
		t.Fatalf("timeout outcome %+v", out)
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("bounded retries took %s", d)
	}

	dead := httptest.NewServer(http.NotFoundHandler())
	url := dead.URL
	dead.Close()
	out = fastClient(t, url).PostReport(context.Background(), []byte(`{}`))
	if out.Status != StatusFailed || out.Problem != ProblemUnreachable {
		t.Fatalf("unreachable outcome %+v", out)
	}
	if strings.Contains(fmt.Sprintf("%+v", out), strings.TrimPrefix(url, "http://")) {
		t.Fatal("outcome carries the indexer address")
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if out := fastClient(t, srv.URL).PostReport(ctx, []byte(`{}`)); out.Problem != ProblemCanceled {
		t.Fatalf("canceled outcome %+v", out)
	}
}

func TestNewClientChecksURL(t *testing.T) {
	for _, u := range []string{"http://10.0.0.1:8081", "ftp://localhost", "https://u:p@indexer.example.invalid"} {
		if _, err := NewClient(u, ClientOptions{}); err == nil {
			t.Errorf("%s accepted", u)
		}
	}
}
