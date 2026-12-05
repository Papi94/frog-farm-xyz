package main

import (
	"encoding/json"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"time"

	"github.com/ethereum/go-ethereum/common"
)

// maxRuns bounds the run history kept in the state file.
const maxRuns = 300

// state is the keeper's state file: the UTC day's input totals per pool token, for the daily cap, and recent runs.
type state struct {
	Day string `json:"day"`
	In0 string `json:"in0"`
	In1 string `json:"in1"`
	// GasWei is the ETH spent on gas today, L1 data fee included.
	GasWei string   `json:"gasWeiToday"`
	Swaps  int      `json:"swapsToday"`
	Runs   []runLog `json:"runs"`
	// Pending are swaps reserved against the day's cap and saved before anything was sent, and not yet settled: a
	// swap whose outcome is unknown (a crash, a failed save, a receipt timeout) keeps counting as spent for its day,
	// so no later run can exceed the cap. Absent in state files written before reservations; they load as none.
	Pending []*reservation `json:"pendingSwaps,omitempty"`
}

// reservation is one swap's input, counted against the daily cap from before the swap is sent until it settles.
type reservation struct {
	Day   string `json:"day"`
	At    string `json:"at"`
	In    int    `json:"tokenIndex"`
	Token string `json:"tokenIn"`
	// Amount is the swap's amountIn, in the token's raw units.
	Amount string `json:"amountIn"`
	// Tx and Nonce are the signed swap's hash and nonce, saved before it is broadcast, so a later run can settle the
	// reservation from its receipt.
	Tx    string  `json:"tx,omitempty"`
	Nonce *uint64 `json:"nonce,omitempty"`
}

func (r *reservation) amount() *big.Int {
	v, ok := new(big.Int).SetString(r.Amount, 10)
	if !ok {
		return new(big.Int)
	}
	return v
}

type runLog struct {
	At      string `json:"at"`
	Outcome string `json:"outcome"`
	Reason  string `json:"reason,omitempty"`
	Tx      string `json:"tx,omitempty"`
	Capped  bool   `json:"capped,omitempty"`
}

func loadState(path string) (*state, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return &state{In0: "0", In1: "0"}, nil
	}
	if err != nil {
		return nil, err
	}
	var s state
	if err := json.Unmarshal(b, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// rollover starts a new UTC day's totals. A reservation counts toward the day it was made on, so earlier days' are
// dropped with their totals.
func (s *state) rollover(now time.Time) {
	day := now.UTC().Format(time.DateOnly)
	if s.Day != day {
		s.Day, s.In0, s.In1, s.GasWei, s.Swaps = day, "0", "0", "0", 0
	}
	kept := s.Pending[:0]
	for _, r := range s.Pending {
		if r.Day == day {
			kept = append(kept, r)
		}
	}
	s.Pending = kept
}

// committed is today's input of token i that counts against the daily cap: settled swaps plus open reservations.
func (s *state) committed(i int) *big.Int {
	v := s.spent(i)
	for _, r := range s.Pending {
		if r.In == i && r.Day == s.Day {
			v.Add(v, r.amount())
		}
	}
	return v
}

// reserve adds an open reservation for a swap of amount of token i (at address token) to the state, in memory.
func (s *state) reserve(now time.Time, i int, token common.Address, amount *big.Int) *reservation {
	r := &reservation{Day: s.Day, At: now.UTC().Format(time.RFC3339), In: i, Token: token.Hex(), Amount: amount.String()}
	s.Pending = append(s.Pending, r)
	return r
}

// release removes a reservation whose swap is known never to have moved tokens: never broadcast, or reverted.
func (s *state) release(r *reservation) {
	for j, p := range s.Pending {
		if p == r {
			s.Pending = append(s.Pending[:j], s.Pending[j+1:]...)
			return
		}
	}
}

// finalise turns a reservation whose swap succeeded into spent input.
func (s *state) finalise(r *reservation) {
	s.release(r)
	s.addSpent(r.In, r.amount())
}

func (s *state) spent(i int) *big.Int {
	v, ok := new(big.Int).SetString([]string{s.In0, s.In1}[i], 10)
	if !ok {
		return new(big.Int)
	}
	return v
}

func (s *state) gas() *big.Int {
	v, ok := new(big.Int).SetString(s.GasWei, 10)
	if !ok {
		return new(big.Int)
	}
	return v
}

func (s *state) addGas(wei *big.Int) {
	if wei != nil {
		s.GasWei = new(big.Int).Add(s.gas(), wei).String()
	}
}

func (s *state) addSpent(i int, amount *big.Int) {
	v := new(big.Int).Add(s.spent(i), amount).String()
	if i == 0 {
		s.In0 = v
	} else {
		s.In1 = v
	}
	s.Swaps++
}

func (s *state) record(now time.Time, outcome, reason string, tx *common.Hash, capped bool) {
	r := runLog{At: now.UTC().Format(time.RFC3339), Outcome: outcome, Reason: reason, Capped: capped}
	if tx != nil {
		r.Tx = tx.Hex()
	}
	s.Runs = append(s.Runs, r)
	if len(s.Runs) > maxRuns {
		s.Runs = s.Runs[len(s.Runs)-maxRuns:]
	}
}

// save writes the state atomically.
func (s *state) save(path string) error {
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".state-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(append(b, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
