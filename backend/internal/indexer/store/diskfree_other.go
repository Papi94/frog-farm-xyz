//go:build !(linux || darwin)

package store

import "errors"

// freeBytes is unsupported here; StorageLimits.MaxLogBytes still applies.
func freeBytes(string) (int64, error) {
	return 0, errors.New("store: free space is unknown on this platform")
}
