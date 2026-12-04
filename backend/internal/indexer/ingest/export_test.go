package ingest

// SignerKeys returns how many signers the BYO per-signer limiter tracks, for tests.
func (b *BYO) SignerKeys() int {
	b.signers.mu.Lock()
	defer b.signers.mu.Unlock()
	return len(b.signers.buckets)
}
