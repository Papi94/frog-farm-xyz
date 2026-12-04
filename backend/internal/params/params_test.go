package params

import (
	"os"
	"strings"
	"testing"
)

const example = "../../../schemas/examples/farmhands/stock-trader.v1/valid/base-nvda.json"

func TestParseExampleAndGoOnlyRules(t *testing.T) {
	b, err := os.ReadFile(example)
	if err != nil {
		t.Fatal(err)
	}
	p, err := Parse(b)
	if err != nil {
		t.Fatal(err)
	}
	if v, err := p.TradeSizeUnits(6); err != nil || v.Int64() != 25_000_000 {
		t.Fatalf("trade size %v %v", v, err)
	}
	// Rules JSON Schema cannot express.
	same := strings.Replace(string(b), p.QuoteToken.Hex(), p.StockToken.Hex(), 1)
	if _, err := Parse([]byte(same)); err == nil {
		t.Error("identical stock and quote assets accepted")
	}
	sameGrant := strings.Replace(string(b), `"sell": "2"`, `"sell": "1"`, 1)
	if _, err := Parse([]byte(sameGrant)); err == nil {
		t.Error("identical buy and sell grants accepted")
	}
	// Trade sizes with more decimals than the quote token are rejected when converted.
	p.TradeSize = "0.0000001"
	if _, err := p.TradeSizeUnits(6); err == nil {
		t.Error("sub-unit trade size accepted")
	}
}

func TestOpenRouterProvider(t *testing.T) {
	b, err := os.ReadFile("../../../schemas/examples/farmhands/stock-trader.v1/valid/openrouter.json")
	if err != nil {
		t.Fatal(err)
	}
	p, err := Parse(b)
	if err != nil || p.Provider.Name != "openrouter" || p.Provider.Model != "liquid/d1.3-ultra-20261130" {
		t.Fatalf("openrouter example: %+v %v", p.Provider, err)
	}
	// Notes sent to the decision model are capped at 280 characters, below the general 500.
	p.StrategyNotes = strings.Repeat("a", 281)
	if err := p.Validate(); err == nil {
		t.Error("281-character notes accepted for openrouter")
	}
	p.Provider.Name = "jev"
	if err := p.Validate(); err != nil {
		t.Errorf("281-character notes rejected for jev: %v", err)
	}
	p.Provider.Name = "liquid"
	if err := p.Validate(); err == nil {
		t.Error("unknown provider accepted")
	}
}
