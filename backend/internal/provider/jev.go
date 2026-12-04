package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/modelid"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

const (
	// DefaultJEVModel pins the JEV System One model version.
	DefaultJEVModel = "jev-1.14.0"
	// DefaultMaxResponseBytes bounds the JEV response body.
	DefaultMaxResponseBytes = 64 << 10
	// MaxRequestBytes bounds the JEV request body.
	MaxRequestBytes = 32 << 10
	// QuestionName is the JEV question carrying the trade action.
	QuestionName = "action"

	systemOnePath = "/v1/systemone"
)

// Errors callers can match.
var (
	ErrRateLimited  = errors.New("provider rate limited")
	ErrOversize     = errors.New("provider response too large")
	ErrBadResponse  = errors.New("malformed provider response")
	ErrHTTPStatus   = errors.New("unexpected provider status")
	errInsecureHTTP = errors.New("JEV base URL must use https (http only for loopback test servers)")
)

// RateLimitError reports a 429 with the server's Retry-After hint.
type RateLimitError struct{ RetryAfter time.Duration }

func (e *RateLimitError) Error() string {
	return fmt.Sprintf("provider rate limited (retry after %s)", e.RetryAfter)
}
func (e *RateLimitError) Unwrap() error { return ErrRateLimited }

// JEVOptions configures the JEV client.
type JEVOptions struct {
	BaseURL          string
	APIKey           redact.Secret
	Model            string
	Timeout          time.Duration
	MaxResponseBytes int64
	HTTPClient       *http.Client
}

// JEV calls the TypeSafe System One API with a single choice question.
type JEV struct {
	endpoint string
	apiKey   redact.Secret
	model    string
	client   *http.Client
	maxBytes int64
}

// NewJEV validates options and returns a client.
func NewJEV(o JEVOptions) (*JEV, error) {
	u, err := url.Parse(o.BaseURL)
	if err != nil || u.Host == "" {
		return nil, errors.New("invalid JEV base URL")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && isLoopback(u.Hostname())) {
		return nil, errInsecureHTTP
	}
	if !o.APIKey.IsSet() {
		return nil, errors.New("JEV API key is not set")
	}
	if o.Model == "" {
		o.Model = DefaultJEVModel
	}
	if !modelid.Valid(o.Model) {
		return nil, errors.New("invalid JEV model name")
	}
	if o.Timeout <= 0 {
		o.Timeout = 20 * time.Second
	}
	if o.MaxResponseBytes <= 0 {
		o.MaxResponseBytes = DefaultMaxResponseBytes
	}
	c := o.HTTPClient
	if c == nil {
		c = &http.Client{
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				TLSHandshakeTimeout:   10 * time.Second,
				ResponseHeaderTimeout: o.Timeout,
				MaxIdleConns:          4,
				IdleConnTimeout:       60 * time.Second,
			},
		}
	}
	cc := *c
	cc.Timeout = o.Timeout
	// Never follow redirects: the bearer token must only go to the configured host.
	cc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	u.Path = systemOnePath
	u.RawQuery, u.Fragment = "", ""
	return &JEV{endpoint: u.String(), apiKey: o.APIKey, model: o.Model, client: &cc, maxBytes: o.MaxResponseBytes}, nil
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func (j *JEV) Name() string  { return "jev" }
func (j *JEV) Model() string { return j.model }

type jevQuestion struct {
	Type         string            `json:"type"`
	Instructions string            `json:"instructions"`
	Criteria     map[string]string `json:"criteria"`
}

type jevRequest struct {
	Model     string                 `json:"model"`
	State     Input                  `json:"state"`
	Questions map[string]jevQuestion `json:"questions"`
}

type jevUsage struct {
	InputTokens  int64 `json:"input_tokens"`
	OutputTokens int64 `json:"output_tokens"`
}

type jevResponse struct {
	Model   string                     `json:"model"`
	Answers map[string]json.RawMessage `json:"answers"`
	Usage   *jevUsage                  `json:"usage"`
}

type jevChoiceAnswer struct {
	Type          string             `json:"type"`
	Choice        string             `json:"choice"`
	Confidence    *float64           `json:"confidence"`
	Probabilities map[string]float64 `json:"probabilities"`
}

