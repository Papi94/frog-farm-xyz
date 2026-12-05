package store

import "github.com/ethereum/go-ethereum/common"

// Adapter watch statuses, as proposals.v1 adapterWatch and adapters.v1 serve them.
const (
	AdapterUnchecked = "unchecked"
	AdapterOK        = "ok"
	AdapterChanged   = "adapter-changed"
)

// AdapterWatch is the codehash watch on one adapter: the codehash a change is measured against, the latest read,
// and the status.
type AdapterWatch struct {
	Adapter          string       `json:"adapter"`
	Codehash         *common.Hash `json:"codehash"`
	ObservedCodehash *common.Hash `json:"observedCodehash"`
	CheckedAt        *string      `json:"checkedAt"`
	Status           string       `json:"status"`
}
