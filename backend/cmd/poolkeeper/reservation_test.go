package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

var (
	resNow   = time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
	resToken = common.HexToAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e")
	swapHash = common.HexToHash("0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a")
)

type fakeReceipts map[common.Hash]*types.Receipt

func (f fakeReceipts) TransactionReceipt(_ context.Context, h common.Hash) (*types.Receipt, error) {
	if r := f[h]; r != nil {
		return r, nil
	}
	return nil, ethereum.NotFound
}

func reservationKeeper(stateFile string) *keeper {
	return &keeper{o: options{stateFile: stateFile}, log: slog.New(slog.NewTextHandler(io.Discard, nil)), clock: func() time.Time { return resNow }}
}

func freshState() *state {
	st := &state{In0: "0", In1: "0"}
	st.rollover(resNow)
	return st
}

func mustLoad(t *testing.T, path string) *state {
	t.Helper()
	st, err := loadState(path)
	if err != nil {
		t.Fatal(err)
	}
	return st
}

// If the reservation cannot be saved, nothing is sent: not the approval, not the swap.
func TestReservationSaveFailureSendsNothing(t *testing.T) {
	k := reservationKeeper(filepath.Join(t.TempDir(), "missing-dir", "state.json"))
	st := freshState()
	called := false
	_, _, err := k.guardedSwap(st, resNow, 0, resToken, big.NewInt(400), "outside-threshold", false,
		func(func(common.Hash, uint64) error) (common.Hash, *big.Int, error) {
			called = true
			return swapHash, new(big.Int), nil
		})
	if err == nil || !strings.Contains(err.Error(), "nothing sent") {
		t.Fatalf("want a reservation save error, got %v", err)
	}
	if called {
		t.Fatal("swap sent although its reservation was never saved")
	}
	if len(st.Pending) != 0 || st.committed(0).Sign() != 0 || st.Swaps != 0 {
		t.Fatalf("state after a refused swap: %+v", st)
	}
}

// The reservation is on disk before the swap is sent, with the swap's hash and nonce before its broadcast; after a
// mined swap it becomes spent input.
func TestReservationSavedBeforeSwapAndFinalised(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	k := reservationKeeper(path)
	st := freshState()
	amount := big.NewInt(400)
	h, _, err := k.guardedSwap(st, resNow, 0, resToken, amount, "outside-threshold", true,
		func(beforeSwap func(common.Hash, uint64) error) (common.Hash, *big.Int, error) {
			disk := mustLoad(t, path)
			if len(disk.Pending) != 1 || disk.Pending[0].Amount != "400" || disk.Pending[0].In != 0 || disk.Pending[0].Tx != "" {
				t.Fatalf("reservation on disk before sending: %+v", disk.Pending)
			}
			if got := disk.committed(0); got.Cmp(amount) != 0 {
				t.Fatalf("on-disk committed %s before the swap, want 400", got)
			}
			if err := beforeSwap(swapHash, 7); err != nil {
				t.Fatal(err)
			}
			disk = mustLoad(t, path)
			if disk.Pending[0].Tx != swapHash.Hex() || disk.Pending[0].Nonce == nil || *disk.Pending[0].Nonce != 7 {
				t.Fatalf("hash and nonce not saved before broadcast: %+v", disk.Pending[0])
			}
			return swapHash, big.NewInt(5), nil
		})
	if err != nil || h != swapHash {
		t.Fatalf("guardedSwap: %s %v", h.Hex(), err)
	}
	for _, s := range []*state{st, mustLoad(t, path)} {
		if len(s.Pending) != 0 || s.spent(0).Cmp(amount) != 0 || s.committed(0).Cmp(amount) != 0 || s.Swaps != 1 {
			t.Fatalf("after the swap: pending %d spent %s swaps %d", len(s.Pending), s.spent(0), s.Swaps)
		}
		if last := s.Runs[len(s.Runs)-1]; last.Outcome != "swapped" || last.Tx != swapHash.Hex() || !last.Capped {
			t.Fatalf("run log: %+v", last)
		}
	}
}

// A failure that proves no tokens moved releases the reservation; an ambiguous one keeps it counted for the day.
func TestReservationSettlesBySendOutcome(t *testing.T) {
	for _, c := range []struct {
		name     string
		signed   bool
		err      error
		reserved bool
	}{
		{"gas cap before signing", false, notBroadcast(errors.New("gas price above the cap")), false},
		{"approval failed", false, swapNotSent(errors.New("approve: estimate: execution reverted")), false},
		{"mined and reverted", true, fmt.Errorf("tx %s %w", swapHash.Hex(), errReverted), false},
		{"revert-like text without the sentinel", true, errors.New("tx 0x5a reverted"), true},
		{"receipt timeout", true, errors.New("no receipt: context deadline exceeded"), true},
		{"send error after signing", true, errors.New("connection reset"), true},
	} {
		t.Run(c.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "state.json")
			k := reservationKeeper(path)
			st := freshState()
			_, _, err := k.guardedSwap(st, resNow, 1, resToken, big.NewInt(250), "outside-threshold", false,
				func(beforeSwap func(common.Hash, uint64) error) (common.Hash, *big.Int, error) {
					if c.signed {
						if err := beforeSwap(swapHash, 3); err != nil {
							t.Fatal(err)
						}
					}
					return common.Hash{}, nil, c.err
				})
			if err == nil {
				t.Fatal("failure not returned")
			}
			for _, s := range []*state{st, mustLoad(t, path)} {
				want := int64(0)
				if c.reserved {
					want = 250
				}
				if got := s.committed(1); got.Int64() != want || s.spent(1).Sign() != 0 || s.Swaps != 0 {
					t.Fatalf("committed %s spent %s swaps %d, want committed %d", got, s.spent(1), s.Swaps, want)
				}
				if c.reserved && (len(s.Pending) != 1 || s.Pending[0].Tx != swapHash.Hex()) {
					t.Fatalf("open reservation: %+v", s.Pending)
				}
			}
		})
	}
}

