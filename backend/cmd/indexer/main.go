// Command indexer follows FrogVaultFactory and its vaults on one chain, accepts signed Farmhand reports and reporter
// authorizations on a private ingest listener, and serves a public read-only API for the web UI.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/auth"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/follow"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "indexer:", err)
		os.Exit(1)
	}
}

// Server limits. Ingest bodies are bounded separately by report.MaxRequestBytes.
const (
	readHeaderTimeout = 5 * time.Second
	readTimeout       = 10 * time.Second
	writeTimeout      = 20 * time.Second
	idleTimeout       = 60 * time.Second
	handlerTimeout    = 15 * time.Second
	maxHeaderBytes    = 16 << 10
	// metricsLogInterval is how often the changed ingest outcome counters are logged at Info.
	metricsLogInterval = 5 * time.Minute
)

func run() (err error) {
	var (
		configPath        string
		allowPublicIngest bool
	)
	flag.StringVar(&configPath, "config", "", "indexer config JSON (or "+config.EnvConfig+")")
	flag.BoolVar(&allowPublicIngest, "allow-public-ingest", false,
		"allow the ingest listener on a wildcard or public address (public HTTPS fallback behind a reverse proxy)")
	flag.Parse()

	red := &redact.Redactor{}
	defer func() {
		if err != nil {
			err = errors.New(red.Error(err))
		}
	}()
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))

	cfg, err := config.Load(configPath, nil)
	if err != nil {
		return err
	}
	red.Add(cfg.Secrets()...)
	if err := config.CheckIngestAddress(cfg.Ingest.Listen, allowPublicIngest); err != nil {
		return err
	}
	if err := config.CheckBYOIngest(cfg.File, allowPublicIngest); err != nil {
		return err
	}
	if allowPublicIngest {
		logger.Warn("ingest may listen on a public address; put it behind an HTTPS reverse proxy")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	rc, err := rpc.DialContext(ctx, cfg.RPCURL.Value())
	if err != nil {
		return fmt.Errorf("dial RPC: %w", err)
	}
	defer rc.Close()
	eth := ethclient.NewClient(rc)
	chainID, err := eth.ChainID(ctx)
	if err != nil {
		return fmt.Errorf("read chain ID: %w", err)
	}
	if !chainID.IsUint64() || chainID.Uint64() != cfg.ChainID {
		return fmt.Errorf("RPC chain ID %s does not match config %d", chainID, cfg.ChainID)
	}

	st, err := store.OpenWithGuards(cfg.DataDir, store.Meta{ChainID: cfg.ChainID, Factory: cfg.Factory, StartBlock: cfg.StartBlock},
		cfg.OracleOptionalGuards(), logger)
	if err != nil {
		return err
	}
	defer st.Close()
	// Plan reads (B3): the stable balance behind the no-cash state, read in the background at the plan snapshot's
	// indexed block, at most once per block.
	planCfg := cfg.PlanConfig()
	planCfg.Balances = newPlanBalances(eth, logger).Balance
	st.SetPlanConfig(planCfg)

	moneyCfg, walker := moneyFollowing(cfg, eth, st, red, logger)
	fol, err := follow.New(follow.EthRPC{C: rc}, st, follow.Config{
		Factory:           cfg.Factory,
		StartBlock:        cfg.StartBlock,
		Confirmations:     cfg.Confirmations,
		MaxBlockRange:     cfg.MaxBlockRange,
		AddressesPerQuery: cfg.AddressesPerQuery,
		PollInterval:      cfg.PollInterval(),
		PersistEvery:      time.Minute,
		RedactError:       red.Error,
		Accounts:          mirrorResolver(cfg.ChainID, cfg.MirrorURL),
		Money:             moneyCfg,
	}, logger)
	if err != nil {
		return err
	}
	// Gas per trade (B9): the fee of every execution's transaction, fetched once and stored. On Hedera it is the
	// mirror node's charged fee, from mirrorUrl or the public mirror node.
	gasFetcher, err := follow.NewGasFetcher(rc, st, follow.GasConfig{
		ChainID:     cfg.ChainID,
		Mirror:      follow.NewHederaFees(cfg.ChainID, cfg.MirrorURL),
		RedactError: red.Error,
	}, logger)
	if err != nil {
		return err
	}
	// The storage high-water mark refuses agent records, never chain batches (design.md, "Backend hardening").
	st.SetStorageLimits(cfg.StorageLimits())
	// One set of outcome counters for the house and BYO listeners, served on the private house ingest listener.
	metrics := ingest.NewMetrics()
	ing, err := ingest.New(ingest.Config{
		ChainID:           cfg.ChainID,
		ReporterPerMinute: cfg.Ingest.ReporterPerMinute,
		ReporterBurst:     cfg.Ingest.ReporterBurst,
		GlobalPerMinute:   cfg.Ingest.GlobalPerMinute,
		GlobalBurst:       cfg.Ingest.GlobalBurst,
		ChainTimeout:      10 * time.Second,
		Metrics:           metrics,
	}, st, ingest.ChainGrants{Caller: eth}, logger)
	if err != nil {
		return err
	}
	read, err := api.New(st, cfg.ReadAPI.CORSOrigins)
	if err != nil {
		return err
	}
	read.SetSummaryConfig(summaryConfig(cfg, follow.EthRPC{C: rc}, eth))
	if err := setupAuth(cfg, read, st, eth, logger); err != nil {
		return err
	}

	ingestLn, err := net.Listen("tcp", cfg.Ingest.Listen)
	if err != nil {
		return fmt.Errorf("ingest listener: %w", err)
	}
	readLn, err := net.Listen("tcp", cfg.ReadAPI.Listen)
	if err != nil {
		ingestLn.Close()
		return fmt.Errorf("read API listener: %w", err)
	}
	ingestSrv := newServer(http.TimeoutHandler(ing, handlerTimeout,
		`{"schemaVersion":"1","status":"retry","code":"unavailable","retryAfterSeconds":30}`))
	readSrv := newServer(http.TimeoutHandler(read, handlerTimeout, `{"error":"timeout"}`))

	errc := make(chan error, 6)
	if walker != nil {
		go func() {
			if err := walker.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
				errc <- err
			}
		}()
	}
	go func() { errc <- serve(ingestSrv, ingestLn, "ingest") }()
	go func() { errc <- serve(readSrv, readLn, "read API") }()
	go func() { errc <- fol.Run(ctx) }()
	go metrics.LogEvery(ctx, logger, metricsLogInterval)
	go func() {
		if err := gasFetcher.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
			errc <- err
		}
	}()
	// Adapter codehash watch (agent-built adapters): the codehash of each enabled adapter at its enabling block, and
	// a re-read of every watched adapter's code every few minutes, served as adapter-changed.
	adapterWatcher := follow.NewAdapterWatcher(rc, st, follow.AdapterConfig{RedactError: red.Error}, logger)
	go func() {
		if err := adapterWatcher.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
			errc <- err
		}
	}()
	logger.Info("indexer started", "chainId", cfg.ChainID, "ingest", cfg.Ingest.Listen, "readApi", cfg.ReadAPI.Listen)
	// BYO ingest (D2): the public bring-your-own-agent listener, off unless the config has byoIngest.
	stopBYO, err := startBYO(cfg, st, ingest.ChainGrants{Caller: eth}, eth, metrics, logger, errc)
	if err != nil {
		return err
	}
	defer stopBYO()

	select {
	case <-ctx.Done():
	case err = <-errc:
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = ingestSrv.Shutdown(shutdown)
	_ = readSrv.Shutdown(shutdown)
	if errors.Is(err, context.Canceled) {
		err = nil
	}
	return err
}

