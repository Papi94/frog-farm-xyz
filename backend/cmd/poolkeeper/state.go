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

// rollover starts a new UTC day's totals.
func (s *state) rollover(now time.Time) {
	if day := now.UTC().Format(time.DateOnly); s.Day != day {
		s.Day, s.In0, s.In1, s.GasWei, s.Swaps = day, "0", "0", "0", 0
	}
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
