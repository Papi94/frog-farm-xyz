// Command farmhand runs the Stock Trader Farmhand: one tick by default, or a loop with --interval.
// With --dry-run it simulates swaps from the grant operator address and never signs or submits.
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
	"github.com/ethereum/go-ethereum/ethclient"

	"github.com/Papi94/frog-farm-xyz/backend/internal/audit"
	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/farmhand"
	"github.com/Papi94/frog-farm-xyz/backend/internal/market"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/vault"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "farmhand:", err)
		os.Exit(1)
	}
}

func run() (err error) {
	var (
		paths    config.Paths
		interval time.Duration
		dryRun   bool
	)
	flag.StringVar(&paths.ChainConfig, "chain-config", "", "chain config JSON (or "+config.EnvChainConfig+")")
	flag.StringVar(&paths.Params, "params", "", "stock-trader.v1 parameters JSON (or "+config.EnvParams+")")
	flag.StringVar(&paths.AuditLog, "audit-log", "", "append-only audit JSONL (or "+config.EnvAuditLog+")")
	flag.DurationVar(&interval, "interval", 0, "run a tick every interval; 0 runs one tick and exits")
	flag.BoolVar(&dryRun, "dry-run", false, "simulate only; never sign or submit")
	flag.Parse()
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
	if cfg.OperatorKeyFile != "" {
		ks, err := exec.LoadKeySigner(cfg.OperatorKeyFile, chainID)
		if err != nil {
			return err
		}
		signer, operator = ks, ks.Address()
	} else if !dryRun {
		return fmt.Errorf("set %s to submit transactions, or use --dry-run", config.EnvOperatorKeyFile)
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

	prov, err := newProvider(cfg)
	if err != nil {
		return err
	}

	resolver := &route.Resolver{ChainID: cfg.Chain.ChainID}
	for _, s := range cfg.Chain.Uniswap.StaticRoutes {
		p, _ := s.Bytes() // validated at load
		resolver.Static = append(resolver.Static, route.Static{TokenIn: s.TokenIn, TokenOut: s.TokenOut, Path: p})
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
		feeds[t.Address] = t.Feed
	}
	exe := cfg.Chain.Execution
	pol, err := policy.New(policy.Config{
		ChainID:       cfg.Chain.ChainID,
		Params:        prm,
		Operator:      operator,
		ExpectedFeeds: feeds,
		MarketOpen:    cfg.Chain.MarketHours.IsOpen,
		DecisionTTL:   time.Duration(exe.DecisionTTLSeconds) * time.Second,
		Deadline:      time.Duration(exe.DeadlineSeconds) * time.Second,
	}, vc, resolver)
	if err != nil {
		return err
	}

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
		ReceiptTimeout: time.Duration(exe.ReceiptTimeoutSeconds) * time.Second,
	})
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
		Snapshots:       market.NewReader(client),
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

	logger.Info("farmhand starting", "chain", cfg.Chain.Name, "chainId", cfg.Chain.ChainID, "vault", prm.Vault.Hex(),
		"operator", operator.Hex(), "provider", prov.Name(), "model", prov.Model(), "dryRun", dryRun, "interval", interval)
	for {
		rec, err := fh.Tick(ctx)
		attrs := []any{"decision", kindOf(rec), "snapshot", rec.SnapshotHash}
		if rec.Policy != nil && rec.Policy.Reason != "" {
			attrs = append(attrs, "reason", red.String(rec.Policy.Reason))
		}
		if rec.Policy != nil && rec.Policy.RateLimit != nil {
			attrs = append(attrs, "executionsRemaining", rec.Policy.RateLimit.Remaining)
		}
		if rec.Execution != nil {
			attrs = append(attrs, "execution", rec.Execution.Status, "tx", rec.Execution.TxHash)
			if sim := rec.Execution.Simulation; sim != nil && !sim.OK && sim.Error != "" {
				attrs = append(attrs, "simulationError", red.String(sim.Error))
			}
			if rec.Execution.Error != "" {
				attrs = append(attrs, "executionError", red.String(rec.Execution.Error))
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
