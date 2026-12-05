//go:build unix

package main

import (
	"fmt"
	"os"
	"syscall"
)

// lockState takes an exclusive advisory lock beside the state file, so two keeper runs for one pool never overlap.
// The lock is released when the file is closed or the process exits, even after a crash.
func lockState(stateFile string) (*os.File, error) {
	p := stateFile + ".lock"
	f, err := os.OpenFile(p, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open state lock: %w", err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, fmt.Errorf("another poolkeeper run holds %s: %w", p, err)
	}
	return f, nil
}
