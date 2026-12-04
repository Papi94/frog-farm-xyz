// Command farmhand runs the Stock Trader Farmhand: one tick by default, or a loop with --interval.
// With --dry-run it simulates swaps from the grant operator address and never signs or submits.
// With REPORTER_KEY_FILE, REPORTER_AUTHORIZATION_FILE, and INDEXER_INGEST_URL set, it also sends signed reports.
//
// `farmhand authorize-reporter` signs the reporter authorization file with the operator key.
//
// `farmhand fleet` is the hosted runner: one process per chain and operator key that serves every vault which hired
// a Farmhand with grants to that operator, from the owners' on-chain settings.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"math/big"
	"os"
	"os/signal"
	"syscall"
	"time"
	_ "time/tzdata" // market hours need IANA zones on hosts without zoneinfo

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/ethclient"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/farmhand"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/minout"
	"github.com/Papi94/frog-farm-xyz/backend/internal/oplock"
	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/preflight"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/reporter"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

// reportDrainTimeout bounds how long shutdown waits for queued reports.
const reportDrainTimeout = 20 * time.Second

func main() {
	var err error
	switch {
	case len(os.Args) > 1 && os.Args[1] == "authorize-reporter":
		err = authorizeReporter(os.Args[2:], os.Getenv, os.Stdout, os.Stderr, time.Now)
	case len(os.Args) > 1 && os.Args[1] == "fleet":
		err = runFleet(os.Args[2:])
	default:
		err = run(os.Args[1:])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "farmhand:", err)
		os.Exit(1)
	}
}

