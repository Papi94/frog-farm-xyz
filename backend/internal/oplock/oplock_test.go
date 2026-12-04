package oplock

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

var (
	opA = common.HexToAddress("0x8959eCE1CC5B6B330598141D82258E96c45Fd05b")
	opB = common.HexToAddress("0x2000000000000000000000000000000000000002")
)

func TestSecondHolderRefused(t *testing.T) {
	dir := t.TempDir()
	l, err := Acquire(dir, 296, opA)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(l.Path(), "farmhand-296-0x8959ece1cc5b6b330598141d82258e96c45fd05b.lock") {
		t.Fatalf("path %s", l.Path())
	}
	if st, err := os.Stat(l.Path()); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("lock file mode %v %v", st, err)
	}
	// flock locks belong to the open file description, so a second open in this process conflicts like another
	// process would.
	if _, err := Acquire(dir, 296, opA); !errors.Is(err, ErrHeld) {
		t.Fatalf("second holder: %v", err)
	}
	// Other operators and other chains are independent.
	other, err := Acquire(dir, 296, opB)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Release()
	chain, err := Acquire(dir, 84532, opA)
	if err != nil {
		t.Fatal(err)
	}
	defer chain.Release()
	if err := l.Release(); err != nil {
		t.Fatal(err)
	}
	again, err := Acquire(dir, 296, opA)
	if err != nil {
		t.Fatalf("after release: %v", err)
	}
	_ = again.Release()
}

// TestHeldAcrossProcesses runs a child process that tries to take a lock this process holds.
func TestHeldAcrossProcesses(t *testing.T) {
	if dir := os.Getenv("OPLOCK_CHILD_DIR"); dir != "" {
		if _, err := Acquire(dir, 296, opA); errors.Is(err, ErrHeld) {
			os.Exit(3)
		}
		os.Exit(0)
	}
	dir := t.TempDir()
	l, err := Acquire(dir, 296, opA)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestHeldAcrossProcesses$")
	cmd.Env = append(os.Environ(), "OPLOCK_CHILD_DIR="+dir)
	err = cmd.Run()
	var ee *exec.ExitError
	if !errors.As(err, &ee) || ee.ExitCode() != 3 {
		t.Fatalf("child did not see the lock held: %v", err)
	}
	_ = l.Release()
	cmd = exec.Command(os.Args[0], "-test.run=^TestHeldAcrossProcesses$")
	cmd.Env = append(os.Environ(), "OPLOCK_CHILD_DIR="+dir)
	if err := cmd.Run(); err != nil {
		t.Fatalf("child could not take a released lock: %v", err)
	}
}

func TestAcquireValidates(t *testing.T) {
	if _, err := Acquire("", 296, opA); err == nil {
		t.Fatal("empty dir accepted")
	}
	if _, err := Acquire(t.TempDir(), 296, common.Address{}); err == nil {
		t.Fatal("zero operator accepted")
	}
	var nilLock *Lock
	if err := nilLock.Release(); err != nil {
		t.Fatal(err)
	}
}
