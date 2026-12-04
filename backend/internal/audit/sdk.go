package audit

import "github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"

// SDKTick records an SDK strategy's tick: the engine's outcome, with its intent, typed reasons, sized order, journal
// line, state (Outcome.State, such as waiting or paused), watch lines (Outcome.Watch, what would make it act next),
// and context fields, and how each signal fetch went. The signed v2 report is built from these. Fetch statuses hold fixed categories only, never error text.
type SDKTick struct {
	Outcome sdk.Outcome       `json:"outcome"`
	Fetches []sdk.FetchStatus `json:"fetches,omitempty"`
	// Basis is the reconciliation of the book's fills that ran on this tick, if any.
	Basis *BasisCheck `json:"basis,omitempty"`
	// Pending records the receipts read for trades whose outcome was not known, if any.
	Pending *PendingCheck `json:"pending,omitempty"`
	// Position is the cost basis behind a VerifyBasis strategy's numbers.
	Position *Position `json:"position,omitempty"`
}
