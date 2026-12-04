package audit

import "github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"

// SDKTick records an SDK strategy's tick: the engine's outcome, with its intent, typed reasons, sized order, and
// journal line, and how each signal fetch went. Fetch statuses hold fixed categories only, never error text.
type SDKTick struct {
	Outcome sdk.Outcome       `json:"outcome"`
	Fetches []sdk.FetchStatus `json:"fetches,omitempty"`
}
