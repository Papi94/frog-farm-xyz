// Command drip is the testnet tester funding drip: POST /v1/drip sends a tester's address a small amount of HBAR and
// the demo tokens from a hot wallet, behind Cloudflare Turnstile and server-side rate limits. GET /v1/drip/status
// says whether the drip is on and when an address may receive one. TESTNET ONLY. See internal/drip and the README.
//
//	DRIP_KEY_FILE=/path/key TURNSTILE_SECRET_FILE=/path/secret drip --config drip.json
//
// Both files hold one secret each (the hot wallet's hex private key, the Turnstile secret key) and must be 0600 or
// systemd credentials. Neither value is ever logged.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/rpc"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/drip"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/units"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "drip:", err)
		os.Exit(1)
	}
}

func run() error {
	var configPath string
	flag.StringVar(&configPath, "config", os.Getenv(drip.EnvConfig), "drip config JSON (or "+drip.EnvConfig+")")
	flag.Parse()
	if configPath == "" {
		return errors.New("--config is required")
	}
	cfg, err := drip.LoadConfig(configPath)
	if err != nil {
		return err
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	red := &redact.Redactor{}
	red.Add(cfg.RPCURL)

	keyFile := strings.TrimSpace(os.Getenv(drip.EnvKeyFile))
	if keyFile == "" {
		return fmt.Errorf("%s is required", drip.EnvKeyFile)
	}
	key, err := config.ReadKeyFile(keyFile)
	if err != nil {
		return fmt.Errorf("%s: %w", drip.EnvKeyFile, err)
	}
	var verifier drip.Verifier
	if f := strings.TrimSpace(os.Getenv(drip.EnvTurnstileSecretFile)); f != "" {
		b, err := config.ReadSecretFile(f)
		if err != nil {
			return fmt.Errorf("%s: %w", drip.EnvTurnstileSecretFile, err)
		}
		if len(b) == 0 {
			return fmt.Errorf("%s: empty", drip.EnvTurnstileSecretFile)
		}
		secret := redact.NewSecret(string(b))
		clear(b)
		red.Add(secret.Value())
		verifier = drip.NewTurnstile(secret, cfg.Turnstile)
	} else if cfg.Turnstile.Required {
		return fmt.Errorf("turnstile.required is true but %s is not set", drip.EnvTurnstileSecretFile)
	} else {
		logger.Warn("TURNSTILE CHECK OFF: local development only")
		verifier = drip.NoTurnstile{}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	rc, err := rpc.DialContext(ctx, cfg.RPCURL)
	if err != nil {
		return errors.New(red.Error(fmt.Errorf("dial RPC: %w", err)))
	}
	client := ethclient.NewClient(rc)
	defer client.Close()
	chainID, err := client.ChainID(ctx)
	if err != nil {
		return errors.New(red.Error(fmt.Errorf("read chain ID: %w", err)))
	}
	if chainID.Uint64() != cfg.ChainID {
		return fmt.Errorf("RPC chain ID %s does not match config %d", chainID, cfg.ChainID)
	}
	signer := exec.NewKeySigner(key, chainID)
	svc, err := drip.New(ctx, cfg, client, signer, verifier, logger, nil)
	if err != nil {
		return errors.New(red.Error(err))
	}
	defer svc.Close()
	svc.SetRedactor(red)
	eff := svc.Settings()
	args := []any{"chainId", cfg.ChainID, "hotWallet", signer.Address().Hex(), "listen", cfg.Listen, "enabled", cfg.Enabled,
		"native", units.Format(cfg.NativeAmount, 18) + " " + cfg.NativeSymbol,
		"hourlyCap", units.Format(cfg.HourlyCap, 18), "dailyCap", units.Format(cfg.DailyCap, 18), "minBalance", units.Format(cfg.MinBalance, 18),
		"addressCooldown", cfg.AddressCooldown, "ipCooldown", cfg.IPCooldown, "ipMaxClaims", cfg.IPMaxClaims, "turnstile", cfg.Turnstile.Required, "trustCloudflareIP", cfg.TrustCFIP}
	for _, t := range eff.Tokens {
		args = append(args, t.Symbol, units.Format(t.Amount, t.Decimals))
	}
	logger.Info("drip starting", args...)

	ln, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		return err
	}
	srv := &http.Server{
		Handler:           svc.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      cfg.RespondWithin + 30*time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
	}
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		svc.Run(ctx)
	}()
	srvErr := make(chan error, 1)
	go func() { srvErr <- srv.Serve(ln) }()
	select {
	case <-ctx.Done():
	case err = <-srvErr:
	}
	shut, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(shut)
	stop()
	<-workerDone
	if errors.Is(err, http.ErrServerClosed) {
		err = nil
	}
	return err
}
