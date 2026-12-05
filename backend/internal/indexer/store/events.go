package store

import (
	"errors"
	"fmt"
	"math/big"
	"strings"

	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// factoryABIJSON is the one FrogVaultFactory event the indexer follows.
const factoryABIJSON = `[{"type":"event","name":"VaultCreated","anonymous":false,"inputs":[` +
	`{"name":"owner","type":"address","indexed":true},{"name":"vault","type":"address","indexed":true}]}]`

var factoryABI = func() abi.ABI {
	a, err := abi.JSON(strings.NewReader(factoryABIJSON))
	if err != nil {
		panic(fmt.Sprintf("store: parse factory ABI: %v", err))
	}
	return a
}()

// VaultCreatedTopic is topic 0 of FrogVaultFactory.VaultCreated.
var VaultCreatedTopic = factoryABI.Events["VaultCreated"].ID

// Vault events the indexer follows. OwnershipTransferred keeps "vaults by owner" correct after an Ownable2Step
// transfer; the vault's constructor also emits it. AdapterSet marks settings-only updates, which re-enable the current
// adapter; GrantCreated marks hires. Both are owner-only, and the follower reads the settings suffix of their
// transactions. Withdrawn is an owner withdrawal, one of the vault's money facts (money.go).
const (
	evTokenSet                = "TokenSet"
	evTokenProtectionWeakened = "TokenProtectionWeakened"
	evGrantCreated            = "GrantCreated"
	evGrantRateLimitSet       = "GrantRateLimitSet"
	evGrantRevoked            = "GrantRevoked"
	evExecuted                = "Executed"
	evOwnerCallExecuted       = "OwnerCallExecuted"
	evOwnershipTransferred    = "OwnershipTransferred"
	evAdapterSet              = "AdapterSet"
	evWithdrawn               = "Withdrawn"
)

var vaultEventNames = []string{
	evTokenSet, evTokenProtectionWeakened, evGrantCreated, evGrantRateLimitSet, evGrantRevoked, evExecuted, evOwnerCallExecuted,
	evOwnershipTransferred, evAdapterSet, evWithdrawn,
}

var vaultEventByID = func() map[common.Hash]string {
	m := map[common.Hash]string{}
	for _, n := range vaultEventNames {
		ev, ok := vault.ABI.Events[n]
		if !ok {
			panic("store: vault ABI has no event " + n)
		}
		m[ev.ID] = n
	}
	return m
}()

// VaultEventTopics returns topic 0 of every followed vault event.
func VaultEventTopics() []common.Hash {
	out := make([]common.Hash, 0, len(vaultEventNames))
	for _, n := range vaultEventNames {
		out = append(out, vault.ABI.Events[n].ID)
	}
	return out
}

var errLayout = errors.New("unexpected event layout")

func unpack(name string, l RawLog, topics int) ([]any, error) {
	if len(l.Topics) != topics {
		return nil, errLayout
	}
	ev := vault.ABI.Events[name]
	vals, err := ev.Inputs.NonIndexed().Unpack(l.Data)
	if err != nil {
		return nil, err
	}
	return vals, nil
}

func topicAddress(h common.Hash) (common.Address, error) {
	// An indexed address is left-padded with zeros. Anything else was not emitted by FrogVault.
	if new(big.Int).SetBytes(h[:12]).Sign() != 0 {
		return common.Address{}, errLayout
	}
	return common.BytesToAddress(h[12:]), nil
}

func asAddress(v any) (common.Address, error) {
	a, ok := v.(common.Address)
	if !ok {
		return common.Address{}, errLayout
	}
	return a, nil
}

func asBig(v any) (*big.Int, error) {
	b, ok := v.(*big.Int)
	if !ok || b == nil {
		return nil, errLayout
	}
	return b, nil
}

func asBool(v any) (bool, error) {
	b, ok := v.(bool)
	if !ok {
		return false, errLayout
	}
	return b, nil
}
