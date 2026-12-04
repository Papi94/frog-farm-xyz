//go:build !unix

package drip

import "os"

// lockDir opens the lock file. Platforms without flock get no cross-process lock; run one drip per state directory.
func lockDir(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
}
