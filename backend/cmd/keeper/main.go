// Command keeper is the permissionless range-order keeper. It holds no vault permission and never the operator key:
// from a funded gas-only key it calls only closeCrossed (collect a fully crossed order) and unwind (close an order
// past its age limit or whose permit ended) on the FrogVault v2 vaults it follows. Both calls pay only the vault.
//
// After every pass in which all chain reads succeeded, it signs a heartbeat with its key and writes it to
// --heartbeat-file, and serves it at GET /healthz when --listen is set. Runners refuse to place new orders while
// the heartbeat is stale (rule R36). With --dry-run it simulates and logs what it would send, and its heartbeat
// says so, so runners do not count on it.
package main

import (
	"context"
	"crypto/ecdsa"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/ethclient"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/exec"
	"github.com/Papi94/frog-farm-xyz/backend/internal/rangeorder"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

func main() {
	if err := run(os.Args[1:], os.Getenv); err != nil {
		fmt.Fprintln(os.Stderr, "keeper:", err)
		os.Exit(1)
	}
}

func run(args []string, getenv func(string) string) (err error) {
	var (
		cfgPath, hbPath, listen string
		interval                time.Duration
		dryRun, once            bool
	)
	fs := flag.NewFlagSet("keeper", flag.ContinueOnError)
	fs.StringVar(&cfgPath, "config", "", "keeper config JSON")
	fs.StringVar(&hbPath, "heartbeat-file", "keeper-heartbeat.json", "where to write the signed heartbeat")
	fs.StringVar(&listen, "listen", "", "optional health endpoint address, loopback or tailnet only, such as 100.101.102.103:8090")
	fs.DurationVar(&interval, "interval", 30*time.Second, "pass interval K")
	fs.BoolVar(&dryRun, "dry-run", false, "simulate only; never sign a transaction")
	fs.BoolVar(&once, "once", false, "run one pass and exit")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if cfgPath == "" {
		return errors.New("--config is required")
	}
	if interval < 5*time.Second {
		return errors.New("--interval must be at least 5s")
	}
	if listen != "" {
		if err := CheckListen(listen); err != nil {
			return err
		}
	}
	cfg, maxFee, minBal, err := LoadConfig(cfgPath)
	if err != nil {
		return err
	}
	rpcURL := strings.TrimSpace(getenv(EnvRPCURL))
	if rpcURL == "" {
		return fmt.Errorf("%s is required", EnvRPCURL)
	}
	if err := config.CheckRPCURL(rpcURL); err != nil {
		return err
	}
	red := &redact.Redactor{}
	red.Add(config.URLSecretParts(rpcURL)...)
	defer func() {
		if err != nil {
			err = errors.New(red.Error(err))
		}
	}()

	key, err := LoadKey(getenv)
	if err != nil {
		return err
	}
	if key == nil {
		if !dryRun {
			return fmt.Errorf("set %s, or %s with %s, or use --dry-run", EnvKeyFile, EnvKeystoreFile, EnvPasswordFile)
		}
		// A dry run without a key signs its (dry-run) heartbeat with a throwaway key.
		if key, err = crypto.GenerateKey(); err != nil {
			return err
		}
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	addr := crypto.PubkeyToAddress(key.PublicKey)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	client, err := ethclient.DialContext(ctx, rpcURL)
	if err != nil {
		return fmt.Errorf("dial RPC: %w", err)
	}
	defer client.Close()
	chainID, err := client.ChainID(ctx)
	if err != nil {
		return fmt.Errorf("read chain ID: %w", err)
	}
	if chainID.Uint64() != cfg.ChainID {
		return fmt.Errorf("RPC chain ID %s does not match config %d", chainID, cfg.ChainID)
	}

	sender := &rangeorder.EthSender{Chain: client, Account: addr, ChainID: chainID, MaxFeePerGas: maxFee, MaxGas: cfg.MaxGas,
		Allowed: rangeorder.KeeperSelectors()}
	if cfg.OPStack {
		sender.Raw = client.Client()
	}
	if !dryRun {
		sender.Signer = keeperSigner{key: key, addr: addr, chainID: chainID}
	}
	if err := rangeorder.CheckKeeperSender(sender); err != nil {
		return err
	}
	var vaults []rangeorder.KeeperVault
	for _, v := range cfg.Vaults {
		vaults = append(vaults, rangeorder.KeeperVault{Vault: rangeorder.NewVaultBinding(client, v.Address), StartBlock: v.StartBlock})
	}
	hs := &healthState{}
	k := &rangeorder.Keeper{
		ChainID: cfg.ChainID, Vaults: vaults, Sender: sender, Key: key, DryRun: dryRun,
		Publish: func(b []byte) error {
			hs.set(b)
			return rangeorder.WriteFileAtomic(hbPath, b)
		},
		Balance:       func(ctx context.Context) (*big.Int, error) { return client.BalanceAt(ctx, addr, nil) },
		MinBalanceWei: minBal,
	}
	if dryRun {
		k.Balance = nil // a dry run sends nothing, so its balance does not matter
	}
	logger.Info("keeper starting", "keeper", addr.Hex(), "chainId", cfg.ChainID, "vaults", len(vaults), "dryRun", dryRun,
		"interval", interval.String())

	if listen != "" {
		srv := &http.Server{Addr: listen, Handler: hs, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 5 * time.Second,
			WriteTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second}
		go func() {
			if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				logger.Error("health endpoint stopped", "err", red.Error(err))
			}
		}()
		defer srv.Close()
	}

	pass := func() {
		pctx, cancel := context.WithTimeout(ctx, interval*4)
		defer cancel()
		res, err := k.Pass(pctx)
		if err != nil {
			logger.Error("pass failed; heartbeat not refreshed", "err", red.Error(err))
			return
		}
		logger.Info("pass", "block", res.Block, "positions", res.Positions, "collected", res.Collected,
			"unwound", res.Unwound, "failed", res.Failed, "dryRun", dryRun)
	}
	pass()
	if once {
		return nil
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
			pass()
		}
	}
}

// keeperSigner signs with the in-memory gas-only key. It never prints the key.
type keeperSigner struct {
	key     *ecdsa.PrivateKey
	addr    common.Address
	chainID *big.Int
}

func (s keeperSigner) Address() common.Address { return s.addr }
func (s keeperSigner) SignTx(tx *types.Transaction) (*types.Transaction, error) {
	return types.SignTx(tx, types.LatestSignerForChainID(s.chainID), s.key)
}
func (s keeperSigner) String() string { return "keeperSigner(" + s.addr.Hex() + ")" }

var _ exec.Signer = keeperSigner{}

// healthState serves the latest signed heartbeat.
type healthState struct {
	mu sync.Mutex
	b  []byte
}

func (h *healthState) set(b []byte) {
	h.mu.Lock()
	h.b = append([]byte(nil), b...)
	h.mu.Unlock()
}

func (h *healthState) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || r.URL.Path != "/healthz" {
		http.NotFound(w, r)
		return
	}
	h.mu.Lock()
	b := h.b
	h.mu.Unlock()
	if b == nil {
		http.Error(w, "no heartbeat yet", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(b)
}
