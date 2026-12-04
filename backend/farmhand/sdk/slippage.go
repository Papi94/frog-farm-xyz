package sdk

import (
	"bytes"
	"encoding/json"
	"errors"
	"math/big"
)

// SlippageBpsOf reads the owner's slippage limit from a settings document: its top-level maxSlippageBps, an integer
// from 1 to MaxSlippageBpsLimit, or DefaultMaxSlippageBps when the document omits it. Every settings schema that
// carries the member gives it this meaning, so the engine and the runner read it the same way for every Farmhand.
func SlippageBpsOf(raw []byte) (int64, error) {
	var doc map[string]json.RawMessage
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil {
		return 0, errors.New("settings are not a JSON object")
	}
	v, ok := doc["maxSlippageBps"]
	if !ok {
		return DefaultMaxSlippageBps, nil
	}
	r, ok := new(big.Rat).SetString(string(v))
	if len(v) == 0 || len(v) > 32 || !ok || !(v[0] == '-' || (v[0] >= '0' && v[0] <= '9')) || !r.IsInt() {
		return 0, errors.New("maxSlippageBps must be an integer")
	}
	n := r.Num()
	if n.Cmp(big.NewInt(1)) < 0 || n.Cmp(big.NewInt(MaxSlippageBpsLimit)) > 0 {
		return 0, errors.New("maxSlippageBps must be within 1 and 500")
	}
	return n.Int64(), nil
}

// ClampSlippageBps returns a usable slippage limit: DefaultMaxSlippageBps for zero or less, and never more than
// MaxSlippageBpsLimit.
func ClampSlippageBps(bps int64) int64 {
	switch {
	case bps <= 0:
		return DefaultMaxSlippageBps
	case bps > MaxSlippageBpsLimit:
		return MaxSlippageBpsLimit
	}
	return bps
}
