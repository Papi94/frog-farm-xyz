//go:build unix

package drip

import (
	"errors"
	"os"
	"syscall"
)

// lockDir takes an exclusive advisory lock on path, so two drip processes never sign from one hot wallet or write one
// log. The lock is released when the file is closed or the process exits, even after a crash.
func lockDir(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, errors.New("state directory is locked by another drip process")
	}
	return f, nil
}
