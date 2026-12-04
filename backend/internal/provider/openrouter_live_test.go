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
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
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

// TestOpenRouterLiveScore is the opt-in smoke test of the score question type through OpenRouter, with Weathervane's
// rubric C1-C4 asked as 1-5 score questions next to the action, in both option orders (two requests):
//
//	OPENROUTER_LIVE_TEST=1 go test -run TestOpenRouterLiveScore -v ./internal/provider/
//
// It passes only when every score answer decodes strictly: five levels keyed "0".."4" summing to 1 within 2 bps, and a
// reported score within 0.02 of the expected level. It must cost under $0.01.
func TestOpenRouterLiveScore(t *testing.T) {
	if os.Getenv("OPENROUTER_LIVE_TEST") != "1" {
		t.Skip("set OPENROUTER_LIVE_TEST=1 to call the live OpenRouter API")
	}
	key := liveKey(t)
	o, err := NewOpenRouter(OpenRouterOptions{APIKey: key, Rubric: RubricScore})
	if err != nil {
		t.Fatal(err)
	}
	in := Input{
		Strategy: Strategy{Name: "weathervane-btc", Version: "1.1.0", Notes: "Add a little on dips while the trend is rising; trim only when heavy."},
		Situation: &Situation{
			Market:   MarketBuckets{Trend: "rising", Vs7dAvg: "below", DayMove: "drop", Weather: "normal", Crowding: "neutral", RefGap: "in line"},
			Position: PositionBuckets{Share: "under target", Band: "inside", LastTrade: "over 48h"},
		},
		Allowed: []decision.Choice{decision.ChoiceHold, decision.ChoiceBuy},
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
			t.Fatalf("live score ask failed with HTTP %d (%s)", se.Status, HoldCode(err))
		}
		t.Fatalf("live score ask failed: %v (%s)", err, HoldCode(err))
	}
	r := a.Reading
	if a.Model != OpenRouterModel || r == nil || r.ServedBy != OpenRouterServedBy || r.Cached || r.Rubric != RubricScore ||
		len(r.Criteria) != len(Rubrics["weathervane-btc"]) || len(r.Checks) != 0 {
		t.Fatalf("unexpected answer %+v", a)
	}
	if r.CostUSD >= 0.01 {
		t.Fatalf("cost $%.6f is not under $0.01", r.CostUSD)
	}
	t.Logf("model %s served by %s in %s", a.Model, r.ServedBy, elapsed.Round(time.Millisecond))
	t.Logf("choice %s confidence %.4f holdReason %q", a.Choice, a.Confidence, r.HoldReason)
	t.Logf("forward %v", r.Forward)
	t.Logf("reverse %v", r.Reverse)
	for _, c := range r.Criteria {
		e := 0.0
		for i, p := range c.Levels {
			e += float64(i+1) * p
		}
		t.Logf("%s levels %.4f expected level %.3f", c.ID, c.Levels, e)
	}
	t.Logf("cost $%.8f for 2 requests", r.CostUSD)
}