// newServer returns a server with bounded timeouts and header size. Its error log is discarded because net/http
// writes the client's address into TLS and panic messages, and the indexer never logs remote addresses.
func newServer(h http.Handler) *http.Server {
	return &http.Server{
		Handler:           h,
		ReadHeaderTimeout: readHeaderTimeout,
		ReadTimeout:       readTimeout,
		WriteTimeout:      writeTimeout,
		IdleTimeout:       idleTimeout,
		MaxHeaderBytes:    maxHeaderBytes,
		ErrorLog:          log.New(io.Discard, "", 0),
	}
}

func serve(srv *http.Server, ln net.Listener, name string) error {
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("%s server: %w", name, err)
	}
	return nil
}

// mirrorResolver is the Hedera mirror node client that resolves long-zero settings senders, or nil on other chains.
func mirrorResolver(chainID uint64, url string) settings.AccountResolver {
	if !settings.IsHedera(chainID) {
		return nil
	}
	return settings.NewMirrorClient(chainID, url)
}

// moneyFollowing returns the follower's money config and the Chainlink round walker, or nils without a money
// section. It also tells the store which tokens are priced.
func moneyFollowing(cfg config.Config, eth *ethclient.Client, st *store.Store, red *redact.Redactor,
	logger *slog.Logger) (*follow.MoneyConfig, *follow.RoundWalker) {
	if cfg.Money == nil {
		return nil, nil
	}
	var tokens []common.Address
	var priced []store.PricedToken
	feeds := map[common.Address]int{}
	var ft []follow.FeedTokens
	for _, t := range cfg.Money.Tokens {
		tokens = append(tokens, t.Address)
		priced = append(priced, store.PricedToken{Token: t.Address, Feed: t.Feed, MaxStaleness: t.MaxStalenessSeconds})
		i, ok := feeds[t.Feed]
		if !ok {
			i = len(ft)
			feeds[t.Feed] = i
			ft = append(ft, follow.FeedTokens{Feed: t.Feed})
		}
		ft[i].Tokens = append(ft[i].Tokens, t.Address)
	}
	st.SetPricing(priced)
	walker := follow.NewRoundWalker(eth, st, follow.RoundConfig{
		Feeds: ft, MaxCalls: cfg.Money.RoundWalk.MaxCalls,
		Poll:        time.Duration(cfg.Money.RoundWalk.PollSeconds) * time.Second,
		RedactError: red.Error,
	}, logger)
	return &follow.MoneyConfig{Tokens: tokens, MaxTrackedTokens: cfg.Money.MaxTrackedTokens, Calls: eth}, walker
}

