package sdk

import (
	"errors"
	"math/big"
	"regexp"
	"strings"
)

var amountPattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,29})(\.[0-9]{1,36})?$`)

// ParseUnits converts a plain decimal amount, such as "12.5", into raw token units with the given decimals. It
// rejects signs, exponents, and more fractional digits than the token has.
func ParseUnits(s string, decimals uint8) (*big.Int, error) {
	if !amountPattern.MatchString(s) {
		return nil, errors.New("amount must be a plain decimal string")
	}
	whole, frac, _ := strings.Cut(s, ".")
	if len(frac) > int(decimals) {
		return nil, errors.New("amount has more fractional digits than the token")
	}
	frac += strings.Repeat("0", int(decimals)-len(frac))
	v, ok := new(big.Int).SetString(whole+frac, 10)
	if !ok {
		return nil, errors.New("amount must be a plain decimal string")
	}
	return v, nil
}

// FormatUnits renders raw token units as a decimal string without trailing fractional zeros, such as "12.5".
func FormatUnits(v *big.Int, decimals uint8) string {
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

// MulRatio returns v * num / den, rounded down. It returns zero for a nil v or a non-positive den.
func MulRatio(v *big.Int, num, den int64) *big.Int {
	if v == nil || den <= 0 {
		return new(big.Int)
	}
	out := new(big.Int).Mul(v, big.NewInt(num))
	return out.Quo(out, big.NewInt(den))
}

// MinAmount returns a copy of the smallest non-nil value, or nil when every value is nil.
func MinAmount(vals ...*big.Int) *big.Int {
	var m *big.Int
	for _, v := range vals {
		if v != nil && (m == nil || v.Cmp(m) < 0) {
			m = v
		}
	}
	if m == nil {
		return nil
	}
	return new(big.Int).Set(m)
}

func cloneInt(v *big.Int) *big.Int {
	if v == nil {
		return nil
	}
	return new(big.Int).Set(v)
}