func run(args []string) (err error) {
	var (
		paths    config.Paths
		interval time.Duration
		dryRun   bool
	)
	fs := flag.NewFlagSet("farmhand", flag.ExitOnError)
	fs.StringVar(&paths.ChainConfig, "chain-config", "", "chain config JSON (or "+config.EnvChainConfig+")")
	fs.StringVar(&paths.Params, "params", "", "stock-trader.v1 parameters JSON (or "+config.EnvParams+")")
	fs.StringVar(&paths.AuditLog, "audit-log", "", "append-only audit JSONL (or "+config.EnvAuditLog+")")
	fs.StringVar(&paths.LockDir, "lock-dir", "", "directory for the per-operator lock a signing run takes (or "+config.EnvLockDir+"; default: the audit log's directory)")
	fs.DurationVar(&interval, "interval", 0, "run a tick every interval; 0 runs one tick and exits")
	fs.BoolVar(&dryRun, "dry-run", false, "simulate only; never sign or submit")
	sdkFlags := registerSDKFlags(fs)
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q; the subcommands are authorize-reporter and fleet", fs.Arg(0))
	}
	if interval != 0 && interval < 30*time.Second {
		return errors.New("--interval must be 0 or at least 30s")
	}

	red := &redact.Redactor{}
	// Every error leaving run is printed by main, so redact it here once. Tick and RPC errors can quote the RPC URL,
	// which may embed a provider key.
	defer func() { err = redactedError(red, err) }()
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))

	cfg, err := config.Load(paths, nil)
	if err != nil {
		return errors.New(red.Error(err))
	}
	red.Add(cfg.Secrets()...)
	if cfg.FeatureAgentProposals {
		return fmt.Errorf("%s is reserved for agent-proposed transactions and is not implemented; unset it", config.EnvFeatureAgentProposals)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	client, err := ethclient.DialContext(ctx, cfg.RPCURL.Value())
	if err != nil {
		return errors.New(red.Error(fmt.Errorf("dial RPC: %w", err)))
	}
	defer client.Close()
	chainID, err := client.ChainID(ctx)
	if err != nil {
		return errors.New(red.Error(fmt.Errorf("read chain ID: %w", err)))
	}
	if chainID.Uint64() != cfg.Chain.ChainID {
		return fmt.Errorf("RPC chain ID %s does not match config %d", chainID, cfg.Chain.ChainID)
	}

	prm := cfg.Params
	vc := vault.NewClient(client, prm.Vault)

	// Operator: the signer's address, or in dry-run without a key, the operator recorded on the first grant.
	var signer exec.Signer
	var operator common.Address
	if cfg.OperatorKey.IsSet() {
		ks, err := exec.LoadOperatorSigner(cfg.OperatorKey, chainID)
		if err != nil {
			return err
		}
		signer, operator = ks, ks.Address()
	} else if !dryRun {
		return fmt.Errorf("set %s, or %s with %s, to submit transactions, or use --dry-run",
			config.EnvOperatorKeyFile, config.EnvOperatorKeystoreFile, config.EnvOperatorPasswordFile)
	} else {
		id := prm.GrantIDs.Buy
		if id == nil {
			id = prm.GrantIDs.Sell
		}
		g, err := vc.GetGrant(ctx, id)
		if err != nil {
			return errors.New(red.Error(fmt.Errorf("read grant: %w", err)))
		}
		if !g.Exists() {
			return fmt.Errorf("grant %s does not exist", id)
		}
		operator = g.Operator
	}

	// One signing process per operator: a second would race on nonces and rate-limit windows. Dry runs never sign, so
	// they take no lock and can run beside a live farmhand.
	if !dryRun {
		lock, err := oplock.Acquire(cfg.LockDir, cfg.Chain.ChainID, operator)
		if err != nil {
			return err
		}
		defer lock.Release()
		logger.Info("operator lock held", "path", lock.Path())
	}

	prov, err := newProvider(cfg)
	if err != nil {
		return err
	}

	resolver := &route.Resolver{ChainID: cfg.Chain.ChainID}
	for _, s := range cfg.Chain.Uniswap.StaticRoutes {
		r, err := s.Route() // validated at load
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

	feeds := map[common.Address]common.Address{}
	for _, t := range cfg.Chain.Tokens {
		if t.Feed != (common.Address{}) {
			feeds[t.Address] = t.Feed
		}
	}
	exe := cfg.Chain.Execution
	var maxFee *big.Int
	if v := exe.MaxFeePerGas(); v > 0 {
		maxFee = new(big.Int).SetUint64(v)
	}
	executor, err := exec.New(client, exec.Options{
		ChainID:        chainID,
		Vault:          prm.Vault,
		From:           operator,
		Signer:         signer,
		DryRun:         dryRun,
		MaxGas:         exe.MaxGas,
		MaxFeePerGas:   maxFee,
		FeeMode:        exe.FeeMode,
		ReceiptTimeout: time.Duration(exe.ReceiptTimeoutSeconds) * time.Second,
	})
	if err != nil {
		return err
	}

	checker, err := preflight.New(preflight.Config{
		Operator:          operator,
		MaxGas:            exe.MaxGas,
		GasTrades:         cfg.Chain.Preflight.OperatorGasTrades,
		InventoryAdapters: cfg.Chain.Preflight.InventoryAdapters,
	}, client, executor)
	if err != nil {
		return err
	}
	pol, err := policy.New(policy.Config{
		ChainID:       cfg.Chain.ChainID,
		Params:        prm,
		Operator:      operator,
		ExpectedFeeds: feeds,
		MarketOpen:    cfg.Chain.MarketHours.IsOpen,
		DecisionTTL:   time.Duration(exe.DecisionTTLSeconds) * time.Second,
		Deadline:      time.Duration(exe.DeadlineSeconds) * time.Second,
		Preflight:     checker,
		Quotes: &minout.Venue{Caller: client, Vault: prm.Vault, QuoterV2: cfg.Chain.Uniswap.QuoterV2,
			V4Quoter: cfg.Chain.Uniswap.V4Quoter, Guarded: cfg.Chain.Uniswap.GuardedAdapters},
		GuardedAdapters: cfg.Chain.Uniswap.GuardedAdapters,
	}, vc, resolver)
	if err != nil {
		return err
	}

	trades, err := audit.Trades(cfg.AuditLog)
	if err != nil {
		return fmt.Errorf("read audit log: %w", err)
	}
	log, err := audit.Open(cfg.AuditLog, red)
	if err != nil {
		return err
	}
	defer log.Close()

	// Signed reporting runs beside the loop. A misconfiguration stops startup; a file that revokes or omits every
	// configured grant turns reporting off, though its revocations are still delivered; once running, reporting
	// failures are only logged and audited.
	var reports *reporter.Reporter
	if cfg.Reporting.Enabled() {
		reports, err = startReporter(cfg, operator, log, red, logger)
		switch {
		case errors.Is(err, reporter.ErrNoAuthorizedGrants):
			logger.Warn("signed reporting is off: " + reporter.ErrNoAuthorizedGrants.Error())
			reports, err = nil, nil
		case err != nil:
			return err
		}
	}
	if reports != nil {
		defer func() {
			dctx, cancel := context.WithTimeout(context.Background(), reportDrainTimeout)
			defer cancel()
			if reports.Close(dctx) != nil {
				logger.Warn("reporter: queued reports abandoned at shutdown")
			}
		}()
	}

	stock, _ := cfg.Chain.Token(prm.StockToken)
	quote, _ := cfg.Chain.Token(prm.QuoteToken)
	fh := &farmhand.Farmhand{
		Params: prm,
		Request: market.Request{
			ChainID: cfg.Chain.ChainID, Vault: prm.Vault,
			StockToken: stock.Address, StockSymbol: stock.Symbol,
			QuoteToken: quote.Address, QuoteSymbol: quote.Symbol,
			SequencerFeed: cfg.Chain.SequencerUptimeFeed,
			BuyGrant:      prm.GrantIDs.Buy, SellGrant: prm.GrantIDs.Sell,
		},
		Snapshots:       market.NewReader(client).WithFutureSkew(cfg.Chain.Execution.FeedFutureSkew()),
		Provider:        prov,
		ProviderTimeout: time.Duration(exe.ProviderTimeoutSecs) * time.Second,
		Policy:          pol,
		Executor:        executor,
		Audit:           log,
		Redactor:        red,
		MarketOpen:      cfg.Chain.MarketHours.IsOpen,
		Operator:        operator.Hex(),
		DryRun:          dryRun,
		Now:             time.Now,
		Trades:          trades,
	}
	if reports != nil {
		fh.Reports = reports
	}

	if err := sdkFlags.attach(fh, cfg, pol, client, logger); err != nil {
		return err
	}
	logger.Info("farmhand starting", "chain", cfg.Chain.Name, "chainId", cfg.Chain.ChainID, "vault", prm.Vault.Hex(),
		"operator", operator.Hex(), "provider", prov.Name(), "model", prov.Model(), "dryRun", dryRun, "interval", interval,
		"reporting", reports != nil && reports.Reporting())
	for {
		rec, err := fh.Tick(ctx)
		attrs := []any{"decision", kindOf(rec), "snapshot", rec.SnapshotHash}
		if rec.Policy != nil && rec.Policy.Reason != "" {
			attrs = append(attrs, "reason", red.String(rec.Policy.Reason))
		}
		if rec.Policy != nil && rec.Policy.RateLimit != nil {
			attrs = append(attrs, "executionsRemaining", rec.Policy.RateLimit.Remaining)
		}
		attrs = append(attrs, swapAttrs(rec)...)
		if rec.Execution != nil {
			attrs = append(attrs, "execution", rec.Execution.Status, "tx", rec.Execution.TxHash)
			if sim := rec.Execution.Simulation; sim != nil && !sim.OK && sim.Error != "" {
				attrs = append(attrs, "simulationError", red.String(sim.Error))
			}
			if rec.Execution.Error != "" {
				attrs = append(attrs, "executionError", red.String(rec.Execution.Error))
			}
			if f := rec.Execution.Fee; f != nil && f.Error != "" {
				attrs = append(attrs, "feeError", red.String(f.Error))
			}
		}
		if err != nil {
			logger.Error("tick failed", append(attrs, "err", red.Error(err))...)
		} else {
			logger.Info("tick", attrs...)
		}
		if interval == 0 {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(interval):
		}
	}
}

// startReporter loads the reporter key and authorization file and starts the reporter. It refuses a reporter key
// that is the operator key. The ingest URL is registered with the redactor, so the indexer's address never reaches
// logs or audit records.
func startReporter(cfg config.Config, operator common.Address, log reporter.Auditor, red *redact.Redactor, logger *slog.Logger) (*reporter.Reporter, error) {
	key, err := config.ReadKeyFile(cfg.Reporting.KeyFile)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", config.EnvReporterKeyFile, err)
	}
	if crypto.PubkeyToAddress(key.PublicKey) == operator {
		return nil, fmt.Errorf("%s holds the operator key; reports must be signed by a separate reporter key", config.EnvReporterKeyFile)
	}
	auths, err := reporter.ReadAuthorizations(cfg.Reporting.AuthorizationFile)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", config.EnvReporterAuthorizationFile, err)
	}
	red.Add(reporter.URLParts(cfg.Reporting.IngestURL)...)
	client, err := reporter.NewClient(cfg.Reporting.IngestURL, reporter.ClientOptions{})
	if err != nil {
		return nil, err
	}
	seqs, err := reporter.OpenSequences(reporter.SequencePath(cfg.AuditLog))
	if err != nil {
		return nil, err
	}
	prm := cfg.Params
	rep, err := reporter.New(reporter.Options{
		ChainID:        cfg.Chain.ChainID,
		Vault:          prm.Vault,
		Operator:       operator,
		Key:            key,
		Authorizations: auths,
		Pairing: reporter.Pairing{
			BuyGrant: prm.GrantIDs.Buy, SellGrant: prm.GrantIDs.Sell,
			StockToken: prm.StockToken, QuoteToken: prm.QuoteToken,
		},
		Sequences: seqs,
		Ingest:    client,
		Redactor:  red,
		Audit:     log,
		Logger:    logger,
		Farmhand:  params.Farmhand,
		Strategy:  audit.Strategy{Name: policy.StrategyName, Version: params.StrategyVersion},
	})
	if err != nil {
		return nil, fmt.Errorf("signed reporting: %w", err)
	}
	if rep.Reporting() {
		logger.Info("signed reporting enabled", "reporter", rep.Address().Hex(), "sequences", seqs.Path())
	} else {
		logger.Warn("signed reporting is off: "+reporter.ErrNoAuthorizedGrants.Error()+"; delivering its revocations only",
			"reporter", rep.Address().Hex())
	}
	return rep, nil
}