// If saving the swap's hash fails just before its broadcast, the swap is not broadcast; the reservation saved earlier
// stays on disk (the release cannot be saved either), so the day's cap still counts it.
func TestBeforeBroadcastSaveFailureBlocksBroadcast(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	k := reservationKeeper(path)
	st := freshState()
	broadcast := false
	_, _, err := k.guardedSwap(st, resNow, 0, resToken, big.NewInt(400), "outside-threshold", false,
		func(beforeSwap func(common.Hash, uint64) error) (common.Hash, *big.Int, error) {
			if err := os.Chmod(dir, 0o500); err != nil {
				t.Fatal(err)
			}
			// What sendTx does: a failed beforeBroadcast stops the broadcast.
			if err := beforeSwap(swapHash, 1); err != nil {
				return common.Hash{}, nil, notBroadcast(err)
			}
			broadcast = true
			return swapHash, nil, nil
		})
	if err == nil || broadcast {
		t.Fatalf("broadcast %v, err %v", broadcast, err)
	}
	if len(st.Pending) != 0 {
		t.Fatalf("in memory: %+v", st.Pending)
	}
	if disk := mustLoad(t, path); disk.committed(0).Int64() != 400 || disk.Pending[0].Tx != "" {
		t.Fatalf("on disk: %+v", disk.Pending)
	}
}

// A run that crashed after saving its reservation (or whose post-swap save failed) leaves it in the state file: the
// next run counts it against the cap, refuses an over-cap swap, and settles it once a receipt shows the outcome.
func TestCrashedReservationCountsTowardCap(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	crashed := `{"day":"2026-12-05","in0":"600","in1":"0","gasWeiToday":"0","swapsToday":1,"runs":[],
		"pendingSwaps":[{"day":"2026-12-05","at":"2026-12-05T11:59:00Z","tokenIndex":0,"tokenIn":"` + resToken.Hex() + `",
		"amountIn":"400","tx":"` + swapHash.Hex() + `","nonce":9}]}`
	load := func() *state {
		if err := os.WriteFile(path, []byte(crashed), 0o600); err != nil {
			t.Fatal(err)
		}
		st := mustLoad(t, path)
		st.rollover(resNow)
		return st
	}
	reserve := big.NewInt(10_000) // day cap at 1000 bps: 1000
	st := load()
	if left := dayRemaining(st, 0, reserve, 1_000); left.Sign() != 0 {
		t.Fatalf("day left %s with 600 spent and 400 reserved, want 0", left)
	}
	if amountIn, _ := minBig(big.NewInt(300), big.NewInt(200), dayRemaining(st, 0, reserve, 1_000)); amountIn.Sign() > 0 {
		t.Fatalf("over-cap swap of %s allowed", amountIn)
	}
	if left := dayRemaining(st, 1, reserve, 1_000); left.Int64() != 1_000 {
		t.Fatalf("other token's day left %s", left)
	}

	// No receipt yet: still counted.
	k := reservationKeeper(path)
	k.receipts = fakeReceipts{}
	k.reconcile(context.Background(), st, resNow)
	if len(st.Pending) != 1 || dayRemaining(st, 0, reserve, 1_000).Sign() != 0 {
		t.Fatalf("unsettled reservation dropped: %+v", st.Pending)
	}
	// Mined: finalised as spent, still at the cap.
	k.receipts = fakeReceipts{swapHash: {Status: types.ReceiptStatusSuccessful}}
	k.reconcile(context.Background(), st, resNow)
	if len(st.Pending) != 0 || st.spent(0).Int64() != 1_000 || st.Swaps != 2 || dayRemaining(st, 0, reserve, 1_000).Sign() != 0 {
		t.Fatalf("after a successful receipt: pending %d spent %s swaps %d", len(st.Pending), st.spent(0), st.Swaps)
	}
	// Reverted: released.
	st = load()
	k.receipts = fakeReceipts{swapHash: {Status: types.ReceiptStatusFailed}}
	k.reconcile(context.Background(), st, resNow)
	if len(st.Pending) != 0 || st.spent(0).Int64() != 600 || dayRemaining(st, 0, reserve, 1_000).Int64() != 400 {
		t.Fatalf("after a reverted receipt: pending %d spent %s", len(st.Pending), st.spent(0))
	}
	// A new UTC day starts from zero.
	st = load()
	st.rollover(resNow.Add(24 * time.Hour))
	if len(st.Pending) != 0 || dayRemaining(st, 0, reserve, 1_000).Int64() != 1_000 {
		t.Fatalf("next day: %+v", st.Pending)
	}
}

// State files written before reservations load with none open.
func TestOldStateFileLoads(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	old := `{"day":"2026-12-05","in0":"100","in1":"7","gasWeiToday":"12","swapsToday":2,"runs":[{"at":"2026-12-05T11:00:00Z","outcome":"swapped","tx":"0x01"}]}`
	if err := os.WriteFile(path, []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	st := mustLoad(t, path)
	st.rollover(resNow)
	if st.Pending != nil || st.committed(0).Int64() != 100 || st.committed(1).Int64() != 7 || st.Swaps != 2 {
		t.Fatalf("old state: %+v", st)
	}
	if err := st.save(path); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(path)
	if strings.Contains(string(b), "pendingSwaps") {
		t.Fatalf("empty reservations written: %s", b)
	}
}
