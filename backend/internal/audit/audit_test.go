package audit

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

func TestAppendOnlyRedactedRecords(t *testing.T) {
	secret := strings.Repeat("se", 12) // low-entropy fake credential
	path := filepath.Join(t.TempDir(), "audit.jsonl")
	red := &redact.Redactor{}
	red.Add(secret)

	t0 := time.Unix(1_800_000_000, 0).UTC()
	for i, rec := range []Record{
		{Time: t0, Farmhand: "stock-trader", Error: "dial https://rpc.example/" + secret + ": timeout"},
		{Time: t0.Add(time.Hour), Farmhand: "stock-trader", Execution: &exec.Result{Status: exec.StatusConfirmed, Submitted: true, TxHash: "0xabc"}},
	} {
		l, err := Open(path, red) // reopen each time: records must append, never truncate
		if err != nil {
			t.Fatal(err)
		}
		if err := l.Append(rec); err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
		_ = l.Close()
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(b), "\n") != 2 || strings.Contains(string(b), secret) || !strings.Contains(string(b), redact.Placeholder) {
		t.Fatalf("log content:\n%s", b)
	}
	st, _ := os.Stat(path)
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %o", st.Mode().Perm())
	}
	trades, err := Trades(path)
	if err != nil || len(trades) != 1 || !trades[0].Equal(t0.Add(time.Hour)) {
		t.Fatalf("trades %v %v", trades, err)
	}
	if tr, err := Trades(filepath.Join(t.TempDir(), "missing.jsonl")); err != nil || tr != nil {
		t.Fatal("missing log should mean no trades")
	}
}

func TestOpenTightensExistingLogPermissions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "farmhand-audit.jsonl")
	if err := os.WriteFile(path, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	l, err := Open(path, &redact.Redactor{})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("mode %o, want 600", mode)
	}
}

// The tick loop and the reporter worker append to one shared *Log (cmd/farmhand passes the same instance to both).
// Appends from many goroutines must each land as one whole line.
func TestConcurrentAppendsOnOneLogNeverTear(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit.jsonl")
	red := &redact.Redactor{}
	red.Add(strings.Repeat("k", 16))
	l, err := Open(path, red)
	if err != nil {
		t.Fatal(err)
	}
	const writers, each = 32, 40
	// Records larger than a pipe buffer, so a write split by the kernel or an interleaved write would show.
	pad := strings.Repeat("x", 9000)
	var wg sync.WaitGroup
	for w := range writers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range each {
				rec := Record{Farmhand: "stock-trader", Error: fmt.Sprintf("w%03d-i%03d-%s", w, i, pad)}
				if w%2 == 0 {
					rec.Report = &ReportOutcome{Kind: "hold", Status: "dropped", GrantID: strconv.Itoa(w), Sequence: uint64(i + 1)}
				}
				if err := l.Append(rec); err != nil {
					t.Error(err)
					return
				}
			}
		}()
	}
	wg.Wait()
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(b), "\n"), "\n")
	if len(lines) != writers*each {
		t.Fatalf("%d lines, want %d", len(lines), writers*each)
	}
	seen := map[string]bool{}
	for n, line := range lines {
		var rec Record
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("line %d is torn: %v", n, err)
		}
		id, rest, ok := strings.Cut(rec.Error, "-"+pad[:1])
		if !ok || rest != pad[1:] || seen[id] {
			t.Fatalf("line %d holds a damaged or repeated record %q", n, id)
		}
		seen[id] = true
	}
}
