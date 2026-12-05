package ingest

// SignerKeys returns how many signers the BYO per-signer limiter tracks, for tests.
func (b *BYO) SignerKeys() int {
	b.signers.mu.Lock()
	defer b.signers.mu.Unlock()
	return len(b.signers.buckets)
}

// SetBeforeProposalCommit sets a hook that runs after a proposal's checks and before its commit, for tests.
func (b *BYO) SetBeforeProposalCommit(fn func()) { b.beforeProposalCommit = fn }
