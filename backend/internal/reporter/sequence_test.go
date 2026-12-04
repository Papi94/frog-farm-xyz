package reporter

import (
	"errors"
	"math"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

func TestSequencesPersistAcrossRestarts(t *testing.T) {
	dir := t.TempDir()
	path := SequencePath(filepath.Join(dir, "farmhand-audit.jsonl"))
	op := common.HexToAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8")
	k1 := CounterKey{ChainID: 8453, Vault: vaultAddr, GrantID: big.NewInt(1), Operator: op}
	k2 := CounterKey{ChainID: 8453, Vault: vaultAddr, GrantID: big.NewInt(2), Operator: op}

	s, err := OpenSequences(path)
	if err != nil {
		t.Fatal(err)
	}
	for want := uint64(1); want <= 3; want++ {
		seq, at, err := s.Reserve(k1, 1000+want, math.MaxUint64)
		if err != nil || seq != want || at != 1000+want {
			t.Fatalf("reserve: %d %d %v", seq, at, err)
		}
	}
	if seq, _, _ := s.Reserve(k2, 1000, math.MaxUint64); seq != 1 {
		t.Fatal("grants share a counter")
	}

	// Restart: counters continue, and issuedAt never goes backwards even when the clock does.
	s, err = OpenSequences(path)
	if err != nil {
		t.Fatal(err)
	}
	seq, at, err := s.Reserve(k1, 500, math.MaxUint64)
	if err != nil || seq != 4 || at != 1003 {
		t.Fatalf("after restart: seq %d issuedAt %d err %v", seq, at, err)
	}
	if seq, _, _ := s.Reserve(k2, 2000, math.MaxUint64); seq != 2 {
		t.Fatalf("grant 2 after restart: %d", seq)
	}

	st, err := os.Stat(path)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("sequence file mode %v %v", st.Mode(), err)
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp-") {
			t.Fatalf("temporary file left behind: %s", e.Name())
		}
	}
}

func TestSequenceWriteFailureReservesNothing(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a"+SequenceSuffix)
	k := CounterKey{ChainID: 8453, Vault: vaultAddr, GrantID: big.NewInt(1), Operator: vaultAddr}
	s, _ := OpenSequences(path)
	if _, _, err := s.Reserve(k, 1, math.MaxUint64); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	if _, _, err := s.Reserve(k, 2, math.MaxUint64); err == nil {
		t.Skip("directory permissions are not enforced here")
	}
	if seq, _ := s.Last(k); seq != 1 {
		t.Fatalf("failed write advanced the counter to %d", seq)
	}
	_ = os.Chmod(dir, 0o700)
	if seq, _, err := s.Reserve(k, 3, math.MaxUint64); err != nil || seq != 2 {
		t.Fatalf("after recovery: %d %v", seq, err)
	}
}

func TestCorruptSequenceFileIsNotReset(t *testing.T) {
	path := filepath.Join(t.TempDir(), "x"+SequenceSuffix)
	for _, body := range []string{
		"",
		"{",
		`{"schemaVersion":"2","counters":[]}`,
		`{"schemaVersion":"1","counters":[],"extra":1}`,
		`{"schemaVersion":"1","counters":[{"chainId":8453,"vault":"0x1","grantId":"1","operator":"0x2","sequence":"1","issuedAt":"1"}]}`,
		`{"schemaVersion":"1","counters":[]} {}`,
	} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenSequences(path); err == nil {
			t.Errorf("corrupt file %q accepted", body)
		}
	}
}

// Reserve reserves nothing when the issuedAt it would assign is past the limit, including when the clock went
// backwards and the last issuedAt is past it.
func TestSequenceReserveRefusesIssuedAtAfterLimit(t *testing.T) {
	s, err := OpenSequences(SequencePath(filepath.Join(t.TempDir(), "audit.jsonl")))
	if err != nil {
		t.Fatal(err)
	}
	k := CounterKey{ChainID: 8453, Vault: common.HexToAddress("0x01"), GrantID: big.NewInt(1), Operator: common.HexToAddress("0x02")}
	if seq, at, err := s.Reserve(k, 1000, 1000); err != nil || seq != 1 || at != 1000 {
		t.Fatalf("seq %d, issuedAt %d, err %v", seq, at, err)
	}
	for _, now := range []uint64{1001, 900} { // past the limit; clock went backwards below the last issuedAt
		if _, _, err := s.Reserve(k, now, 999); !errors.Is(err, ErrIssuedAfterLimit) {
			t.Fatalf("now %d: %v", now, err)
		}
	}
	if seq, at := s.Last(k); seq != 1 || at != 1000 {
		t.Fatalf("a refused reservation changed the counter: %d, %d", seq, at)
	}
	reopened, err := OpenSequences(s.Path())
	if err != nil {
		t.Fatal(err)
	}
	if seq, _, err := reopened.Reserve(k, 1000, 2000); err != nil || seq != 2 {
		t.Fatalf("next reservation %d, %v", seq, err)
	}
}

// One Sequences shared by several reporters, as the hosted fleet shares one per vault across its units: Reserve holds
// the store's mutex across the increment and the durable write, so concurrent reservations never hand out a sequence
// twice, and the file ends at the last one for every grant.
func TestSequencesConcurrentReserve(t *testing.T) {
	path := filepath.Join(t.TempDir(), "report-sequences.json")
	s, err := OpenSequences(path)
	if err != nil {
		t.Fatal(err)
	}
	op := common.HexToAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8")
	keys := []CounterKey{
		{ChainID: 296, Vault: vaultAddr, GrantID: big.NewInt(1), Operator: op},
		{ChainID: 296, Vault: vaultAddr, GrantID: big.NewInt(2), Operator: op},
	}
	const per = 25
	got := make([][]uint64, len(keys))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i, k := range keys {
		for range per {
			wg.Add(1)
			go func() {
				defer wg.Done()
				seq, _, err := s.Reserve(k, 1000, math.MaxUint64)
				if err != nil {
					t.Error(err)
					return
				}
				mu.Lock()
				got[i] = append(got[i], seq)
				mu.Unlock()
			}()
		}
	}
	wg.Wait()
	for i := range keys {
		seen := map[uint64]bool{}
		for _, q := range got[i] {
			if seen[q] || q < 1 || q > per {
				t.Fatalf("grant %d: sequence %d repeated or out of range", i+1, q)
			}
			seen[q] = true
		}
	}
	reopened, err := OpenSequences(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range keys {
		if seq, _ := reopened.Last(k); seq != per {
			t.Fatalf("persisted %d, want %d", seq, per)
		}
	}
}
