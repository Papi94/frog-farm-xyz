package config

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"

	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

// Fleet environment variables, besides the shared RPC_URL, operator key, OpenRouter, and Uniswap variables.
const (
	EnvIndexerURL = "FARMHAND_INDEXER_URL"
	EnvStateDir   = "FARMHAND_STATE_DIR"
)

// FleetPaths overrides fleet locations from flags. Empty fields fall back to the environment.
type FleetPaths struct {
	ChainConfig string
	IndexerURL  string
	StateDir    string
	LockDir     string
}

// Fleet is the configuration of `farmhand fleet`: one chain, one operator, every vault. There is no parameter file:
// each vault's parameters are its owner's settings, read from the indexer and verified on-chain.
type Fleet struct {
	Chain       Chain
	RPCURL      redact.Secret
	OperatorKey OperatorKey
	// IndexerURL is the indexer's public read API origin.
	IndexerURL string
	StateDir   string
	LockDir    string
	// OpenRouterAPIKey lends the pinned decision model to Farmhands whose settings use it. Read from
	// OPENROUTER_API_KEY_FILE (a 0600 file or a systemd credential) or OPENROUTER_API_KEY, never from a flag.
	OpenRouterAPIKey      redact.Secret
	UniswapAPIKey         redact.Secret
	FeatureAgentProposals bool
	// ReporterKeyFile and IngestURL turn on signed reports. The fleet signs each grant's reporter authorization with
	// the operator key itself, so there is no authorization file.
	ReporterKeyFile string
	IngestURL       string
}

// Reporting reports whether signed reports are configured.
func (f Fleet) Reporting() bool { return f.ReporterKeyFile != "" }

// LoadFleet builds the fleet configuration from flags, environment, and files.
func LoadFleet(p FleetPaths, getenv Getenv) (Fleet, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	chainPath := first(p.ChainConfig, getenv(EnvChainConfig))
	if chainPath == "" {
		return Fleet{}, fmt.Errorf("set --chain-config or %s", EnvChainConfig)
	}
	chain, err := LoadChain(chainPath)
	if err != nil {
		return Fleet{}, fmt.Errorf("chain config: %w", err)
	}
	f := Fleet{
		Chain:      chain,
		IndexerURL: first(p.IndexerURL, getenv(EnvIndexerURL)),
		StateDir:   first(p.StateDir, getenv(EnvStateDir)),
	}
	if f.IndexerURL == "" {
		return Fleet{}, fmt.Errorf("set --indexer-url or %s", EnvIndexerURL)
	}
	if err := CheckIndexerURL(f.IndexerURL); err != nil {
		return Fleet{}, err
	}
	if f.StateDir == "" {
		return Fleet{}, fmt.Errorf("set --state-dir or %s", EnvStateDir)
	}
	f.LockDir = first(p.LockDir, getenv(EnvLockDir), f.StateDir)
	if !filepath.IsAbs(f.StateDir) || !filepath.IsAbs(f.LockDir) {
		return Fleet{}, errors.New("the state and lock directories must be absolute paths")
	}
	if f.OperatorKey, err = OperatorKeyFromEnv(getenv); err != nil {
		return Fleet{}, err
	}
	rpc := first(getenv(EnvRPCURL), chain.RPCURL)
	if rpc == "" {
		return Fleet{}, fmt.Errorf("set rpcUrl in the chain config or %s", EnvRPCURL)
	}
	if err := checkRPCURL(rpc); err != nil {
		return Fleet{}, err
	}
	f.RPCURL = redact.NewSecret(rpc)
	if f.OpenRouterAPIKey, err = secretFromEnv(getenv, EnvOpenRouterAPIKey, EnvOpenRouterAPIKeyFile); err != nil {
		return Fleet{}, err
	}
	if f.UniswapAPIKey, err = secretFromEnv(getenv, EnvUniswapAPIKey, EnvUniswapAPIKeyFile); err != nil {
		return Fleet{}, err
	}
	if f.FeatureAgentProposals, err = parseBool(getenv(EnvFeatureAgentProposals)); err != nil {
		return Fleet{}, fmt.Errorf("%s: %w", EnvFeatureAgentProposals, err)
	}
	f.ReporterKeyFile, f.IngestURL = first(getenv(EnvReporterKeyFile)), first(getenv(EnvIndexerIngestURL))
	if first(getenv(EnvReporterAuthorizationFile)) != "" {
		return Fleet{}, fmt.Errorf("the fleet signs each grant's reporter authorization itself; unset %s", EnvReporterAuthorizationFile)
	}
	if (f.ReporterKeyFile == "") != (f.IngestURL == "") {
		return Fleet{}, fmt.Errorf("signed reporting needs both %s and %s, or neither", EnvReporterKeyFile, EnvIndexerIngestURL)
	}
	if f.IngestURL != "" {
		if err := CheckIngestURL(f.IngestURL); err != nil {
			return Fleet{}, err
		}
		if !f.OperatorKey.IsSet() {
			return Fleet{}, fmt.Errorf("signed reporting needs the operator key to sign the reporter's authorizations")
		}
	}
	return f, nil
}

// Secrets returns every credential value for the redactor, as Config.Secrets does.
func (f Fleet) Secrets() []string {
	out := []string{f.RPCURL.Value(), f.OpenRouterAPIKey.Value(), f.UniswapAPIKey.Value()}
	return append(out, urlSecretParts(f.RPCURL.Value())...)
}

// CheckIndexerURL accepts the indexer read API origin: https, or plain http only on a loopback host or a
// 100.64.0.0/10 tailnet address. It rejects credentials, paths, queries, and fragments. Errors never quote the URL.
func CheckIndexerURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Opaque != "" {
		return fmt.Errorf("%s is not a valid URL", EnvIndexerURL)
	}
	if u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return fmt.Errorf("%s must be an origin, without credentials, a path, a query, or a fragment", EnvIndexerURL)
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		host := u.Hostname()
		if host == "localhost" {
			return nil
		}
		if ip := net.ParseIP(host); ip != nil && (ip.IsLoopback() || tailnet.Contains(ip)) {
			return nil
		}
		return fmt.Errorf("%s must use https unless it is a loopback or 100.64.0.0/10 tailnet address", EnvIndexerURL)
	default:
		return fmt.Errorf("%s must use https", EnvIndexerURL)
	}
}
