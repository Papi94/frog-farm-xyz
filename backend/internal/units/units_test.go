package units

import (
	"math/big"
	"testing"
)

func TestParseAndFormat(t *testing.T) {
	ok := map[string]int64{"25": 25_000_000, "25.5": 25_500_000, "0.000001": 1, "0": 0}
	for s, want := range ok {
		v, err := Parse(s, 6)
		if err != nil || v.Int64() != want {
			t.Errorf("Parse(%q) = %v, %v", s, v, err)
		}
	}
	for _, s := range []string{"", "-1", "1e6", "0.0000001", "01", "1.", ".5", " 1", "1,000"} {
		if _, err := Parse(s, 6); err == nil {
			t.Errorf("Parse(%q) accepted", s)
		}
	}
	if got := Format(big.NewInt(18012000000), 8); got != "180.12" {
		t.Errorf("Format = %s", got)
	}
	if got := Format(big.NewInt(5), 6); got != "0.000005" {
		t.Errorf("Format = %s", got)
	}
	if _, err := ParseUint(MaxUint256.String()); err != nil {
		t.Error(err)
	}
	if _, err := ParseUint(new(big.Int).Add(MaxUint256, big.NewInt(1)).String()); err == nil {
		t.Error("overflow accepted")
	}
}
