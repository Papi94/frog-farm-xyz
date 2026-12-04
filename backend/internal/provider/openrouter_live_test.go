package provider

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

// Opt-in live smoke test against OpenRouter. It never runs in CI:
//
//	OPENROUTER_LIVE_TEST=1 go test -run TestOpenRouterLive -v ./internal/provider/
//
// The key comes from OPENROUTER_API_KEY_FILE (mode 0600), OPENROUTER_API_KEY, or, on macOS, the login Keychain item
// named by OPENROUTER_KEYCHAIN_SERVICE (default frogfarm-openrouter-api-key). The Keychain is read inside the test
// process, so the key never appears on a command line or in output. One run makes two requests (both option orders)
// and must cost under $0.01.

const liveKeychainService = "frogfarm-openrouter-api-key"

func liveKey(t *testing.T) redact.Secret {
	t.Helper()
	if p := os.Getenv("OPENROUTER_API_KEY_FILE"); p != "" {
		b, err := config.ReadSecretFile(p)
		if err != nil {
			t.Fatalf("OPENROUTER_API_KEY_FILE: %v", err)
		}
		return redact.NewSecret(string(b))
	}
	if v := strings.TrimSpace(os.Getenv("OPENROUTER_API_KEY")); v != "" {
		return redact.NewSecret(v)
	}
	if runtime.GOOS != "darwin" {
		t.Skip("no OpenRouter key: set OPENROUTER_API_KEY_FILE")
	}
	service := os.Getenv("OPENROUTER_KEYCHAIN_SERVICE")
	if service == "" {
		service = liveKeychainService
	}
	cmd := exec.Command("security", "find-generic-password", "-s", service, "-w")
	cmd.Stderr = nil
	out, err := cmd.Output()
	if err != nil {
		// The error names only the exit status; the key is never in it.
		t.Skipf("no OpenRouter key in the Keychain item %q", service)
	}
	return redact.NewSecret(strings.TrimSpace(string(out)))
}

func TestOpenRouterLive(t *testing.T) {
	if os.Getenv("OPENROUTER_LIVE_TEST") != "1" {
		t.Skip("set OPENROUTER_LIVE_TEST=1 to call the live OpenRouter API")
	}
	key := liveKey(t)
	o, err := NewOpenRouter(OpenRouterOptions{APIKey: key})
	if err != nil {
		t.Fatal(err)
	}
	// A generic, made-up market situation: buckets only, no prices, no news.
	in := Input{
		Strategy: Strategy{Name: "weathervane-btc", Version: "1.1.0", Notes: "Add a little on dips while the trend is rising; trim only when heavy."},
		Situation: &Situation{
			Market:   MarketBuckets{Trend: "rising", Vs7dAvg: "below", DayMove: "drop", Weather: "normal", Crowding: "neutral", RefGap: "in line"},
			Position: PositionBuckets{Share: "under target", Band: "inside", LastTrade: "over 48h"},
		},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	start := time.Now()
	a, err := o.Decide(ctx, in)
	elapsed := time.Since(start)
	if err != nil {
		if strings.Contains(err.Error(), key.Value()) {
			t.Fatal("error contains the API key")
		}
		var se *StatusError
		if errors.As(err, &se) {
			t.Fatalf("live ask failed with HTTP %d (%s)", se.Status, HoldCode(err))
		}
		t.Fatalf("live ask failed: %v (%s)", err, HoldCode(err))
	}
	r := a.Reading
	if a.Model != OpenRouterModel || r == nil || r.ServedBy != OpenRouterServedBy || r.Cached {
		t.Fatalf("unexpected answer %+v", a)
	}
	if r.CostUSD >= 0.01 {
		t.Fatalf("cost $%.6f is not under $0.01", r.CostUSD)
	}
	t.Logf("model %s served by %s in %s", a.Model, r.ServedBy, elapsed.Round(time.Millisecond))
	t.Logf("choice %s confidence %.4f holdReason %q", a.Choice, a.Confidence, r.HoldReason)
	t.Logf("forward %v", r.Forward)
	t.Logf("reverse %v", r.Reverse)
	t.Logf("checks (averaged) %v", r.Checks)
	t.Logf("cost $%.8f for 2 requests", r.CostUSD)
}

// TestOpenRouterBuyLive asks one Weathervane buy check: typed facts only, hold and buy in both orders.
//
//	OPENROUTER_LIVE_TEST=1 go test -run TestOpenRouterBuyLive -v ./internal/provider/
func TestOpenRouterBuyLive(t *testing.T) {
	if os.Getenv("OPENROUTER_LIVE_TEST") != "1" {
		t.Skip("set OPENROUTER_LIVE_TEST=1 to call the live OpenRouter API")
	}
	key := liveKey(t)
	o, err := NewOpenRouter(OpenRouterOptions{APIKey: key})
	if err != nil {
		t.Fatal(err)
	}
	two, nine := int64(20), int64(9)
	in := BuyInput{Strategy: "weathervane", Facts: []BuyFact{
		{Key: "trend_distance", Label: "above"},
		{Key: "volatility", Label: "normal"},
		{Key: "regime_age_days", Int: &nine},
		{Key: "share_held_pct", Int: &two},
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	start := time.Now()
	a, err := o.DecideBuy(ctx, in)
	elapsed := time.Since(start)
	if err != nil {
		if strings.Contains(err.Error(), key.Value()) {
			t.Fatal("error contains the API key")
		}
		var se *StatusError
		if errors.As(err, &se) {
			t.Fatalf("live buy check failed with HTTP %d (%s)", se.Status, HoldCode(err))
		}
		t.Fatalf("live buy check failed: %v (%s)", err, HoldCode(err))
	}
	if a.Model != OpenRouterModel || a.ServedBy != OpenRouterServedBy || a.Cached || len(a.GenerationIDs) != 2 {
		t.Fatalf("unexpected answer %+v", a)
	}
	if len(a.Forward) != 2 || len(a.Reverse) != 2 {
		t.Fatalf("the model was offered more than hold and buy: %+v", a)
	}
	if a.CostUSD >= 0.01 {
		t.Fatalf("cost $%.6f is not under $0.01", a.CostUSD)
	}
	t.Logf("model %s served by %s in %s", a.Model, a.ServedBy, elapsed.Round(time.Millisecond))
	t.Logf("pBuy %.4f agree %v holdReason %q", a.PBuy, a.Agree, a.HoldReason)
	t.Logf("forward %v", a.Forward)
	t.Logf("reverse %v", a.Reverse)
	t.Logf("cost $%.8f for 2 requests", a.CostUSD)
}
