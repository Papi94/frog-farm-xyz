package rangeorder

import (
	"context"
	"crypto/ecdsa"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// KeeperVault is one vault the keeper follows, scanned from StartBlock (the vault's deployment or the first
// position grant).
type KeeperVault struct {
	Vault      PositionVault
	StartBlock uint64
}

// Keeper is the permissionless range-order keeper. It holds no vault permission: its sender is restricted to
// closeCrossed and unwind, which the vault lets anyone call and which only ever pay the vault itself. Every pass it
// lists each followed vault's open positions from PositionOpened minus PositionClosed, reads positionStatus,
// collects fully crossed orders with closeCrossed, and unwinds orders the vault says are eligible (a simulated
// unwind succeeds: aged, revoked, expired, venue disabled, or token disallowed). Only a contract revert counts as
// "not eligible": a simulation or send that fails for any other reason fails the pass. After a pass in which every
// read, simulation, and send got an answer from the chain it signs and publishes a heartbeat; runners refuse to place
// orders when that heartbeat is stale (R36).
type Keeper struct {
	ChainID uint64
	Vaults  []KeeperVault
	// Sender must be restricted to KeeperSelectors; NewKeeper checks it.
	Sender TxSender
	// Key signs the heartbeat. It is the same gas-only key the sender uses.
	Key    *ecdsa.PrivateKey
	DryRun bool
	Now    func() time.Time
	// Publish stores the signed heartbeat (a file, the health endpoint, or both).
	Publish func([]byte) error
	// Balance, when set, reads the keeper's gas balance; a pass below MinBalanceWei publishes no heartbeat, because
	// a keeper that cannot pay for gas cannot collect.
	Balance       func(ctx context.Context) (*big.Int, error)
	MinBalanceWei *big.Int

	scanned map[int]uint64              // vault index → last scanned block
	open    map[int]map[string]*big.Int // vault index → open position ids
}

// PassResult counts one pass's work.
type PassResult struct {
	Block     uint64
	Positions int
	Collected int // closeCrossed sent (or would be, in a dry run)
	Unwound   int // unwind sent (or would be, in a dry run)
	Failed    int // sends that failed or reverted; retried next pass
}

// keeperGuard refuses any call but closeCrossed and unwind, whatever sender it wraps.
type keeperGuard struct{ TxSender }

func (g keeperGuard) check(data []byte) error {
	if len(data) < 4 || !KeeperSelectors()[[4]byte(data[:4])] {
		return ErrSelectorNotAllowed
	}
	return nil
}

func (g keeperGuard) Simulate(ctx context.Context, to common.Address, data []byte) error {
	if err := g.check(data); err != nil {
		return err
	}
	return g.TxSender.Simulate(ctx, to, data)
}

func (g keeperGuard) Send(ctx context.Context, to common.Address, data []byte, attempt int) (Receipt, error) {
	if err := g.check(data); err != nil {
		return Receipt{}, err
	}
	return g.TxSender.Send(ctx, to, data, attempt)
}

// CheckKeeperSender verifies that an EthSender cannot sign anything but closeCrossed and unwind. The keeper also
// wraps every sender in the same allowlist, so this is a second, configuration-level check.
func CheckKeeperSender(s TxSender) error {
	es, ok := s.(*EthSender)
	if !ok {
		return nil
	}
	if len(es.Allowed) == 0 {
		return errors.New("keeper sender must be restricted to closeCrossed and unwind")
	}
	want := KeeperSelectors()
	for sel := range es.Allowed {
		if !want[sel] {
			return errors.New("keeper sender allows a call other than closeCrossed and unwind")
		}
	}
	return nil
}

func (k *Keeper) now() time.Time {
	if k.Now != nil {
		return k.Now()
	}
	return time.Now()
}

// Pass runs once over every followed vault.
func (k *Keeper) Pass(ctx context.Context) (PassResult, error) {
	var res PassResult
	if k.Key == nil || k.Sender == nil {
		return res, errors.New("keeper needs a key and a sender")
	}
	if crypto.PubkeyToAddress(k.Key.PublicKey) != k.Sender.From() {
		return res, errors.New("keeper heartbeat key differs from the sending key")
	}
	if err := CheckKeeperSender(k.Sender); err != nil {
		return res, err
	}
	if k.scanned == nil {
		k.scanned, k.open = map[int]uint64{}, map[int]map[string]*big.Int{}
	}
	sender := keeperGuard{k.Sender}
	readErr := error(nil)
	for i, kv := range k.Vaults {
		if err := k.vaultPass(ctx, sender, i, kv, &res); err != nil && readErr == nil {
			readErr = fmt.Errorf("vault %s: %w", kv.Vault.Address().Hex(), err)
		}
	}
	if readErr != nil {
		return res, readErr
	}
	if k.Balance != nil && k.MinBalanceWei != nil {
		bal, err := k.Balance(ctx)
		if err != nil {
			return res, fmt.Errorf("balance: %w", err)
		}
		if bal.Cmp(k.MinBalanceWei) < 0 {
			return res, errors.New("keeper gas balance below the minimum; heartbeat withheld")
		}
	}
	if k.Publish != nil {
		hb, err := SignHeartbeat(Heartbeat{ChainID: k.ChainID, Keeper: k.Sender.From(), IssuedAt: k.now().Unix(),
			Block: res.Block, Vaults: len(k.Vaults), Positions: res.Positions, DryRun: k.DryRun}, k.Key)
		if err != nil {
			return res, err
		}
		if err := k.Publish(hb); err != nil {
			return res, fmt.Errorf("publish heartbeat: %w", err)
		}
	}
	return res, nil
}

func (k *Keeper) vaultPass(ctx context.Context, sender TxSender, i int, kv KeeperVault, res *PassResult) error {
	latest, err := kv.Vault.LatestBlock(ctx)
	if err != nil {
		return err
	}
	res.Block = max(res.Block, latest)
	from := kv.StartBlock
	if s, ok := k.scanned[i]; ok {
		from = s + 1
	}
	if k.open[i] == nil {
		k.open[i] = map[string]*big.Int{}
	}
	if from <= latest {
		ev, err := kv.Vault.Events(ctx, from, latest, nil)
		if err != nil {
			return err
		}
		for _, o := range ev.Opened {
			k.open[i][o.PositionID.String()] = o.PositionID
		}
		for _, c := range ev.Closed {
			delete(k.open[i], c.PositionID.String())
		}
		k.scanned[i] = latest
	}
	ids := make([]*big.Int, 0, len(k.open[i]))
	for _, id := range k.open[i] {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(a, b int) bool { return ids[a].Cmp(ids[b]) < 0 })
	for _, id := range ids {
		st, err := kv.Vault.PositionStatus(ctx, id)
		if err != nil {
			return err
		}
		switch st.State {
		case StatusClosed, StatusRemovedByOwner, StatusNone:
			delete(k.open[i], id.String())
			continue
		}
		res.Positions++
		var data []byte
		crossed := st.State == StatusCrossed
		if crossed {
			data, err = kv.Vault.CloseCrossedCall(id)
		} else {
			data, err = kv.Vault.UnwindCall(id)
		}
		if err != nil {
			return err
		}
		if err := sender.Simulate(ctx, kv.Vault.Address(), data); err != nil {
			if IsRevert(err) {
				continue // the vault says not eligible now (or not crossed after all); nothing to do
			}
			// Could not ask: a keeper that cannot simulate cannot collect, so the pass fails and no heartbeat is
			// published.
			return fmt.Errorf("simulate position %s: %w", id, err)
		}
		if crossed {
			res.Collected++
		} else {
			res.Unwound++
		}
		if k.DryRun {
			continue
		}
		r, err := sender.Send(ctx, kv.Vault.Address(), data, 0)
		switch {
		case err != nil && !IsRevert(err):
			// Not a contract answer: the node is unreachable or the receipt never came. Withhold the heartbeat.
			return fmt.Errorf("send for position %s: %w", id, err)
		case err != nil, !r.Success:
			// The vault refused it, for example because someone else closed the position first. Retried next pass.
			res.Failed++
			continue
		}
		delete(k.open[i], id.String())
	}
	return nil
}
