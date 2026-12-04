// Command weathervane runs one read-only Weathervane decision on live public data and prints the full decision
// trace as JSON. It reads the Hedera testnet vault, grants, balances, and Chainlink rounds over public RPC, the
// market signals from public exchange APIs, and the Phase N-A news sources. It never loads a key, never signs, and
// never submits: --dry-run is required and is the only mode.
//
// It exists until cmd/farmhand can route and execute on Hedera; then Weathervane runs through the normal tick.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/internal/book"
	"github.com/Papi94/frog-farm-xyz/backend/internal/chainlink"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/news"
	"github.com/Papi94/frog-farm-xyz/backend/internal/signals"
	"github.com/Papi94/frog-farm-xyz/backend/internal/strategy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// The Hedera testnet profile: the demo vault on chain 296 with tUSDC/tWBTC through the OracleSwapAdapter
// (deploy/records/296, deploy/chains.json).
var (
	hederaVault   = common.HexToAddress("0xc9Ba16C1BE988E2D541948dcc09f68B096872E25")
	tUSDC         = common.HexToAddress("0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb")
	tWBTC         = common.HexToAddress("0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1")
	oracleAdapter = common.HexToAddress("0xcfe85927E3A426608A8a69B5e907aF6349E172Ee")
)

const (
	maxRPCBytes = 8 << 20
	maxGas      = 350_000
)

// capped limits every RPC response body.
type capped struct{ rt http.RoundTripper }

func (c capped) RoundTrip(r *http.Request) (*http.Response, error) {
	resp, err := c.rt.RoundTrip(r)
	if err != nil {
		return nil, err
	}
	resp.Body = &limitBody{rc: resp.Body, left: maxRPCBytes}
	return resp, nil
}

type limitBody struct {
	rc   io.ReadCloser
	left int64
}

func (l *limitBody) Read(p []byte) (int, error) {
	if l.left <= 0 {
		return 0, errors.New("rpc response over the size cap")
	}
	if int64(len(p)) > l.left {
		p = p[:l.left]
	}
	n, err := l.rc.Read(p)
	l.left -= int64(n)
	return n, err
}

func (l *limitBody) Close() error { return l.rc.Close() }

