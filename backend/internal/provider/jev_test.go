package provider

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

// testKey is a low-entropy fake credential.
var testKey = strings.Repeat("jv", 12)

var input = Input{
	Strategy: Strategy{Name: "stock-trader", Version: "1.0.0", Notes: "Accumulate on weakness."},
	Market:   market.View{Stock: "NVDAc", Quote: "USDC", StockPriceUSD: "181.2", QuotePriceUSD: "1", MarketOpen: true, CanBuy: true},
}

const goodBody = `{"model":"jev-1.14.0","answers":{"action":{"type":"choice","choice":"buy","confidence":0.83,
 "probabilities":{"hold":0.12,"buy":0.83,"sell":0.05}}},"usage":{"input_tokens":310,"output_tokens":3}}`

func server(t *testing.T, h http.HandlerFunc) *JEV {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	j, err := NewJEV(JEVOptions{BaseURL: srv.URL, APIKey: redact.NewSecret(testKey), Timeout: 2 * time.Second, MaxResponseBytes: 4096})
	if err != nil {
		t.Fatal(err)
	}
	return j
}

func respond(status int, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
}

func TestJEVGoodResponse(t *testing.T) {
	var got map[string]any
	j := server(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/systemone" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer "+testKey {
			t.Error("missing bearer token")
		}
		body, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(body, &got); err != nil {
			t.Error(err)
		}
		respond(200, goodBody)(w, r)
	})
	a, err := j.Decide(context.Background(), input)
	if err != nil {
		t.Fatal(err)
	}
	if a.Choice != decision.ChoiceBuy || a.Confidence != 0.83 || a.Model != "jev-1.14.0" || a.Provider != "jev" {
		t.Fatalf("unexpected answer %+v", a)
	}
	if got["model"] != DefaultJEVModel {
		t.Errorf("request model %v", got["model"])
	}
	q := got["questions"].(map[string]any)["action"].(map[string]any)
	if q["type"] != "choice" || len(q["criteria"].(map[string]any)) != 3 {
		t.Errorf("unexpected question %v", q)
	}
	state, _ := json.Marshal(got["state"])
	if strings.Contains(string(state), "0x") || strings.Contains(string(state), testKey) {
		t.Errorf("provider state leaks addresses or credentials: %s", state)
	}
}

func TestJEVMalformedResponses(t *testing.T) {
	cases := map[string]string{
		"not json":            `buy`,
		"empty object":        `{}`,
		"trailing data":       goodBody + `{}`,
		"unknown top field":   strings.Replace(goodBody, `"usage"`, `"amountIn":"999","usage"`, 1),
		"model sets size":     strings.Replace(goodBody, `"confidence":0.83`, `"confidence":0.83,"amountIn":"1000000000"`, 1),
		"model sets min out":  strings.Replace(goodBody, `"confidence":0.83`, `"confidence":0.83,"minAmountOut":"1"`, 1),
		"unknown choice":      strings.Replace(goodBody, `"choice":"buy"`, `"choice":"short"`, 1),
		"confidence too high": strings.Replace(goodBody, `"confidence":0.83`, `"confidence":1.7`, 1),
		"confidence string":   strings.Replace(goodBody, `"confidence":0.83`, `"confidence":"0.83"`, 1),
		"missing confidence":  strings.Replace(goodBody, `"confidence":0.83,`, ``, 1),
		"wrong answer type":   strings.Replace(goodBody, `"type":"choice"`, `"type":"score"`, 1),
		"wrong question":      strings.Replace(goodBody, `"action"`, `"trade"`, 1),
		"extra answer":        strings.Replace(goodBody, `"answers":{`, `"answers":{"other":{"type":"noul","noul":1},`, 1),
		"unknown probability": strings.Replace(goodBody, `"sell":0.05`, `"short":0.05`, 1),
		"missing usage":       strings.Replace(goodBody, `,"usage":{"input_tokens":310,"output_tokens":3}`, ``, 1),
		"bad model":           strings.Replace(goodBody, `"jev-1.14.0"`, `"JEV <script>"`, 1),
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			j := server(t, respond(200, body))
			if _, err := j.Decide(context.Background(), input); !errors.Is(err, ErrBadResponse) {
				t.Fatalf("got %v, want ErrBadResponse", err)
			}
		})
	}
}

func TestJEVRateLimited(t *testing.T) {
	j := server(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "30")
		respond(http.StatusTooManyRequests, `{"detail":"slow down"}`)(w, r)
	})
	_, err := j.Decide(context.Background(), input)
	var rl *RateLimitError
	if !errors.As(err, &rl) || !errors.Is(err, ErrRateLimited) || rl.RetryAfter != 30*time.Second {
		t.Fatalf("got %v", err)
	}
}

func TestJEVOversize(t *testing.T) {
	big := `{"model":"jev-1.14.0","pad":"` + strings.Repeat("x", 8192) + `"}`
	j := server(t, respond(200, big))
	if _, err := j.Decide(context.Background(), input); !errors.Is(err, ErrOversize) {
		t.Fatalf("got %v, want ErrOversize", err)
	}
}

func TestJEVStatusAndContentType(t *testing.T) {
	j := server(t, respond(500, `{"secret":"echo"}`))
	_, err := j.Decide(context.Background(), input)
	if !errors.Is(err, ErrHTTPStatus) || strings.Contains(err.Error(), "echo") {
		t.Fatalf("got %v", err)
	}
	j = server(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, goodBody)
	})
	if _, err := j.Decide(context.Background(), input); !errors.Is(err, ErrBadResponse) {
		t.Fatalf("got %v", err)
	}
}

func TestJEVDoesNotFollowRedirects(t *testing.T) {
	hit := false
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hit = true
		respond(200, goodBody)(w, r)
	}))
	defer other.Close()
	j := server(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/v1/systemone", http.StatusTemporaryRedirect)
	})
	if _, err := j.Decide(context.Background(), input); err == nil || hit {
		t.Fatalf("redirect followed: err=%v hit=%v", err, hit)
	}
}

func TestJEVTimeout(t *testing.T) {
	j := server(t, func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(time.Second):
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, err := j.Decide(ctx, input); err == nil {
		t.Fatal("expected timeout")
	}
}

func TestNewJEVRequiresHTTPSAndKey(t *testing.T) {
	if _, err := NewJEV(JEVOptions{BaseURL: "http://api.example.com", APIKey: redact.NewSecret(testKey)}); err == nil {
		t.Error("plain http accepted")
	}
	if _, err := NewJEV(JEVOptions{BaseURL: "https://api.typesafe.ai"}); err == nil {
		t.Error("missing key accepted")
	}
	j, err := NewJEV(JEVOptions{BaseURL: "https://api.typesafe.ai", APIKey: redact.NewSecret(testKey)})
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := json.Marshal(j.apiKey); strings.Contains(string(b), testKey) {
		t.Error("secret marshals its value")
	}
}

func TestMockIsDeterministic(t *testing.T) {
	m := NewMock("mock-1", decision.ChoiceSell, 0.75)
	for i := 0; i < 3; i++ {
		a, err := m.Decide(context.Background(), input)
		if err != nil || a.Choice != decision.ChoiceSell || a.Confidence != 0.75 {
			t.Fatalf("mock answer %+v %v", a, err)
		}
	}
	if _, _, err := ParseMockAnswer("buy:2"); err == nil {
		t.Error("confidence 2 accepted")
	}
	if c, f, err := ParseMockAnswer(""); err != nil || c != decision.ChoiceHold || f != 1 {
		t.Error("default mock answer is not hold")
	}
}
