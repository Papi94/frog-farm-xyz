// Package signals fetches Weathervane's market signals from public, keyless sources and computes them: the real
// market reference price, daily and hourly candles, realised volatility, the typical two-day move, perp funding, and
// the DVOL index. Every fetch has a timeout, a response size cap, and strict parsing, and every failure leaves the
// signal unknown: unknown signals are never scored in the direction that enables a trade.
package signals

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"time"
)

// Defaults for public fetches.
const (
	DefaultTimeout  = 10 * time.Second
	DefaultMaxBytes = 4 << 20
	// UserAgent identifies the client without contact details.
	UserAgent = "frogfarm-weathervane/1.1"
)

// ErrFetch marks any fetch failure: transport, status, size, content type, or parse.
var ErrFetch = errors.New("signal fetch failed")

// Client makes bounded GET and POST requests to an allowlist of HTTPS hosts. It never follows redirects.
type Client struct {
	HTTP     *http.Client
	Timeout  time.Duration
	MaxBytes int64
	// Hosts is the allowlist. Empty allows any HTTPS host (tests use httptest servers through AllowHTTP).
	Hosts map[string]bool
	// AllowHTTP permits plain HTTP, for loopback test servers only.
	AllowHTTP bool
	// Base maps a host to another base URL, for test servers.
	Base map[string]string
}

func (c *Client) url(host, path string) string {
	if b, ok := c.Base[host]; ok {
		return b + path
	}
	return "https://" + host + path
}

// NewClient returns a client for the given hosts.
func NewClient(hosts ...string) *Client {
	h := map[string]bool{}
	for _, x := range hosts {
		h[x] = true
	}
	return &Client{
		HTTP: &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport: &http.Transport{
				Proxy: http.ProxyFromEnvironment, TLSHandshakeTimeout: DefaultTimeout, ResponseHeaderTimeout: DefaultTimeout,
				MaxIdleConns: 8, IdleConnTimeout: 60 * time.Second,
			},
		},
		Timeout: DefaultTimeout, MaxBytes: DefaultMaxBytes, Hosts: h,
	}
}

func (c *Client) check(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil {
		return fmt.Errorf("%w: invalid URL", ErrFetch)
	}
	if u.Scheme != "https" && !(c.AllowHTTP && u.Scheme == "http") {
		return fmt.Errorf("%w: URL must use https", ErrFetch)
	}
	if len(c.Hosts) > 0 && !c.Hosts[u.Hostname()] {
		return fmt.Errorf("%w: host %s is not allowlisted", ErrFetch, u.Hostname())
	}
	return nil
}

// Get fetches a URL and returns its body, requiring a 200 status and one of the accepted media types.
func (c *Client) Get(ctx context.Context, raw string, accept ...string) ([]byte, error) {
	return c.do(ctx, http.MethodGet, raw, nil, accept)
}

// PostJSON posts a JSON body and returns the response body.
func (c *Client) PostJSON(ctx context.Context, raw string, body any, accept ...string) ([]byte, error) {
	b, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	return c.do(ctx, http.MethodPost, raw, b, accept)
}

func (c *Client) do(ctx context.Context, method, raw string, body []byte, accept []string) ([]byte, error) {
	if err := c.check(raw); err != nil {
		return nil, err
	}
	timeout := c.Timeout
	if timeout <= 0 || timeout > DefaultTimeout*3 {
		timeout = DefaultTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, raw, rd)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrFetch, err)
	}
	req.Header.Set("User-Agent", UserAgent)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %s %s: transport error", ErrFetch, method, hostOf(raw))
	}
	defer resp.Body.Close()
	limit := c.MaxBytes
	if limit <= 0 {
		limit = DefaultMaxBytes
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("%w: %s: read error", ErrFetch, hostOf(raw))
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%w: %s: response over %d bytes", ErrFetch, hostOf(raw), limit)
	}
	if resp.StatusCode != http.StatusOK {
		// The body is untrusted and never echoed.
		return nil, fmt.Errorf("%w: %s: status %d", ErrFetch, hostOf(raw), resp.StatusCode)
	}
	if len(accept) > 0 {
		mt, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
		ok := false
		for _, a := range accept {
			ok = ok || (err == nil && mt == a)
		}
		if !ok {
			return nil, fmt.Errorf("%w: %s: unexpected content type", ErrFetch, hostOf(raw))
		}
	}
	return data, nil
}

func hostOf(raw string) string {
	if u, err := url.Parse(raw); err == nil {
		return u.Hostname()
	}
	return "?"
}

// decodeJSON decodes exactly one JSON value.
func decodeJSON(data []byte, v any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("%w: %v", ErrFetch, err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return fmt.Errorf("%w: trailing data", ErrFetch)
	}
	return nil
}