func dial(ctx context.Context, url string) (*ethclient.Client, error) {
	hc := &http.Client{Timeout: 20 * time.Second, Transport: capped{http.DefaultTransport},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	c, err := rpc.DialOptions(ctx, url, rpc.WithHTTPClient(hc))
	if err != nil {
		return nil, err
	}
	return ethclient.NewClient(c), nil
}

// Output is what the dry run prints.
type Output struct {
	Mode     string                `json:"mode"`
	At       time.Time             `json:"at"`
	Chain    uint64                `json:"chainId"`
	Vault    common.Address        `json:"vault"`
	Grants   map[string]*big.Int   `json:"grants"`
	Hire     time.Time             `json:"hire"`
	Feeds    []signals.FeedReading `json:"feeds"`
	Market   signals.Market        `json:"market"`
	News     news.Snapshot         `json:"news"`
	BookFill int                   `json:"bookFills"`
	Trace    strategy.WxTrace      `json:"trace"`
	Errors   []string              `json:"errors,omitempty"`
	Notes    []string              `json:"notes"`
	Model    string                `json:"model"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "weathervane:", err)
		os.Exit(1)
	}
}

func run() error {
	dry := flag.Bool("dry-run", false, "required: read live public data, decide, print the trace; never signs")
	buyGrant := flag.Int64("buy-grant", 3, "buy grant id (tUSDC to tWBTC)")
	sellGrant := flag.Int64("sell-grant", 2, "sell grant id (tWBTC to tUSDC)")
	hireBlock := flag.Uint64("hire-block", 43_891_162, "block the book starts at (the hire)")
	operator := flag.String("operator", "0x8959eCE1CC5B6B330598141D82258E96c45Fd05b", "operator address, for the gas check")
	blsFile := flag.String("bls-ics", "", "BLS release calendar file (bls.gov refuses automated clients)")
	gdeltPause := flag.Duration("gdelt-pause", 6*time.Second, "pause between the two GDELT requests")
	flag.Parse()
	if !*dry {
		return errors.New("--dry-run is required: this command only reads and never signs")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	now := time.Now().UTC().Truncate(time.Second)
	clk := func() time.Time { return now }
	out := Output{Mode: "dry-run", At: now, Chain: signals.HederaTestnetFeeds.ChainID, Vault: hederaVault, Model: strategy.WxModelID,
		Grants: map[string]*big.Int{"buy": big.NewInt(*buyGrant), "sell": big.NewInt(*sellGrant)}}
	fail := func(name string, err error) {
		out.Errors = append(out.Errors, name+": "+err.Error())
	}

	hedera, err := dial(ctx, signals.HederaTestnetFeeds.RPC)
	if err != nil {
		return err
	}
	base, err := dial(ctx, signals.BaseFeeds.RPC)
	if err != nil {
		return err
	}
	hRounds, bRounds := chainlink.NewReader(hedera), chainlink.NewReader(base)
	out.Feeds = append(signals.ReadFeeds(ctx, hRounds, signals.HederaTestnetFeeds, now), signals.ReadFeeds(ctx, bRounds, signals.BaseFeeds, now)...)

	// S0: chain facts.
	head, err := hedera.HeaderByNumber(ctx, nil)
	if err != nil {
		return fmt.Errorf("hedera head: %w", err)
	}
	tick := &strategy.WxTick{Block: head.Number.Uint64(), BookThrough: head.Number.Uint64()}
	vc := vault.NewClient(hedera, hederaVault)
	grant := func(id int64) strategy.WxGrant {
		g, err := vc.GetGrant(ctx, big.NewInt(id))
		if err != nil {
			fail(fmt.Sprintf("grant %d", id), err)
			return strategy.WxGrant{}
		}
		return strategy.WxGrant{Live: g.Exists() && !g.Revoked, ExpiresAt: time.Unix(int64(g.Expiry), 0).UTC(),
			Remaining: g.Remaining(), PerTradeCap: g.MaxAmountPerTrade}
	}
	tick.BuyGrant, tick.SellGrant = grant(*buyGrant), grant(*sellGrant)
	bal := func(token, owner common.Address) *big.Int {
		data, _ := market.ERC20.Pack("balanceOf", owner)
		res, err := hedera.CallContract(ctx, ethereum.CallMsg{To: &token, Data: data}, nil)
		if err == nil {
			if vals, err2 := market.ERC20.Unpack("balanceOf", res); err2 == nil {
				return vals[0].(*big.Int)
			}
		}
		fail("balanceOf "+token.Hex(), errors.New("unreadable"))
		return new(big.Int)
	}
	tick.VaultQuote, tick.VaultBase = bal(tUSDC, hederaVault), bal(tWBTC, hederaVault)
	tick.AdapterQuote, tick.AdapterBase = bal(tUSDC, oracleAdapter), bal(tWBTC, oracleAdapter)
	if gb, err := hedera.BalanceAt(ctx, common.HexToAddress(*operator), nil); err != nil {
		fail("operator balance", err)
	} else if gp, err := hedera.SuggestGasPrice(ctx); err != nil || gp.Sign() <= 0 {
		fail("gas price", errors.New("unreadable"))
	} else {
		tick.OperatorGasTrades = new(big.Int).Quo(gb, new(big.Int).Mul(gp, big.NewInt(maxGas))).Int64()
	}
	if x1, err := hRounds.Latest(ctx, signals.HederaTestnetFeeds.BTCUSD); err != nil {
		fail("X1", err)
	} else {
		tick.FeedPriceE8, tick.FeedUpdatedAt = x1.AnswerE8(), x1.UpdatedAt
	}
	if x2, err := hRounds.Latest(ctx, signals.HederaTestnetFeeds.USDCUSD); err != nil {
		fail("X2", err)
	} else {
		tick.PegPriceE8 = x2.AnswerE8()
	}

	// S1: the chain book from Executed events since the hire.
	hireHdr, err := hedera.HeaderByNumber(ctx, new(big.Int).SetUint64(*hireBlock))
	if err != nil {
		return fmt.Errorf("hire block: %w", err)
	}
	out.Hire = time.Unix(int64(hireHdr.Time), 0).UTC()
	src := book.NewRPCSource(hedera)
	src.Rounds = hRounds
	b, through, err := book.Load(ctx, src, book.Config{Vault: hederaVault, Grants: []*big.Int{big.NewInt(*buyGrant), big.NewInt(*sellGrant)},
		Quote: tUSDC, Base: tWBTC, Feed: signals.HederaTestnetFeeds.BTCUSD, Tokens: book.Tokens{QuoteDecimals: 6, BaseDecimals: 8},
		HireBlock: *hireBlock, Hire: out.Hire})
	if err != nil {
		fail("book", err)
	} else {
		tick.Book, tick.BookThrough, out.BookFill = &b, through, len(b.Fills)
		tick.PriceBaselineE8 = b.HirePriceE8
		if rd, err := hRounds.At(ctx, signals.HederaTestnetFeeds.BTCUSD, now.Add(-24*time.Hour)); err != nil {
			fail("price 24h ago", err)
		} else {
			tick.PriceDayAgoE8 = rd.AnswerE8()
		}
	}

	// S4: market signals.
	sc := signals.NewClient(signals.Hosts...)
	tick.Market = sc.FetchMarket(ctx, now)
	out.Market = tick.Market

	// News, Phase N-A.
	nc := signals.NewClient(news.Hosts...)
	nc.MaxBytes = 8 << 20
	usdc := signals.RoundSource{Rounds: hRounds, Chain: "hedera-testnet", Pair: "USDC/USD", Feed: signals.HederaTestnetFeeds.USDCUSD,
		MaxAge: 25 * time.Hour, Now: clk}
	mon := news.NewMonitor(news.GDELTStorm{Client: nc, Query: "bitcoin", Pause: *gdeltPause, Now: clk}, news.MemorySeen{},
		news.Registered{Source: news.NasdaqHalts{Client: nc, Now: clk}, Required: true},
		news.Registered{Source: news.FedMonetary{Client: nc, Now: clk}, Required: true},
		news.Registered{Source: news.FOMCTable{Now: clk}, Required: true},
		news.Registered{Source: news.BLSCalendar{Path: *blsFile, Now: clk}, Required: true},
		news.Registered{Source: news.CoinbaseStatus(nc, clk), Required: true},
		news.Registered{Source: news.HederaStatus(nc, clk), Required: true},
		news.Registered{Source: news.DefiLlamaHacks{Client: nc, Now: clk}, Required: true},
		news.Registered{Source: news.USDCPeg{Round: usdc, Now: clk}, Required: true},
	)
	mon.Poll(ctx, now)
	out.News = mon.Snapshot(now)
	tick.News = out.News.Facts(news.WeathervaneScope)

	// Decide, Phase A, with an in-memory guard log.
	w, err := strategy.NewWeathervane(strategy.DefaultWxParams(), nil, &strategy.MemoryGuardLog{}, nil)
	if err != nil {
		return err
	}
	if _, err := w.Decide(ctx, strategy.Input{Now: now, Wx: tick}); err != nil {
		fail("decide", err)
	}
	out.Trace = w.LastTrace()
	out.Notes = []string{
		"read-only: no key was loaded and nothing was signed or submitted",
		"guard history is in memory for this run; the indexer-backed guard log is not built yet",
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(out)
}