// setupAuth turns on "Sign in with your wallet" when the config has an auth section: the /v1/auth/ endpoints and the
// configured gates. Without the section the read API is unchanged.
// caller is the chain RPC: *ethclient.Client in production. It answers owner() and the ERC-1271 checks.
func setupAuth(cfg config.Config, read *api.Handler, st *store.Store, caller vault.Caller, logger *slog.Logger) error {
	a := cfg.Auth
	if a == nil {
		return nil
	}
	ac := auth.Config{
		ChainID: cfg.ChainID, Origins: a.Origins, SessionTTL: a.SessionTTL(),
		MaxSessionsPerAddress: a.MaxSessionsPerAddress, CookieDomain: a.CookieDomain, ClientIPHeader: a.ClientIPHeader,
		Logger: logger,
	}
	if !a.DisableERC1271 {
		ac.Caller = caller
	}
	svc, err := auth.New(ac)
	if err != nil {
		return err
	}
	owners := auth.NewOwnerCache(caller, func(v common.Address) (common.Address, bool) {
		info, ok := st.Vault(v)
		return info.Owner, ok
	}, a.OwnerTTL(), 5*time.Second, nil)
	if err := read.SetAuth(svc, owners, a.Gate); err != nil {
		return err
	}
	logger.Info("wallet sign-in enabled", "origins", len(a.Origins), "gates", a.Gate)
	return nil
}
