package rangeorder

import (
	"bytes"
	"encoding/json"
	"flag"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var updateCatalog = flag.Bool("update-catalog", false, "rewrite schemas/copy/range-orders.v1.json")

const catalogPath = "../../../schemas/copy/range-orders.v1.json"

func TestJournalPlacedExample(t *testing.T) {
	o := Order{Side: SideBuy, AmountIn: usd6(50), BandLowE8: e8(2950), BandHighE8: e8(3000), OpenedAt: t0,
		CancelAt: t0.Add(24 * time.Hour)}
	line, err := JournalLine(Event{Kind: EventPlaced, Order: o}, Tokens{Asset: "ETH", Quote: "USDC", AssetDecimals: 18, QuoteDecimals: 6}, 0)
	if err != nil {
		t.Fatal(err)
	}
	want := "Placed a buy order for 50 USDC between $2,950 and $3,000. It cancels itself after 24 hours if it has not filled."
	if line != want {
		t.Fatalf("%q\nwant %q", line, want)
	}
	o.Side, o.AmountIn = SideSell, big.NewInt(16_800_000_000_000_000)
	line, _ = JournalLine(Event{Kind: EventPlaced, Order: o}, Tokens{Asset: "ETH", Quote: "USDC", AssetDecimals: 18, QuoteDecimals: 6}, 0)
	if !strings.HasPrefix(line, "Placed a trim order for 0.0168 ETH between $2,950 and $3,000.") {
		t.Fatalf("%q", line)
	}
}

// TestCatalogStyle enforces the house style on every template and that every hold reason has a sentence.
func TestCatalogStyle(t *testing.T) {
	for id, s := range Catalog() {
		for _, bad := range []string{"(", ")", "—", "–", " - ", "  "} {
			if strings.Contains(s, bad) {
				t.Errorf("%s contains %q: %s", id, bad, s)
			}
		}
		if !strings.HasSuffix(s, ".") {
			t.Errorf("%s does not end a sentence: %s", id, s)
		}
	}
	for _, r := range HoldReasons() {
		if _, ok := Catalog()["hold."+string(r)]; !ok {
			t.Errorf("hold reason %s has no sentence", r)
		}
		h := Hold{Reason: r, DecidedBy: "R2", GapBps: 80, LimitBps: 30, NotionalE6: usd6(4), MinimumE6: usd6(10)}
		if _, err := HoldLine(h); err != nil {
			t.Errorf("%s: %v", r, err)
		}
	}
	line, _ := HoldLine(Hold{Reason: HoldPoolOffOracle, GapBps: 80, LimitBps: 30})
	if line != "Held instead of placing an order: the Uniswap price is 0.8% away from Chainlink, and the limit is 0.3%." {
		t.Fatalf("%q", line)
	}
}

func TestRenderStrict(t *testing.T) {
	if _, err := Render(TplInBand, nil); err == nil {
		t.Error("missing value accepted")
	}
	if _, err := Render(TplCrossed, map[string]string{"x": "y"}); err == nil {
		t.Error("unused value accepted")
	}
	if _, err := Render("nope", nil); err == nil {
		t.Error("unknown template accepted")
	}
}

func TestFormatters(t *testing.T) {
	cases := map[string]string{
		FormatAmount(usd6(50), 6):                            "50",
		FormatAmount(big.NewInt(1_234_567_890), 6):           "1,235",
		FormatAmount(big.NewInt(16_800_000_000_000_000), 18): "0.0168",
		FormatAmount(big.NewInt(0), 18):                      "0",
		FormatUSD(e8(2975.4)):                                "$2,975",
		FormatUSD(e8(0.04)):                                  "$0.04",
		FormatBps(80):                                        "0.8%",
		FormatBps(6000):                                      "60%",
		FormatDuration(24 * time.Hour):                       "24 hours",
		FormatDuration(10 * time.Minute):                     "10 minutes",
	}
	for got, want := range cases {
		if got != want {
			t.Errorf("got %q want %q", got, want)
		}
	}
}

// TestCatalogExport keeps the JSON copy the UI and docs read identical to the Go table. Regenerate with
// go test ./internal/rangeorder -run TestCatalogExport -update-catalog.
func TestCatalogExport(t *testing.T) {
	doc := struct {
		SchemaVersion string            `json:"schemaVersion"`
		Description   string            `json:"description"`
		Templates     map[string]string `json:"templates"`
	}{"1", "Plain-language journal sentences for Frog Farm range orders, generated from backend/internal/rangeorder/journal.go. Placeholders in braces are filled from typed report fields.", Catalog()}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(doc); err != nil {
		t.Fatal(err)
	}
	if *updateCatalog {
		if err := os.MkdirAll(filepath.Dir(catalogPath), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(catalogPath, buf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	cur, err := os.ReadFile(catalogPath)
	if err != nil {
		t.Fatalf("%v; run with -update-catalog", err)
	}
	if !bytes.Equal(cur, buf.Bytes()) {
		t.Fatal("schemas/copy/range-orders.v1.json is out of date; run with -update-catalog")
	}
}
