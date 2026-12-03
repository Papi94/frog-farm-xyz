package audit

import (
	"os"
	"path/filepath"
	"strings"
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
