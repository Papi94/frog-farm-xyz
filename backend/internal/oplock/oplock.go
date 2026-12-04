// Package oplock keeps two farmhand processes from signing for the same operator on one host. Two signers sharing
// an operator key would race on nonces and could both spend one rate-limit window, so a signing farmhand takes an
// exclusive lock named after its chain and operator before it starts, and holds it until it exits.
package oplock

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/ethereum/go-ethereum/common"
)

// ErrHeld means another process holds the lock.
var ErrHeld = errors.New("another farmhand process holds this operator")

// Lock is a held operator lock.
type Lock struct {
	f    *os.File
	path string
}

// Path returns the lock file path for an operator on a chain inside dir.
func Path(dir string, chainID uint64, operator common.Address) string {
	return filepath.Join(dir, fmt.Sprintf("farmhand-%d-%s.lock", chainID, strings.ToLower(operator.Hex())))
}

// Acquire takes the lock for operator on chainID in dir. It fails with ErrHeld when another process holds it. The
// lock is advisory (flock) and is released when the process exits, even after a crash, so a stale file never blocks a
// restart. The file records the holder's process ID for diagnosis only.
func Acquire(dir string, chainID uint64, operator common.Address) (*Lock, error) {
	if dir == "" {
		return nil, errors.New("operator lock needs a directory")
	}
	if operator == (common.Address{}) {
		return nil, errors.New("operator lock needs an operator address")
	}
	p := Path(dir, chainID, operator)
	f, err := os.OpenFile(p, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open operator lock: %w", err)
	}
	if err := lockFile(f); err != nil {
		f.Close()
		if errors.Is(err, ErrHeld) {
			return nil, fmt.Errorf("%w (%s)", ErrHeld, p)
		}
		return nil, fmt.Errorf("lock %s: %w", p, err)
	}
	if err := f.Truncate(0); err == nil {
		_, _ = f.WriteAt([]byte(strconv.Itoa(os.Getpid())+"\n"), 0)
	}
	return &Lock{f: f, path: p}, nil
}

// Path returns the lock file path.
func (l *Lock) Path() string { return l.path }

// Release drops the lock. The file stays, so the next holder reuses it.
func (l *Lock) Release() error {
	if l == nil || l.f == nil {
		return nil
	}
	err := unlockFile(l.f)
	if cerr := l.f.Close(); err == nil {
		err = cerr
	}
	l.f = nil
	return err
}
