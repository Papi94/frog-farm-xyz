package ingest

import (
	"fmt"
	"testing"
	"time"
)

// The signer table bound behind MinBYOSigners, checked on the limiter itself (ratelimit.go: at capacity it drops
// fully refilled buckets, then refuses a new key if still full). The BYO handler admits only gated signers to this
// table; these tests assume the worst case anyway, where every globally admitted request comes from an attacker key.

type limiterSim struct {
	now            time.Time
	global, signer *limiter
}

func newLimiterSim(signerPerMinute, signerBurst, maxSigners, globalPerMinute, globalBurst int) *limiterSim {
	s := &limiterSim{now: time.Unix(1_800_000_000, 0)}
	clock := func() time.Time { return s.now }
	s.global = newLimiter(globalPerMinute, globalBurst, 1, clock)
	s.signer = newLimiter(signerPerMinute, signerBurst, maxSigners, clock)
	return s
}

// flood runs an attacker for d at the full global rate, stepping the clock by step. Each attacker key spends up to
// perKey tokens before the next fresh key. A legitimate fresh key tries every legitEvery steps when the global bucket
// has a token for it. It returns how often a legitimate key passed the global bucket but was refused by the signer
// table.
func (s *limiterSim) flood(d, step time.Duration, perKey, legitEvery int) (lockedOut, legitTries int) {
	key, used, steps := 0, 0, 0
	for end := s.now.Add(d); s.now.Before(end); s.now = s.now.Add(step) {
		steps++
		if steps%legitEvery == 0 {
			if ok, _ := s.global.allow("all"); ok {
				legitTries++
				if ok, _ := s.signer.allow(fmt.Sprintf("legit-%d", steps)); !ok {
					lockedOut++
				}
			}
		}
		for {
			if ok, _ := s.global.allow("all"); !ok {
				break
			}
			if used == perKey {
				key, used = key+1, 0
			}
			s.signer.allow(fmt.Sprintf("attacker-%d", key))
			used++
		}
	}
	return lockedOut, legitTries
}

func TestSignerTableBoundHolds(t *testing.T) {
	for _, l := range []struct{ spm, sb, gpm, gb int }{
		{12, 6, 300, 60}, // the defaults
		{12, 12, 300, 60},
		{1, 2, 60, 10},
		{600, 100, 6000, 1000},
	} {
		min := MinBYOSigners(l.spm, l.sb, l.gpm, l.gb)
		for _, perKey := range []int{1, 2, l.sb} {
			s := newLimiterSim(l.spm, l.sb, min, l.gpm, l.gb)
			locked, tries := s.flood(15*time.Minute, 50*time.Millisecond, perKey, 37)
			if tries == 0 || locked != 0 {
				t.Errorf("limits %+v, %d tokens per attacker key: %d of %d fresh signers locked out at maxSigners %d",
					l, perKey, locked, tries, min)
			}
		}
	}
}

// TestSignerTableBoundIsTight is the control. A key that spent d tokens stays partial for d/12 minutes, so in steady
// state an attacker at 300 requests a minute keeps about 300/12 = 25 keys partial, however it spreads its tokens.
// A table of 20 is below that, so the same flood locks fresh signers out and the test above can fail.
// MinBYOSigners (360 here) is far above it: it rounds the refill up to a whole minute and adds the global burst.
func TestSignerTableBoundIsTight(t *testing.T) {
	s := newLimiterSim(12, 6, 20, 300, 60)
	if locked, _ := s.flood(5*time.Minute, 50*time.Millisecond, 6, 37); locked == 0 {
		t.Fatal("a table half the bound never locked a fresh signer out; the bound test cannot detect a regression")
	}
}

// TestSignerTableRecoversAfterRefill fills the table to capacity with distinct signers, then shows a fresh signer is
// refused while they are all partial and admitted once they have refilled.
func TestSignerTableRecoversAfterRefill(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	l := newLimiter(12, 6, 100, func() time.Time { return now })
	for i := 0; i < 100; i++ {
		if ok, _ := l.allow(fmt.Sprintf("stranger-%d", i)); !ok {
			t.Fatalf("stranger %d refused before the table was full", i)
		}
	}
	if ok, _ := l.allow("legit"); ok {
		t.Fatal("a full table of partial buckets admitted a new key")
	}
	now = now.Add(5 * time.Second) // one token back of the one spent: refilled at 12 a minute
	if ok, _ := l.allow("legit"); !ok {
		t.Fatal("a fresh signer was refused after the strangers' buckets refilled")
	}
	if len(l.buckets) != 1 {
		t.Fatalf("%d buckets after pruning, want only the fresh signer's", len(l.buckets))
	}
}