// Criteria are the only choices JEV may return.
var Criteria = map[string]string{
	string(decision.ChoiceHold): "Do nothing this tick. Choose this when signals are mixed, the market is closed, prices are stale, or the strategy notes do not clearly call for a trade.",
	string(decision.ChoiceBuy):  "Buy the stock with the quote token at the Farmhand's fixed trade size. Choose only when the strategy notes and market state clearly favour adding exposure and canBuy is true.",
	string(decision.ChoiceSell): "Sell the stock for the quote token at the Farmhand's fixed trade size. Choose only when the strategy notes and market state clearly favour reducing exposure and canSell is true.",
}

const instructions = "You advise an automated stock trading strategy. Pick one action for this tick. " +
	"Sizes, prices, and limits are fixed by code and cannot be changed here."

// Decide sends the bounded input to JEV and strictly decodes the single choice answer.
func (j *JEV) Decide(ctx context.Context, in Input) (Answer, error) {
	body, err := json.Marshal(jevRequest{
		Model: j.model,
		State: in,
		Questions: map[string]jevQuestion{
			QuestionName: {Type: "choice", Instructions: instructions, Criteria: Criteria},
		},
	})
	if err != nil {
		return Answer{}, err
	}
	if len(body) > MaxRequestBytes {
		return Answer{}, fmt.Errorf("provider request exceeds %d bytes", MaxRequestBytes)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, j.endpoint, bytes.NewReader(body))
	if err != nil {
		return Answer{}, err
	}
	req.Header.Set("Authorization", "Bearer "+j.apiKey.Value())
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, err := j.client.Do(req)
	if err != nil {
		// url.Error includes only the endpoint, which carries no credentials.
		return Answer{}, fmt.Errorf("jev request: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, j.maxBytes+1))
	if err != nil {
		return Answer{}, fmt.Errorf("jev read: %w", err)
	}
	if int64(len(raw)) > j.maxBytes {
		return Answer{}, ErrOversize
	}
	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
		return Answer{}, &RateLimitError{RetryAfter: retryAfter(resp.Header.Get("Retry-After"))}
	case resp.StatusCode != http.StatusOK:
		// The body is not echoed: it is untrusted and may be large.
		return Answer{}, fmt.Errorf("%w: %d", ErrHTTPStatus, resp.StatusCode)
	}
	if mt, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		return Answer{}, fmt.Errorf("%w: content type %q", ErrBadResponse, resp.Header.Get("Content-Type"))
	}
	return decodeJEV(raw)
}

func decodeJEV(raw []byte) (Answer, error) {
	bad := func(msg string) (Answer, error) { return Answer{}, fmt.Errorf("%w: %s", ErrBadResponse, msg) }

	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var r jevResponse
	if err := dec.Decode(&r); err != nil {
		return bad(err.Error())
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return bad("trailing data")
	}
	if !modelid.Valid(r.Model) {
		return bad("invalid model")
	}
	if r.Usage == nil {
		return bad("missing usage")
	}
	if len(r.Answers) != 1 {
		return bad("expected exactly one answer")
	}
	rawAns, ok := r.Answers[QuestionName]
	if !ok {
		return bad("missing action answer")
	}
	ad := json.NewDecoder(bytes.NewReader(rawAns))
	ad.DisallowUnknownFields()
	var ca jevChoiceAnswer
	if err := ad.Decode(&ca); err != nil {
		return bad(err.Error())
	}
	if ca.Type != "choice" {
		return bad("answer type is not choice")
	}
	if _, ok := Criteria[ca.Choice]; !ok {
		return bad("choice outside hold/buy/sell")
	}
	if ca.Confidence == nil {
		return bad("missing confidence")
	}
	if len(ca.Probabilities) > len(Criteria) {
		return bad("too many probabilities")
	}
	a := Answer{
		Provider:      "jev",
		Model:         r.Model,
		Choice:        decision.Choice(ca.Choice),
		Confidence:    *ca.Confidence,
		Probabilities: make(map[decision.Choice]float64, len(ca.Probabilities)),
	}
	for k, v := range ca.Probabilities {
		if _, ok := Criteria[k]; !ok {
			return bad("probability for unknown choice")
		}
		a.Probabilities[decision.Choice(k)] = v
	}
	if err := a.Validate(); err != nil {
		return bad(err.Error())
	}
	return a, nil
}

func retryAfter(h string) time.Duration {
	if s, err := strconv.Atoi(h); err == nil && s >= 0 && s <= 3600 {
		return time.Duration(s) * time.Second
	}
	if t, err := http.ParseTime(h); err == nil {
		if d := time.Until(t); d > 0 && d <= time.Hour {
			return d
		}
	}
	return time.Minute
}
