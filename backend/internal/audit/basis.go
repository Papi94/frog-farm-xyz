package audit

// BasisCheck records one reconciliation of a Farmhand's book of fills with the indexer and, on a mismatch, the
// chain (internal/fills). It holds counts, raw sums, fingerprints, blocks, and fixed outcome codes.
type BasisCheck struct {
	// Trigger is why it ran: pre-sell or new-fill.
	Trigger string `json:"trigger"`
	// Outcome is match, indexer-unreachable, indexer-invalid, indexer-behind, rebuilt-from-chain, chain-read-failed,
	// or no-scan-start. Only match lets a sale go ahead.
	Outcome string   `json:"outcome"`
	Grants  []string `json:"grants"`
	// Book, Indexer, and Chain are each side's totals; Indexer and Chain are set when they were read.
	Book    BasisTotals  `json:"book"`
	Indexer *BasisTotals `json:"indexer,omitempty"`
	Chain   *BasisTotals `json:"chain,omitempty"`
	// IndexedBlock is the indexer's processed block; CheckpointBlock the last agreed checkpoint's block.
	IndexedBlock    uint64 `json:"indexedBlock,omitempty"`
	CheckpointBlock uint64 `json:"checkpointBlock,omitempty"`
	// ScanFrom and ScanTo bound the eth_getLogs rebuild, when one ran.
	ScanFrom uint64 `json:"scanFrom,omitempty"`
	ScanTo   uint64 `json:"scanTo,omitempty"`
	Detail   string `json:"detail,omitempty"`
}

// BasisTotals are a fill count, the rolling fingerprint of the fill transaction hashes, and the raw amountIn and
// amountOut sums per grant, as decimal strings.
type BasisTotals struct {
	Count       int               `json:"count"`
	Fingerprint string            `json:"fingerprint"`
	In          map[string]string `json:"in,omitempty"`
	Out         map[string]string `json:"out,omitempty"`
}

// Position is the cost basis behind a VerifyBasis strategy's numbers on a tick: the totals of its own fills and, when
// they changed since the last record or the tick sells, the fills themselves with their transactions, so a reader can
// show the trades the number is based on. The indexer's GET /v1/vaults/{vault}/fills serves the same list.
type Position struct {
	Fills       int       `json:"fills"`
	Fingerprint string    `json:"fingerprint"`
	List        []PosFill `json:"list,omitempty"`
}

// PosFill is one fill behind a position.
type PosFill struct {
	Side   string `json:"side"`
	Paid   string `json:"paid"`
	Got    string `json:"got"`
	TxHash string `json:"txHash"`
	Block  uint64 `json:"block,omitempty"`
	Time   string `json:"time"`
}

// PendingCheck records the receipts read for trades whose outcome was not known: how many were checked, landed as
// fills, failed (reverted or without an Executed event of the unit's grants), were replaced (no receipt, and the
// operator's mined nonce passed theirs, so they can never land), and are still unknown.
type PendingCheck struct {
	Checked  int `json:"checked"`
	Landed   int `json:"landed,omitempty"`
	Failed   int `json:"failed,omitempty"`
	Replaced int `json:"replaced,omitempty"`
	Unknown  int `json:"unknown,omitempty"`
}