// swapAttrs lists what a swap decision would do: size, oracle floor, route, simulated output, fee plan, and, in a dry
// run, the exact execute calldata. Every value is public chain data; none is secret.
func swapAttrs(rec audit.Record) []any {
	var a []any
	if p := rec.Policy; p != nil {
		if p.TargetIn != nil {
			a = append(a, "targetIn", p.TargetIn.String())
		}
		if p.Floor != nil {
			a = append(a, "oracleFloor", p.Floor.String())
		}
		if r := p.Route; r != nil {
			a = append(a, "routeEncoding", string(r.Encoding), "routeHash", r.Hash.Hex())
		}
		if p.Kind == decision.KindSwap {
			d := p.Decision
			a = append(a, "grant", d.GrantID.String(), "amountIn", d.AmountIn.String(), "minAmountOut", d.MinAmountOut.String())
		}
	}
	if e := rec.Execution; e != nil {
		if s := e.Simulation; s != nil && s.AmountOut != nil {
			a = append(a, "simulatedOut", s.AmountOut.String())
		}
		if f := e.Fee; f != nil {
			a = append(a, "feeMode", f.Mode, "gasEstimate", f.GasEstimate, "gasLimit", f.GasLimit)
			if f.GasPrice != nil {
				a = append(a, "gasPriceWei", f.GasPrice.String())
			}
			if f.MaxCost != nil {
				a = append(a, "maxCostWei", f.MaxCost.String())
			}
		}
		if e.Calldata != "" {
			a = append(a, "calldata", e.Calldata)
		}
	}
	return a
}

