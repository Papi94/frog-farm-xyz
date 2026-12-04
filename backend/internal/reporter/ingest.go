package reporter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// Ingest endpoint paths, appended to INDEXER_INGEST_URL (design.md, "Keeping the backend's address private").
const (
	ReportsPath        = "/v1/ingest/reports"
	AuthorizationsPath = "/v1/ingest/authorizations"
)

// Outcome statuses.
const (
	StatusAccepted = "accepted" // stored, or an identical earlier submission was (code duplicate)
	StatusRejected = "rejected" // a rejection or another 4xx, not resent at once; see ClassifyAuthorization
	StatusFailed   = "failed"   // the indexer was unreachable, slow, or kept asking to retry
)

// Transport problem categories. Outcomes carry only these, never error text, which could quote the indexer URL.
const (
	ProblemTimeout        = "timeout"
	ProblemUnreachable    = "unreachable"
	ProblemCanceled       = "canceled"
	ProblemBadResponse    = "bad-response"
	ProblemRetryAfterLong = "retry-after-too-long"
)

const maxResponseBytes = 4096

// ClientOptions bounds ingest requests. Zero values take the defaults.
type ClientOptions struct {
	// Timeout bounds one attempt, including reading the response. Default 5s.
	Timeout time.Duration
	// Attempts bounds tries per request, the first included. Default 3.
	Attempts int
	// Backoff is the wait before the second attempt, doubled for each later one. Default 1s.
	Backoff time.Duration
	// MaxRetryAfter is the longest retryAfterSeconds the client waits for; a longer one ends the request. Default 10s.
	MaxRetryAfter time.Duration
	// HTTPClient replaces the default client, for tests.
	HTTPClient *http.Client
}

// Client posts signed requests to the indexer's ingest endpoints. A retry resends the same bytes; it never re-signs.
type Client struct {
	reports, authorizations string
	http                    *http.Client
	o                       ClientOptions
}

// Outcome is the result of one ingest request. It never holds the URL, the request, or error text.
type Outcome struct {
	Status   string
	Code     string
	Attempts int
	Problem  string
}

// NewClient validates the ingest base URL with config.CheckIngestURL and returns a client.
func NewClient(base string, o ClientOptions) (*Client, error) {
	if err := config.CheckIngestURL(base); err != nil {
		return nil, err
	}
	u, _ := url.Parse(base)
	prefix := strings.TrimSuffix(u.Path, "/")
	if o.Timeout <= 0 {
		o.Timeout = 5 * time.Second
	}
	if o.Attempts <= 0 {
		o.Attempts = 3
	}
	if o.Backoff <= 0 {
		o.Backoff = time.Second
	}
	if o.MaxRetryAfter <= 0 {
		o.MaxRetryAfter = 10 * time.Second
	}
	hc := o.HTTPClient
	if hc == nil {
		hc = &http.Client{Transport: &http.Transport{
			// Connect directly: the ingest listener is on the tailnet or loopback, and reports must not pass through
			// an environment-configured proxy.
			Proxy:                 nil,
			DialContext:           (&net.Dialer{Timeout: o.Timeout}).DialContext,
			TLSHandshakeTimeout:   o.Timeout,
			ResponseHeaderTimeout: o.Timeout,
			MaxIdleConns:          2,
			IdleConnTimeout:       60 * time.Second,
		}}
	}
	c := *hc
	c.Timeout = o.Timeout
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	endpoint := func(path string) string {
		v := *u
		v.Path, v.RawPath = prefix+path, ""
		return v.String()
	}
	return &Client{reports: endpoint(ReportsPath), authorizations: endpoint(AuthorizationsPath), http: &c, o: o}, nil
}

// URLParts returns the ingest URL and its host forms for a redactor, so the indexer's address is removed from any
// text that might quote it. The redactor ignores values shorter than eight characters.
func URLParts(raw string) []string {
	out := []string{raw}
	if u, err := url.Parse(raw); err == nil {
		out = append(out, u.String(), u.Host, u.Hostname())
	}
	return out
}

// PostReport sends a report-request.v1 body.
func (c *Client) PostReport(ctx context.Context, body []byte) Outcome {
	return c.post(ctx, c.reports, body)
}

// PostAuthorization sends an authorization-request.v1 body.
func (c *Client) PostAuthorization(ctx context.Context, body []byte) Outcome {
	return c.post(ctx, c.authorizations, body)
}

