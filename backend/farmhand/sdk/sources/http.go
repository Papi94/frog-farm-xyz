// Package sources holds the SDK's built-in signal sources: Coinbase Exchange public market data (keyless) and
// Chainlink rounds over any RPC. Every source bounds its time and response size, parses strictly, retries transient
// failures with backoff, and returns an error instead of a partial or doubtful reading. Freshness is part of each
// reading (sdk.Reading.MaxAge), so a reading that is too old fails closed in the engine.
package sources

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// Defaults for public HTTP fetches.
const (
	DefaultTimeout  = 10 * time.Second
	DefaultMaxBytes = 1 << 20
	DefaultRetries  = 2
	DefaultBackoff  = 500 * time.Millisecond
	// MaxBackoff caps one wait, including a server's Retry-After.
	MaxBackoff = 5 * time.Second
	// UserAgent identifies the client without contact details.
	UserAgent = "frogfarm-farmhand-sdk/1"
)

// ErrFetch marks any fetch failure: transport, status, size, content type, or parse. Its text never includes the
// response body.
var ErrFetch = errors.New("signal fetch failed")

// HTTP makes bounded GET requests to an allowlist of HTTPS hosts. It never follows redirects and never sends
// credentials. The zero value is not usable; call NewHTTP.
type HTTP struct {
	Client *http.Client
	// Timeout bounds one attempt, and MaxBytes one response body.
	Timeout  time.Duration
	MaxBytes int64
	// Retries is how many times a transient failure (transport error, 429, or 5xx) is retried, waiting Backoff,
	// then twice that, and so on, or the server's Retry-After, capped at MaxBackoff.
	Retries int
	Backoff time.Duration
	// Hosts is the allowlist.
	Hosts map[string]bool
	// Base maps an allowlisted host to another base URL, and AllowHTTP permits plain http, both for tests only.
	Base      map[string]string
	AllowHTTP bool
	// Sleep waits between retries; tests replace it.
	Sleep func(ctx context.Context, d time.Duration) error
}

// NewHTTP returns a client for the given hosts with the defaults.
func NewHTTP(hosts ...string) *HTTP {
	h := map[string]bool{}
	for _, x := range hosts {
		h[x] = true
	}
	return &HTTP{
		Client: &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport: &http.Transport{
				Proxy: http.ProxyFromEnvironment, TLSHandshakeTimeout: DefaultTimeout, ResponseHeaderTimeout: DefaultTimeout,
				MaxIdleConns: 8, IdleConnTimeout: 60 * time.Second,
			},
		},
		Timeout: DefaultTimeout, MaxBytes: DefaultMaxBytes, Retries: DefaultRetries, Backoff: DefaultBackoff, Hosts: h,
	}
}

func (c *HTTP) url(host, pathAndQuery string) (string, error) {
	if !c.Hosts[host] {
		return "", fmt.Errorf("%w: host %s is not allowlisted", ErrFetch, host)
	}
	raw := "https://" + host + pathAndQuery
	if b, ok := c.Base[host]; ok {
		raw = b + pathAndQuery
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil {
		return "", fmt.Errorf("%w: invalid URL", ErrFetch)
	}
	if u.Scheme != "https" && !(c.AllowHTTP && u.Scheme == "http") {
		return "", fmt.Errorf("%w: URL must use https", ErrFetch)
	}
	return raw, nil
}

// GetJSON fetches host+pathAndQuery and returns the body of a 200 application/json response.
func (c *HTTP) GetJSON(ctx context.Context, host, pathAndQuery string) ([]byte, error) {
	raw, err := c.url(host, pathAndQuery)
	if err != nil {
		return nil, err
	}
	backoff := c.Backoff
	if backoff <= 0 {
		backoff = DefaultBackoff
	}
	var lastErr error
	for attempt := 0; ; attempt++ {
		body, retryAfter, transient, err := c.once(ctx, raw)
		if err == nil {
			return body, nil
		}
		lastErr = err
		if !transient || attempt >= c.Retries || ctx.Err() != nil {
			return nil, lastErr
		}
		wait := backoff << attempt
		if retryAfter > 0 {
			wait = retryAfter
		}
		if wait > MaxBackoff {
			wait = MaxBackoff
		}
		if err := c.sleep(ctx, wait); err != nil {
			return nil, lastErr
		}
	}
}

func (c *HTTP) sleep(ctx context.Context, d time.Duration) error {
	if c.Sleep != nil {
		return c.Sleep(ctx, d)
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// once makes one attempt. It reports whether a failure is transient and any Retry-After.
func (c *HTTP) once(ctx context.Context, raw string) (body []byte, retryAfter time.Duration, transient bool, err error) {
	timeout := c.Timeout
	if timeout <= 0 || timeout > 3*DefaultTimeout {
		timeout = DefaultTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil {
		return nil, 0, false, fmt.Errorf("%w: build request", ErrFetch)
	}
	req.Header.Set("User-Agent", UserAgent)
	req.Header.Set("Accept", "application/json")
	resp, err := c.Client.Do(req)
	if err != nil {
		// Transport errors can quote the URL; keep only the category.
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, 0, true, fmt.Errorf("%w: timeout", ErrFetch)
		}
		return nil, 0, true, fmt.Errorf("%w: transport", ErrFetch)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		transient := resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500
		return nil, parseRetryAfter(resp.Header.Get("Retry-After")), transient,
			fmt.Errorf("%w: status %d", ErrFetch, resp.StatusCode)
	}
	mt, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || mt != "application/json" {
		return nil, 0, false, fmt.Errorf("%w: content type is not JSON", ErrFetch)
	}
	max := c.MaxBytes
	if max <= 0 {
		max = DefaultMaxBytes
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, max+1))
	if err != nil {
		return nil, 0, true, fmt.Errorf("%w: read body", ErrFetch)
	}
	if int64(len(b)) > max {
		return nil, 0, false, fmt.Errorf("%w: body over %d bytes", ErrFetch, max)
	}
	return b, 0, false, nil
}

func parseRetryAfter(v string) time.Duration {
	if v == "" {
		return 0
	}
	if s, err := strconv.Atoi(v); err == nil && s > 0 {
		return time.Duration(s) * time.Second
	}
	return 0
}