func kindOf(r audit.Record) string {
	if r.Policy == nil {
		return "none"
	}
	return string(r.Policy.Kind)
}

func newProvider(cfg config.Config) (provider.Provider, error) {
	p := cfg.Params.Provider
	switch p.Name {
	case "jev":
		return provider.NewJEV(provider.JEVOptions{
			BaseURL: cfg.TypesafeAPIURL,
			APIKey:  cfg.TypesafeAPIKey,
			Model:   p.Model,
			Timeout: time.Duration(cfg.Chain.Execution.ProviderTimeoutSecs) * time.Second,
		})
	case "openrouter":
		return provider.NewOpenRouter(provider.OpenRouterOptions{
			APIKey:  cfg.OpenRouterAPIKey,
			Model:   p.Model,
			Timeout: time.Duration(cfg.Chain.Execution.ProviderTimeoutSecs) * time.Second,
		})
	case "mock":
		choice, conf, err := provider.ParseMockAnswer(cfg.MockAnswer)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", config.EnvMockAnswer, err)
		}
		return provider.NewMock(p.Model, choice, conf), nil
	}
	return nil, fmt.Errorf("unknown provider %q", p.Name)
}

// redactedError returns err with every configured secret removed, or nil.
func redactedError(red *redact.Redactor, err error) error {
	if err == nil {
		return nil
	}
	return errors.New(red.Error(err))
}