type ingestResponse struct {
	SchemaVersion     string `json:"schemaVersion"`
	Status            string `json:"status"`
	Code              string `json:"code"`
	RetryAfterSeconds int64  `json:"retryAfterSeconds"`
}

func (c *Client) post(ctx context.Context, endpoint string, body []byte) Outcome {
	out := Outcome{Status: StatusFailed}
	wait := c.o.Backoff
	for attempt := 1; attempt <= c.o.Attempts; attempt++ {
		out.Attempts = attempt
		resp, problem := c.once(ctx, endpoint, body)
		var retryAfter time.Duration
		switch {
		case problem == ProblemCanceled:
			out.Problem = problem
			return out
		case problem != "":
			out.Problem, out.Code = problem, ""
		case resp.valid && resp.body.Status == StatusAccepted && resp.status/100 == 2:
			return Outcome{Status: StatusAccepted, Code: resp.body.Code, Attempts: attempt}
		case (resp.valid && resp.body.Status == "retry") || resp.status == http.StatusTooManyRequests ||
			resp.status == http.StatusServiceUnavailable:
			out.Code, out.Problem = resp.body.Code, "http-"+strconv.Itoa(resp.status)
			retryAfter = time.Duration(resp.body.RetryAfterSeconds) * time.Second
		case (resp.valid && resp.body.Status == StatusRejected) ||
			(resp.status >= 400 && resp.status < 500 && resp.status != http.StatusRequestTimeout):
			// A rejection, or a client error without a valid body. Resending at once would get the same answer, so the
			// client stops here. A client error without a valid body keeps its HTTP status in Problem, so callers can
			// tell it from the indexer's own answer (ClassifyAuthorization).
			o := Outcome{Status: StatusRejected, Code: resp.body.Code, Attempts: attempt}
			if !resp.valid {
				o.Problem = "http-" + strconv.Itoa(resp.status)
			}
			return o
		default:
			out.Code, out.Problem = resp.body.Code, "http-"+strconv.Itoa(resp.status)
			if !resp.valid {
				out.Problem = ProblemBadResponse
			}
		}
		if attempt == c.o.Attempts {
			break
		}
		d := wait
		if retryAfter > 0 {
			if retryAfter > c.o.MaxRetryAfter {
				out.Problem = ProblemRetryAfterLong
				return out
			}
			d = retryAfter
		}
		wait *= 2
		t := time.NewTimer(d)
		select {
		case <-ctx.Done():
			t.Stop()
			out.Problem = ProblemCanceled
			return out
		case <-t.C:
		}
	}
	return out
}

type response struct {
	status int
	valid  bool
	body   ingestResponse
}

// once makes one attempt. The problem is "" when the indexer answered.
func (c *Client) once(ctx context.Context, endpoint string, body []byte) (response, string) {
	if ctx.Err() != nil {
		return response{}, ProblemCanceled
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return response{}, ProblemUnreachable
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return response{}, ProblemCanceled
		}
		var ne net.Error
		if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
			return response{}, ProblemTimeout
		}
		return response{}, ProblemUnreachable
	}
	defer resp.Body.Close()
	r := response{status: resp.StatusCode}
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		var ne net.Error
		if errors.As(err, &ne) && ne.Timeout() {
			return response{}, ProblemTimeout
		}
		return r, ""
	}
	if len(b) <= maxResponseBytes {
		r.body, r.valid = decodeResponse(b)
	}
	if !r.valid {
		r.body = ingestResponse{}
	}
	return r, ""
}

// decodeResponse strictly decodes an ingest response. Codes are kept only when they are well formed, so nothing the
// indexer sends reaches the audit log except a short code.
func decodeResponse(b []byte) (ingestResponse, bool) {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var r ingestResponse
	if err := dec.Decode(&r); err != nil {
		return ingestResponse{}, false
	}
	if r.SchemaVersion != report.SchemaVersion || !report.IsCode(r.Code) || r.RetryAfterSeconds < 0 || r.RetryAfterSeconds > 3600 {
		return ingestResponse{}, false
	}
	switch r.Status {
	case StatusAccepted:
		if r.Code != "accepted" && r.Code != "duplicate" {
			return ingestResponse{}, false
		}
	case StatusRejected, "retry":
	default:
		return ingestResponse{}, false
	}
	return r, true
}
