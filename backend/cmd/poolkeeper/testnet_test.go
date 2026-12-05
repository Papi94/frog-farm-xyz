package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// chainConfig writes the Base Sepolia chain config with chainId and rpcUrl replaced.
func chainConfig(t *testing.T, chainID uint64, rpcURL string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "config", "base-sepolia.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	m["chainId"], m["rpcUrl"] = chainID, rpcURL
	delete(m, "mirrorUrl")
	out, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "chain.json")
	if err := os.WriteFile(p, out, 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestRequireTestnet(t *testing.T) {
	for _, id := range []uint64{84532, 296} {
		if err := requireTestnet(id); err != nil {
			t.Errorf("chain %d: %v", id, err)
		}
	}
	for _, id := range []uint64{8453, 1, 295, 0, 11155111} {
		if err := requireTestnet(id); err == nil || !strings.Contains(err.Error(), "TESTNET ONLY") {
			t.Errorf("chain %d: want TESTNET ONLY refusal, got %v", id, err)
		}
	}
}

// TestRunRefusesNonTestnetBeforeAnyUse checks that run() refuses a mainnet chain config before it dials the RPC or
// reads the key, and that an allowed testnet gets past the guard (to the RPC, which here is a local fake).
func TestRunRefusesNonTestnetBeforeAnyUse(t *testing.T) {
	var calls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		http.Error(w, "fake rpc", http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	// A key file that does not exist: reading it would fail with a different error.
	t.Setenv("KEEPER_KEY_FILE", filepath.Join(t.TempDir(), "missing.key"))
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	for _, id := range []uint64{8453, 1, 295} {
		calls.Store(0)
		state := filepath.Join(t.TempDir(), "state.json")
		o := options{chainConfig: chainConfig(t, id, srv.URL), stateFile: state}
		err := run(ctx, o, logger)
		if err == nil || !strings.Contains(err.Error(), "TESTNET ONLY") {
			t.Fatalf("chain %d: want TESTNET ONLY refusal, got %v", id, err)
		}
		if n := calls.Load(); n != 0 {
			t.Fatalf("chain %d: %d RPC calls before the refusal", id, n)
		}
		if _, err := os.Stat(state); !os.IsNotExist(err) {
			t.Fatalf("chain %d: state file touched", id)
		}
	}
	for _, id := range []uint64{84532, 296} {
		calls.Store(0)
		o := options{chainConfig: chainConfig(t, id, srv.URL), stateFile: filepath.Join(t.TempDir(), "state.json")}
		err := run(ctx, o, logger)
		if err == nil || strings.Contains(err.Error(), "TESTNET ONLY") {
			t.Fatalf("chain %d: want past the guard (fake RPC error), got %v", id, err)
		}
		if calls.Load() == 0 {
			t.Fatalf("chain %d: never reached the RPC", id)
		}
	}
}

func TestLockStateRefusesSecondRun(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state.json")
	first, err := lockState(state)
	if err != nil {
		t.Fatal(err)
	}
	if second, err := lockState(state); err == nil {
		second.Close()
		t.Fatal("second lock on the same state file succeeded")
	} else if !strings.Contains(err.Error(), "another poolkeeper run") {
		t.Fatalf("unexpected error: %v", err)
	}
	first.Close()
	again, err := lockState(state)
	if err != nil {
		t.Fatalf("lock after release: %v", err)
	}
	again.Close()
}
