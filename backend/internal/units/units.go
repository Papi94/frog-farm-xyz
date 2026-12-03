// Package units converts between decimal strings and integer token amounts without floating point.
package units

import (
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strings"
)

var decimalPattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,29})(\.[0-9]{1,36})?$`)

// MaxUint256 is 2^256 - 1.
var MaxUint256 = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 256), big.NewInt(1))

// Parse converts a non-negative decimal string such as "25.5" into base units with the given decimals. It rejects
// signs, exponents, and more fractional digits than the token supports.
func Parse(s string, decimals uint8) (*big.Int, error) {
	if !decimalPattern.MatchString(s) {
		return nil, fmt.Errorf("invalid decimal amount %q", s)
	}
	whole, frac, _ := strings.Cut(s, ".")
	if len(frac) > int(decimals) {
		return nil, fmt.Errorf("amount %q has more than %d decimal places", s, decimals)
	}
	frac += strings.Repeat("0", int(decimals)-len(frac))
	v, ok := new(big.Int).SetString(whole+frac, 10)
	if !ok {
		return nil, fmt.Errorf("invalid decimal amount %q", s)
	}
	return v, nil
}

// Format renders base units as a decimal string with trailing fractional zeros removed.
func Format(v *big.Int, decimals uint8) string {
	if v == nil {
		return "0"
	}
	neg := v.Sign() < 0
	s := new(big.Int).Abs(v).String()
	if decimals > 0 {
		if len(s) <= int(decimals) {
			s = strings.Repeat("0", int(decimals)-len(s)+1) + s
		}
		cut := len(s) - int(decimals)
		whole, frac := s[:cut], strings.TrimRight(s[cut:], "0")
		s = whole
		if frac != "" {
			s += "." + frac
		}
	}
	if neg {
		s = "-" + s
	}
	return s
}

var uintPattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,77})$`)

// ParseUint parses a canonical decimal uint256 string (no sign, no leading zeros).
func ParseUint(s string) (*big.Int, error) {
	if !uintPattern.MatchString(s) {
		return nil, fmt.Errorf("invalid uint %q", s)
	}
	v, ok := new(big.Int).SetString(s, 10)
	if !ok || v.Cmp(MaxUint256) > 0 {
		return nil, errors.New("uint out of range")
	}
	return v, nil
}
