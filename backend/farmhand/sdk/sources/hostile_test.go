package sources

import (
	"runtime"
	"strings"
	"testing"
	"time"
)

// Hostile candle bodies are refused without converting huge exponents or long digit runs.
func TestCandlesRejectHostileNumbers(t *testing.T) {
	row := func(vals string) []byte { return []byte(`[[1796367600,` + vals + `]]`) }
	hostile := map[string][]byte{
		"huge exponent price":    row(`1e99999999,2,1,1,0`),
		"huge exponent volume":   row(`1,2,1,1,1e99999999`),
		"negative huge exponent": row(`1,2,1,1,1e-99999999`),
		"exponent 31":            row(`1e31,1e31,1e31,1e31,0`),
		"long digits":            row(strings.Repeat("9", 41) + `,2,1,1,0`),
		"long fraction":          row(`1.` + strings.Repeat("1", 41) + `,2,1,1,0`),
		"many exponents":         []byte(`[` + strings.TrimSuffix(strings.Repeat(`[1796367600,1,2,1,1,1e999999999],`, 3000), ",") + `]`),
	}
	for name, body := range hostile {
		var before, after runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&before)
		start := time.Now()
		if _, err := ParseCoinbaseCandles(body, time.Hour); err == nil {
			t.Errorf("%s accepted", name)
		}
		runtime.ReadMemStats(&after)
		if took := time.Since(start); took > time.Second {
			t.Errorf("%s took %s", name, took)
		}
		if grew := after.TotalAlloc - before.TotalAlloc; grew > 8<<20 {
			t.Errorf("%s allocated %d bytes", name, grew)
		}
	}
	if !boundedNumber("1.2e-5") || !boundedNumber("1e30") || boundedNumber("1e31") || boundedNumber("-1") || boundedNumber("01x") {
		t.Fatal("boundedNumber shape")
	}
}

// FuzzParseCoinbaseCandles checks that any body either fails or yields well-formed candles, without panicking.
func FuzzParseCoinbaseCandles(f *testing.F) {
	f.Add([]byte(`[[1796367600,50010,50723.93,50508.39,50320.43,724.99944891]]`))
	f.Add([]byte(`[[1796367600,1.2e-5,2.5e-5,2e-5,2e-5,1e3]]`))
	f.Add([]byte(`[[1796367600,1e99999999,2,1,1,0]]`))
	f.Add([]byte(`[[1796367600,"1",2,1,1,0]]`))
	f.Add([]byte(`[]`))
	f.Fuzz(func(t *testing.T, body []byte) {
		cs, err := ParseCoinbaseCandles(body, time.Hour)
		if err != nil {
			return
		}
		for _, c := range cs {
			if c.LowE8 <= 0 || c.LowE8 > c.OpenE8 || c.LowE8 > c.CloseE8 || c.HighE8 < c.OpenE8 || c.HighE8 < c.CloseE8 {
				t.Fatalf("bad candle %+v", c)
			}
		}
	})
}
