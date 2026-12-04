//go:build !unix

package oplock

import (
	"errors"
	"os"
)

// Platforms without flock cannot hold a cross-process lock, so signing farmhands refuse to start there.
func lockFile(*os.File) error {
	return errors.New("operator locks need flock; run signing farmhands on a Unix host")
}

func unlockFile(*os.File) error { return nil }
