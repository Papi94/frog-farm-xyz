//go:build !unix

package main

import "os"

// lockState opens the lock file. Platforms without flock get no cross-process lock; run one keeper per state file.
func lockState(stateFile string) (*os.File, error) {
	return os.OpenFile(stateFile+".lock", os.O_RDWR|os.O_CREATE, 0o600)
}
