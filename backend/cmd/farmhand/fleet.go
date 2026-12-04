package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sources"
	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/farmhand"
	"github.com/Papi94/frog-farm-xyz/backend/internal/fills"
	"github.com/Papi94/frog-farm-xyz/backend/internal/fleet"
	"github.com/Papi94/frog-farm-xyz/backend/internal/oplock"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

const fleetUsage = `Usage: farmhand fleet [flags]

Runs the hosted Farmhand fleet for one chain and one operator key: every vault that hired a Farmhand with grants
to this operator. Each tick discovers the vaults from the indexer, re-verifies each vault's owner-signed settings
on-chain, and runs its Farmhand through the same policy, oracle floor, simulation, and signing path as a single
farmhand. Takes the per-operator lock, so run exactly one per chain.

Flags:
`

// Fleet defaults.
const (
	defaultFleetInterval = 5 * time.Minute
	defaultMaxVaults     = 50
)

// runFleet implements `farmhand fleet`.
func runFleet(args []string) (err error) {
	fs := flag.NewFlagSet("farmhand fleet", flag.ContinueOnError)
	fs.Usage = func() {
		fmt.Fprint(fs.Output(), fleetUsage)
		fs.PrintDefaults()
	}
	var (
		paths       config.FleetPaths
		interval    time.Duration
		window      time.Duration
		maxVaults   int
		dryRun      bool
		once        bool
		operatorHex string
		hireWatch   time.Duration
		hireRange   uint64
	)
	fs.StringVar(&paths.ChainConfig, "chain-config", "", "chain config JSON (or "+config.EnvChainConfig+")")
	fs.StringVar(&paths.IndexerURL, "indexer-url", "", "indexer read API origin (or "+config.EnvIndexerURL+")")
	fs.StringVar(&paths.StateDir, "state-dir", "", "absolute directory for every vault's audit logs and journal (or "+config.EnvStateDir+")")
	fs.StringVar(&paths.LockDir, "lock-dir", "", "absolute directory for the per-operator lock (or "+config.EnvLockDir+"; default: the state directory)")
	fs.DurationVar(&interval, "interval", defaultFleetInterval, "run a fleet tick every interval; at least 30s")
	fs.DurationVar(&window, "tick-window", 0, "the most one tick may take; no vault starts after it (default: the interval)")
	fs.IntVar(&maxVaults, "max-vaults", defaultMaxVaults, "most vaults served per tick; the rest are served on later ticks in rotation")
	fs.BoolVar(&dryRun, "dry-run", false, "simulate only; never sign or submit")
	fs.BoolVar(&once, "once", false, "run one fleet tick and exit")
	fs.StringVar(&operatorHex, "operator", "", "expected operator address; required with --dry-run when no operator key is set")
	fs.DurationVar(&hireWatch, "hire-watch", fleet.DefaultHireWatchInterval,
		"poll for new hires (GrantCreated to the operator) this often and serve them between ticks; 0 disables it")
	fs.Uint64Var(&hireRange, "hire-watch-range", fleet.DefaultHireLogRange, "most blocks one hire-watch getLogs covers (the RPC's log range limit)")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}
	if interval < 30*time.Second {
		return errors.New("--interval must be at least 30s")
	}
	if window == 0 {
		window = interval
	}
	if window < 30*time.Second || window > interval {
		return errors.New("--tick-window must be at least 30s and at most --interval")
	}
	if maxVaults < 1 || maxVaults > 10_000 {
		return errors.New("--max-vaults must be within [1, 10000]")
	}
	if hireWatch != 0 && (hireWatch < time.Second || hireWatch >= interval) {
		return errors.New("--hire-watch must be 0 (off), or at least 1s and below --interval")
	}
	if hireRange < 1 || hireRange > 100_000 {
		return errors.New("--hire-watch-range must be within [1, 100000]")
	}

	red := &redact.Redactor{}
	defer func() { err = redactedError(red, err) }()
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))

	cfg, err := config.LoadFleet(paths, nil)
	if err != nil {
		return errors.New(red.Error(err))
	}
	if dryRun && cfg.Reporting() {
		// A dry run takes no lock and may run beside the live fleet: it must never sign authorizations or reports.
		return fmt.Errorf("--dry-run does not send signed reports; unset %s and %s", config.EnvReporterKeyFile, config.EnvIndexerIngestURL)
	}
	red.Add(cfg.Secrets()...)
	if cfg.FeatureAgentProposals {
		return fmt.Errorf("%s is reserved for agent-proposed transactions and is not implemented; unset it", config.EnvFeatureAgentProposals)
	}
	// A unit still trades while its receipt is awaited, so a vault starts only when the receipt timeout and the signal
	// and model calls fit in what is left of the window.
	exe := cfg.Chain.Execution
	reserve := time.Duration(exe.ReceiptTimeoutSeconds)*time.Second + time.Duration(exe.ProviderTimeoutSecs)*time.Second + 15*time.Second
	if reserve >= window {
		return fmt.Errorf("--tick-window %s must exceed the per-unit reserve %s (receipt timeout, provider timeout, and signal fetches)", window, reserve)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	rc, err := rpc.DialContext(ctx, cfg.RPCURL.Value())
	if err != nil {
		return errors.New(red.Error(fmt.Errorf("dial RPC: %w", err)))
	}
	client := ethclient.NewClient(rc)
	defer client.Close()
	chainID, err := client.ChainID(ctx)
	if err != nil {
		return errors.New(red.Error(fmt.Errorf("read chain ID: %w", err)))
	}
	if chainID.Uint64() != cfg.Chain.ChainID {
		return fmt.Errorf("RPC chain ID %s does not match config %d", chainID, cfg.Chain.ChainID)
	}

	var signer exec.Signer
	var operator common.Address
	if operatorHex != "" {
		if !common.IsHexAddress(operatorHex) {
			return errors.New("--operator is not an address")
		}
		operator = common.HexToAddress(operatorHex)
	}
	switch {
	case cfg.OperatorKey.IsSet():
		ks, err := exec.LoadOperatorSigner(cfg.OperatorKey, chainID)
		if err != nil {
			return err
		}
		if operatorHex != "" && ks.Address() != operator {
			return errors.New("the operator key does not match --operator")
		}
		signer, operator = ks, ks.Address()
	case !dryRun:
		return fmt.Errorf("set %s, or %s with %s, to submit transactions, or use --dry-run with --operator",
			config.EnvOperatorKeyFile, config.EnvOperatorKeystoreFile, config.EnvOperatorPasswordFile)
	case operatorHex == "":
		return errors.New("--dry-run without an operator key needs --operator")
	}
	if dryRun {
		signer = nil
	}

	// One signing process per operator: every vault shares the key, its nonces, and its gas.
	if !dryRun {
		lock, err := oplock.Acquire(cfg.LockDir, cfg.Chain.ChainID, operator)
		if err != nil {
			return err
		}
		defer lock.Release()
		logger.Info("operator lock held", "path", lock.Path())
	}

	resolver := &route.Resolver{ChainID: cfg.Chain.ChainID}
	for _, s := range cfg.Chain.Uniswap.StaticRoutes {
		r, err := s.Route()
		if err != nil {
			return err
		}
		resolver.Static = append(resolver.Static, r)
	}
	if cfg.UniswapAPIKey.IsSet() {
		api, err := route.NewUniswap(cfg.Chain.Uniswap.TradingAPIURL, cfg.UniswapAPIKey, 10*time.Second, nil)
		if err != nil {
			return err
		}
		resolver.API = api
	}

	srcFactory := fleetSources(sources.NewHTTP(sources.CoinbaseHost), client, sdkSkew(exe.FeedFutureSkew()))
	model := func() (sdk.DecisionModel, error) {
		if !cfg.OpenRouterAPIKey.IsSet() {
			return nil, nil
		}
		or, err := provider.NewOpenRouter(provider.OpenRouterOptions{
			APIKey: cfg.OpenRouterAPIKey, Timeout: time.Duration(exe.ProviderTimeoutSecs) * time.Second,
		})
		if err != nil {
			return nil, fmt.Errorf("decision model: %w", err)
		}
		return farmhand.SDKModel{Checker: or}, nil
	}

	idx := settings.IndexerClient{BaseURL: strings.TrimRight(cfg.IndexerURL, "/")}
	verifier := settings.EthChain{RPC: rc, Operator: operator, GuardedAdapters: cfg.Chain.Uniswap.GuardedAdapters}
	if settings.IsHedera(cfg.Chain.ChainID) {
		verifier.Mirror = settings.NewMirrorClient(cfg.Chain.ChainID, cfg.Chain.MirrorURL)
	}
	var reporting *fleet.Reporting
	if cfg.Reporting() {
		if reporting, err = fleetReporting(cfg, idx, red); err != nil {
			return err
		}
	}
	fc := fleetSchedule(interval, window, reserve)
	fc.Chain, fc.Operator, fc.Signer, fc.DryRun, fc.StateDir = cfg.Chain, operator, signer, dryRun, cfg.StateDir
	fc.MaxVaults, fc.Sources, fc.Model = maxVaults, srcFactory, model
	fc.MarketFor, fc.Resolver, fc.Redactor, fc.Logger, fc.Reporting = referenceMarket, resolver, red, logger, reporting
	fc.Fills, fc.Logs = fills.IndexerClient{BaseURL: strings.TrimRight(cfg.IndexerURL, "/")}, client
	fl, err := fleet.New(fc, client, idx, verifier)
	if err != nil {
		return err
	}
	defer fl.Close()

	logger.Info("fleet starting", "chain", cfg.Chain.Name, "chainId", cfg.Chain.ChainID, "operator", operator.Hex(),
		"dryRun", dryRun, "interval", interval, "hireWatch", hireWatch, "tickWindow", window, "maxVaults", maxVaults, "stateDir", cfg.StateDir,
		"decisionModel", cfg.OpenRouterAPIKey.IsSet(), "reporting", reporting != nil, "roster", strings.Join(sdk.Roster(), ","))
	if once {
		rep := fl.Tick(ctx)
		return rep.Err
	}
	if hireWatch > 0 {
		if err := fl.WatchHires(fleet.HireWatch{Logs: client, Interval: hireWatch, MaxRange: hireRange}); err != nil {
			return err
		}
	}
	return fl.Run(ctx, interval)
}

