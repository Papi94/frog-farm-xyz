package drip

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

// Verifier checks a Turnstile token. A refused token returns ErrTurnstileRefused (wrapped with the reason); a
// verifier that cannot reach Cloudflare returns another error.
type Verifier interface {
	Verify(ctx context.Context, token, remoteIP string) error
}

// ErrTurnstileRefused means the challenge did not pass.
var ErrTurnstileRefused = errors.New("turnstile refused")

// DefaultVerifyURL is Cloudflare's siteverify endpoint.
const DefaultVerifyURL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"

// maxTurnstileToken bounds a token; Cloudflare's are at most 2048 characters.
const maxTurnstileToken = 2048

// Turnstile verifies tokens with Cloudflare's siteverify API.
type Turnstile struct {
	secret    redact.Secret
	url       string
	hostnames []string
	action    string
	client    *http.Client
}

// NewTurnstile returns a verifier for secret. hostnames and action, when set, must match the solved challenge.
func NewTurnstile(secret redact.Secret, c TurnstileConfig) *Turnstile {
	return &Turnstile{
		secret: secret, url: or(c.VerifyURL, DefaultVerifyURL), hostnames: c.Hostnames, action: c.Action,
		client: &http.Client{Timeout: 10 * time.Second},
	}
}

// Verify implements Verifier.
func (t *Turnstile) Verify(ctx context.Context, token, remoteIP string) error {
	if token == "" || len(token) > maxTurnstileToken {
		return fmt.Errorf("%w: missing-input-response", ErrTurnstileRefused)
	}
	form := url.Values{"secret": {t.secret.Value()}, "response": {token}}
	if remoteIP != "" {
		form.Set("remoteip", remoteIP)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.url, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := t.client.Do(req)
	if err != nil {
		// The URL holds no secret, and the form body (which does) is never part of the error.
		return fmt.Errorf("turnstile siteverify unreachable: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return fmt.Errorf("turnstile siteverify read: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("turnstile siteverify HTTP %d", resp.StatusCode)
	}
	var out struct {
		Success    bool     `json:"success"`
		ErrorCodes []string `json:"error-codes"`
		Hostname   string   `json:"hostname"`
		Action     string   `json:"action"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return errors.New("turnstile siteverify: malformed response")
	}
	if !out.Success {
		if slices.Contains(out.ErrorCodes, "invalid-input-secret") || slices.Contains(out.ErrorCodes, "missing-input-secret") {
			return errors.New("turnstile secret rejected by Cloudflare")
		}
		return fmt.Errorf("%w: %s", ErrTurnstileRefused, strings.Join(out.ErrorCodes, ","))
	}
	if len(t.hostnames) > 0 && !slices.Contains(t.hostnames, out.Hostname) {
		return fmt.Errorf("%w: hostname-mismatch", ErrTurnstileRefused)
	}
	if t.action != "" && out.Action != t.action {
		return fmt.Errorf("%w: action-mismatch", ErrTurnstileRefused)
	}
	return nil
}

// NoTurnstile accepts every token. Local development only; config must set turnstile.required to false.
type NoTurnstile struct{}

// Verify implements Verifier.
func (NoTurnstile) Verify(context.Context, string, string) error { return nil }
