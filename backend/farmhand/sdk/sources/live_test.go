package sources

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/ethclient"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
)

// TestLiveSources reads Coinbase BTC-USD (ticker, hourly and daily candles) and Chainlink BTC/USD on Ethereum mainnet
// once, and checks that every reading is fresh and that the two prices agree within 2%. It makes five public
// requests and sends no key. Run it with:
//
//	SDK_LIVE_TEST=1 go test -run TestLiveSources -v ./farmhand/sdk/sources/
//
// SDK_LIVE_RPC_URL picks another Ethereum mainnet RPC. CI never sets SDK_LIVE_TEST.
func TestLiveSources(t *testing.T) {
	if os.Getenv("SDK_LIVE_TEST") != "1" {
		t.Skip("set SDK_LIVE_TEST=1 to read the live sources")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	now := time.Now().UTC()
	h := NewHTTP(CoinbaseHost)

	tick, err := CoinbaseTicker{HTTP: h, Product: "BTC-USD"}.Fetch(ctx)
	if err != nil {
		t.Fatalf("ticker: %v", err)
	}
	hourly, err := CoinbaseCandles{HTTP: h, Product: "BTC-USD", Interval: time.Hour, Lookback: HourlyLookback}.Fetch(ctx)
	if err != nil {
		t.Fatalf("hourly: %v", err)
	}
	daily, err := CoinbaseCandles{HTTP: h, Product: "BTC-USD", Interval: 24 * time.Hour, Lookback: DailyLookback}.Fetch(ctx)
	if err != nil {
		t.Fatalf("daily: %v", err)
	}

	rpc := os.Getenv("SDK_LIVE_RPC_URL")
	if rpc == "" {
		rpc = "https://ethereum-rpc.publicnode.com"
	}
	client, err := ethclient.DialContext(ctx, rpc)
	if err != nil {
		t.Fatal("dial RPC failed")
	}
	defer client.Close()
	// Chainlink BTC/USD on Ethereum mainnet.
	round, err := NewChainlinkRound(client, common.HexToAddress("0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c"), "BTC-USD", 2*time.Hour).Fetch(ctx)
	if err != nil {
		t.Fatalf("chainlink: %v", err)
	}

	t.Logf("coinbase ticker %s at %s (age %s)", sdk.FormatE8(tick.Value.PriceE8), tick.At.Format(time.RFC3339), now.Sub(tick.At).Round(time.Second))
	t.Logf("coinbase hourly: %d candles, newest ends %s", len(hourly.Value), hourly.At.Format(time.RFC3339))
	t.Logf("coinbase daily: %d candles, newest ends %s", len(daily.Value), daily.At.Format(time.RFC3339))
	t.Logf("chainlink round %s: %s at %s", round.Value.RoundID, sdk.FormatE8(round.Value.AnswerE8), round.At.Format(time.RFC3339))
	gap := sdk.GapBps(tick.Value.PriceE8, round.Value.AnswerE8)
	t.Logf("source gap %d bps", gap)

	for name, fresh := range map[string]bool{
		"ticker": tick.Fresh(now), "hourly": hourly.Fresh(now), "daily": daily.Fresh(now), "chainlink": round.Fresh(now),
	} {
		if !fresh {
			t.Errorf("%s reading is stale", name)
		}
	}
	if len(hourly.Value) < 48 || len(daily.Value) < 90 {
		t.Errorf("short history: %d hourly, %d daily", len(hourly.Value), len(daily.Value))
	}
	if gap > 200 {
		t.Errorf("Coinbase and Chainlink differ by %d bps", gap)
	}
}