// fleetReporting loads the reporter key and the operator key that signs its authorizations. The ingest URL is
// registered with the redactor, so the indexer's address never reaches logs or audit records.
func fleetReporting(cfg config.Fleet, idx settings.IndexerClient, red *redact.Redactor) (*fleet.Reporting, error) {
	key, err := config.ReadKeyFile(cfg.ReporterKeyFile)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", config.EnvReporterKeyFile, err)
	}
	opKey, err := cfg.OperatorKey.Load()
	if err != nil {
		return nil, err
	}
	red.Add(reporter.URLParts(cfg.IngestURL)...)
	ingest, err := reporter.NewClient(cfg.IngestURL, reporter.ClientOptions{})
	if err != nil {
		return nil, err
	}
	return &fleet.Reporting{Key: key, OperatorKey: opKey, Ingest: ingest, Current: idx.GrantAuthorization}, nil
}

// fleetSources is the production signal source factory: the same sources.ForNeeds the single farmhand uses, for every
// signal the unit's engine needs, including the News Gate's when its settings turn it on.
func fleetSources(httpSrc *sources.HTTP, caller sources.Caller, skew time.Duration) fleet.SourceFactory {
	return func(eng *sdk.Engine, market string, feed common.Address) ([]sdk.AnySource, error) {
		return sources.ForNeeds(eng.Signals(), []string{market}, sources.Env{
			HTTP: httpSrc, Caller: caller, Feeds: map[string]common.Address{market: feed}, ClockSkew: skew,
		})
	}
}

// fleetSchedule is the tick timing the CLI gives the fleet: Interval, the --interval cadence that each tick's
// nextCheckAt in the journal and the signed holds is one interval after; Window, the --tick-window bound on one tick;
// and the per-unit reserve. Interval is set explicitly: left zero, the fleet would fall back to the window.
func fleetSchedule(interval, window, reserve time.Duration) fleet.Config {
	return fleet.Config{Interval: interval, Window: window, VaultReserve: reserve}
}
