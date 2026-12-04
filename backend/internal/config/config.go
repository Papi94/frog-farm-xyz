// Package config loads the orchestrator configuration: an explicit per-chain JSON file, the Farmhand parameter file,
// and environment variables. Credentials are read only from named environment variables or files and are wrapped in
// redact.Secret so they never print.
package config

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// Environment variable names.
const (
	EnvChainConfig           = "FARMHAND_CHAIN_CONFIG"
	EnvParams                = "FARMHAND_PARAMS"
	EnvAuditLog              = "FARMHAND_AUDIT_LOG"
	EnvLockDir               = "FARMHAND_LOCK_DIR"
	EnvRPCURL                = "RPC_URL"
	EnvOperatorKeyFile       = "OPERATOR_KEY_FILE"
	EnvTypesafeAPIKey        = "TYPESAFE_API_KEY"
	EnvTypesafeAPIKeyFile    = "TYPESAFE_API_KEY_FILE"
	EnvTypesafeAPIURL        = "TYPESAFE_API_URL"
	EnvOpenRouterAPIKey      = "OPENROUTER_API_KEY"
	EnvOpenRouterAPIKeyFile  = "OPENROUTER_API_KEY_FILE"
	EnvUniswapAPIKey         = "UNISWAP_API_KEY"
	EnvUniswapAPIKeyFile     = "UNISWAP_API_KEY_FILE"
	EnvMockAnswer            = "FARMHAND_MOCK_ANSWER"
	EnvFeatureAgentProposals = "FEATURE_AGENT_PROPOSALS"

	// Signed reporting. Reporting is on only when all three are set.
	EnvReporterKeyFile           = "REPORTER_KEY_FILE"
	EnvReporterAuthorizationFile = "REPORTER_AUTHORIZATION_FILE"
	EnvIndexerIngestURL          = "INDEXER_INGEST_URL"
)

const (
	maxChainConfigBytes = 64 << 10
	maxSecretFileBytes  = 4 << 10

	// DefaultTypesafeAPIURL is the JEV System One API base URL.
	DefaultTypesafeAPIURL = "https://api.typesafe.ai"
	// DefaultUniswapAPIURL is the Uniswap Trading API base URL.
	DefaultUniswapAPIURL = "https://trade-api.gateway.uniswap.org"
	// DefaultAuditLog is the audit log path when none is configured.
	DefaultAuditLog = "farmhand-audit.jsonl"
)

// Token is a chain-config token entry.
type Token struct {
	Symbol  string         `json:"symbol"`
	Address common.Address `json:"address"`
	// Feed is the Chainlink USD feed the owner is expected to configure in the vault. The orchestrator refuses to
	// trade when the vault's configured feed differs. It may be omitted for a token with no Chainlink feed, which a
	// vault can only trade with its price check off: Farmhands then skip their Chainlink cross-checks for it and bound
	// every swap by a venue quote.
	Feed common.Address `json:"feed"`
}

// StaticRoute is a fallback adapter route for one token pair.
type StaticRoute struct {
	TokenIn  common.Address `json:"from"`
	TokenOut common.Address `json:"to"`
	// Encoding names how the grant's adapter reads Path: "v3-path" (UniswapV3Adapter), "token-pair"
	// (OracleSwapAdapter), or "v4-poolkey" (UniswapV4Adapter). It is required, so a route is never guessed.
	Encoding string `json:"encoding"`
	// Path is the route as 0x hex, in the named encoding.
	Path string `json:"path"`
}

// Uniswap configures route discovery and the on-chain quoters that bound a swap's minimum output.
type Uniswap struct {
	TradingAPIURL string        `json:"tradingApiUrl"`
	StaticRoutes  []StaticRoute `json:"staticRoutes"`
	// QuoterV2 and V4Quoter are the chain's Uniswap quoters. The runner reads a fresh quote from them for every v3-path
	// or v4-poolkey swap: it bounds the minimum output, and it is the only bound for a token whose vault price check
	// is off. Omitted means none, and such a swap then holds with quote-unavailable.
	QuoterV2 common.Address `json:"quoterV2,omitempty"`
	V4Quoter common.Address `json:"v4Quoter,omitempty"`
	// GuardedAdapters are GuardedUniswapV3Adapter deployments. For a swap through one, the runner also reads the
	// adapter's per-vault maxSlippageBps and TWAP floor (twapMinOut), which the adapter enforces on-chain.
	GuardedAdapters []common.Address `json:"guardedAdapters,omitempty"`
}

// MarketHours is the stock's regular session. Holidays are not modelled; stale feeds still block trades on-chain.
// AlwaysOpen marks a 24/7 market, such as a crypto pair; it cannot be combined with a session.
type MarketHours struct {
	AlwaysOpen bool     `json:"alwaysOpen,omitempty"`
	Timezone   string   `json:"timezone,omitempty"`
	Open       string   `json:"open,omitempty"`
	Close      string   `json:"close,omitempty"`
	Weekdays   []string `json:"weekdays,omitempty"`
}

// Fee modes for execution.feeMode.
const (
	// FeeModeEIP1559 signs dynamic-fee transactions priced from the block base fee and the suggested tip.
	FeeModeEIP1559 = "eip1559"
	// FeeModeLegacyGasPrice signs EIP-155 legacy transactions at eth_gasPrice, for relays without a usable fee
	// market such as Hedera's hashio.
	FeeModeLegacyGasPrice = "legacy-gasprice"
)

// Execution bounds decision lifetimes and transaction costs.
type Execution struct {
	DecisionTTLSeconds    int64  `json:"decisionTtlSeconds"`
	DeadlineSeconds       int64  `json:"deadlineSeconds"`
	ReceiptTimeoutSeconds int64  `json:"receiptTimeoutSeconds"`
	ProviderTimeoutSecs   int64  `json:"providerTimeoutSeconds"`
	MaxGas                uint64 `json:"maxGas"`
	MaxFeePerGasWei       string `json:"maxFeePerGasWei"`
	// FeeMode is FeeModeEIP1559 (the default) or FeeModeLegacyGasPrice.
	FeeMode string `json:"feeMode,omitempty"`
	// FeedFutureSkewSeconds is how far ahead of the current time a Chainlink round or a market data timestamp may be
	// and still count as current, for clock skew between hosts. Omitted means DefaultFeedFutureSkewSeconds; 0 is
	// strict. Anything further ahead is rejected as from the future.
	FeedFutureSkewSeconds *int64 `json:"feedFutureSkewSeconds,omitempty"`
}

// DefaultFeedFutureSkewSeconds is the default tolerance for timestamps slightly ahead of the local clock.
const DefaultFeedFutureSkewSeconds = 30

// FeedFutureSkew returns the configured future skew, or the default.
func (e Execution) FeedFutureSkew() time.Duration {
	if e.FeedFutureSkewSeconds == nil {
		return DefaultFeedFutureSkewSeconds * time.Second
	}
	return time.Duration(*e.FeedFutureSkewSeconds) * time.Second
}

// DefaultOperatorGasTrades is how many trades' worth of gas the operator must hold by default.
const DefaultOperatorGasTrades = 5

// Preflight configures the operational checks run on a swap before it is simulated.
type Preflight struct {
	// OperatorGasTrades is how many trades the operator's native balance must cover, each priced at
	// execution.maxGas and the current gas price. Default 5, at most 100.
	OperatorGasTrades uint64 `json:"operatorGasTrades,omitempty"`
	// InventoryAdapters are adapters that pay out from their own balance, such as the demo OracleSwapAdapter. A swap
	// through one holds unless the adapter holds the expected output of tokenOut.
	InventoryAdapters []common.Address `json:"inventoryAdapters,omitempty"`
}

// Chain is the explicit per-chain deployment configuration.
type Chain struct {
	Name                string         `json:"name"`
	ChainID             uint64         `json:"chainId"`
	RPCURL              string         `json:"rpcUrl"`
	SequencerUptimeFeed common.Address `json:"sequencerUptimeFeed"`
	Tokens              []Token        `json:"tokens"`
	Uniswap             Uniswap        `json:"uniswap"`
	MarketHours         MarketHours    `json:"marketHours"`
	Execution           Execution      `json:"execution"`
	Preflight           Preflight      `json:"preflight"`
	// MirrorURL is the Hedera mirror node that resolves long-zero senders when verifying settings. Hedera chains
	// only; it defaults to settings.DefaultMirrorURL.
	MirrorURL string `json:"mirrorUrl,omitempty"`
}

// Config is everything the farmhand command needs.
type Config struct {
	Chain  Chain
	Params params.StockTrader

	RPCURL          redact.Secret
	OperatorKeyFile string
	// OperatorKey is where the operator key comes from: OperatorKeyFile, or an encrypted keystore and its password.
	OperatorKey    OperatorKey
	TypesafeAPIKey redact.Secret
	TypesafeAPIURL string
	// OpenRouterAPIKey is the dedicated, credit-capped key for the OpenRouter decision provider.
	OpenRouterAPIKey redact.Secret
	UniswapAPIKey    redact.Secret
	AuditLog         string
	// LockDir holds the per-operator lock file a signing farmhand takes. Default: the audit log's directory.
	LockDir    string
	MockAnswer string

	// Reporting holds the signed-report settings. Reporting is off unless all three are set.
	Reporting Reporting

	// FeatureAgentProposals is reserved for the agent-proposed transaction feature in design.md. It defaults to false
	// and has no implementation yet; the farmhand command refuses to start when it is enabled.
	FeatureAgentProposals bool
}

// Reporting configures signed Farmhand reports to the indexer (design.md, "Indexer and backend reporting").
type Reporting struct {
	// KeyFile is a 0600 file holding the reporter's hex private key. It must not be the operator key.
	KeyFile string
	// AuthorizationFile holds the operator-signed reporter authorizations written by `farmhand authorize-reporter`.
	AuthorizationFile string
	// IngestURL is the base URL of the indexer's ingest listener. It is private: it never appears in reports, and it
	// is redacted from logs and audit records.
	IngestURL string
}

// Enabled reports whether reporting is configured.
func (r Reporting) Enabled() bool {
	return r.KeyFile != "" && r.AuthorizationFile != "" && r.IngestURL != ""
}

// loadReporting reads the reporting variables. Setting only some of them is an error, so a typo never silently turns
// reporting off.
func loadReporting(getenv Getenv) (Reporting, error) {
	r := Reporting{
		KeyFile:           strings.TrimSpace(getenv(EnvReporterKeyFile)),
		AuthorizationFile: strings.TrimSpace(getenv(EnvReporterAuthorizationFile)),
		IngestURL:         strings.TrimSpace(getenv(EnvIndexerIngestURL)),
	}
	if r == (Reporting{}) {
		return r, nil
	}
	var missing []string
	for _, v := range []struct{ name, val string }{
		{EnvReporterKeyFile, r.KeyFile}, {EnvReporterAuthorizationFile, r.AuthorizationFile}, {EnvIndexerIngestURL, r.IngestURL},
	} {
		if v.val == "" {
			missing = append(missing, v.name)
		}
	}
	if len(missing) > 0 {
		return Reporting{}, fmt.Errorf("signed reporting needs %s, %s, and %s: set %s, or unset the others",
			EnvReporterKeyFile, EnvReporterAuthorizationFile, EnvIndexerIngestURL, strings.Join(missing, " and "))
	}
	if err := CheckIngestURL(r.IngestURL); err != nil {
		return Reporting{}, err
	}
	return r, nil
}

// tailnet is the CGNAT range Tailscale assigns node addresses from.
var tailnet = &net.IPNet{IP: net.IPv4(100, 64, 0, 0).To4(), Mask: net.CIDRMask(10, 32)}

// CheckIngestURL accepts an https indexer ingest base URL, or plain http only on a loopback host or a 100.64.0.0/10
// tailnet address, where the tailnet already encrypts the link. It rejects credentials, queries, and fragments, so
// the URL carries nothing that could leak through logs. Errors never quote the URL.
func CheckIngestURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Opaque != "" {
		return fmt.Errorf("%s is not a valid URL", EnvIndexerIngestURL)
	}
	if u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return fmt.Errorf("%s must not contain credentials, a query, or a fragment", EnvIndexerIngestURL)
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
		return fmt.Errorf("%s must use https unless it is a loopback or 100.64.0.0/10 tailnet address", EnvIndexerIngestURL)
	default:
		return fmt.Errorf("%s must use https", EnvIndexerIngestURL)
	}
}

// Paths overrides file locations from flags. Empty fields fall back to the environment.
type Paths struct {
	ChainConfig string
	Params      string
	AuditLog    string
	LockDir     string
}

// Getenv abstracts os.Getenv for tests.
type Getenv func(string) string

// Load builds the configuration from flags, environment, and files.
func Load(p Paths, getenv Getenv) (Config, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	chainPath := first(p.ChainConfig, getenv(EnvChainConfig))
	paramsPath := first(p.Params, getenv(EnvParams))
	if chainPath == "" || paramsPath == "" {
		return Config{}, fmt.Errorf("set --chain-config/%s and --params/%s", EnvChainConfig, EnvParams)
	}
	chain, err := LoadChain(chainPath)
	if err != nil {
		return Config{}, fmt.Errorf("chain config: %w", err)
	}
	prm, err := params.Load(paramsPath)
	if err != nil {
		return Config{}, fmt.Errorf("farmhand params: %w", err)
	}
	if err := CrossCheck(chain, prm); err != nil {
		return Config{}, err
	}

	cfg := Config{
		Chain:           chain,
		Params:          prm,
		OperatorKeyFile: getenv(EnvOperatorKeyFile),
		TypesafeAPIURL:  first(getenv(EnvTypesafeAPIURL), DefaultTypesafeAPIURL),
		AuditLog:        first(p.AuditLog, getenv(EnvAuditLog), DefaultAuditLog),
		MockAnswer:      getenv(EnvMockAnswer),
	}
	cfg.LockDir = first(p.LockDir, getenv(EnvLockDir), filepath.Dir(cfg.AuditLog))
	if cfg.OperatorKey, err = OperatorKeyFromEnv(getenv); err != nil {
		return Config{}, err
	}
	rpc := first(getenv(EnvRPCURL), chain.RPCURL)
	if rpc == "" {
		return Config{}, fmt.Errorf("set rpcUrl in the chain config or %s", EnvRPCURL)
	}
	if err := checkRPCURL(rpc); err != nil {
		return Config{}, err
	}
	cfg.RPCURL = redact.NewSecret(rpc)

	if cfg.TypesafeAPIKey, err = secretFromEnv(getenv, EnvTypesafeAPIKey, EnvTypesafeAPIKeyFile); err != nil {
		return Config{}, err
	}
	if cfg.OpenRouterAPIKey, err = secretFromEnv(getenv, EnvOpenRouterAPIKey, EnvOpenRouterAPIKeyFile); err != nil {
		return Config{}, err
	}
	if cfg.UniswapAPIKey, err = secretFromEnv(getenv, EnvUniswapAPIKey, EnvUniswapAPIKeyFile); err != nil {
		return Config{}, err
	}
	if cfg.Reporting, err = loadReporting(getenv); err != nil {
		return Config{}, err
	}
	if cfg.FeatureAgentProposals, err = parseBool(getenv(EnvFeatureAgentProposals)); err != nil {
		return Config{}, fmt.Errorf("%s: %w", EnvFeatureAgentProposals, err)
	}
	if prm.Provider.Name == "jev" && !cfg.TypesafeAPIKey.IsSet() {
		return Config{}, fmt.Errorf("provider jev needs %s or %s", EnvTypesafeAPIKey, EnvTypesafeAPIKeyFile)
	}
	if prm.Provider.Name == "openrouter" && !cfg.OpenRouterAPIKey.IsSet() {
		return Config{}, fmt.Errorf("provider openrouter needs %s or %s", EnvOpenRouterAPIKey, EnvOpenRouterAPIKeyFile)
	}
	return cfg, nil
}

// Secrets returns every credential value so callers can register them with a redactor. Besides the full RPC URL it
// returns the URL as net/http prints it and the parts that usually carry a key (password, query values, long path
// segments), so the key is removed even from errors that reformat the URL.
func (c Config) Secrets() []string {
	out := []string{c.RPCURL.Value(), c.TypesafeAPIKey.Value(), c.OpenRouterAPIKey.Value(), c.UniswapAPIKey.Value()}
	return append(out, urlSecretParts(c.RPCURL.Value())...)
}

// minPathSecretLen is the shortest RPC URL path segment treated as a credential.
const minPathSecretLen = 16

func urlSecretParts(raw string) []string {
	u, err := url.Parse(raw)
	if err != nil {
		return nil
	}
	out := []string{u.String(), u.Redacted()}
	if p, ok := u.User.Password(); ok {
		out = append(out, p)
	}
	if u.User != nil {
		out = append(out, u.User.Username())
	}
	for _, vals := range u.Query() {
		out = append(out, vals...)
	}
	for _, seg := range strings.Split(u.Path, "/") {
		if len(seg) >= minPathSecretLen {
			out = append(out, seg)
		}
	}
	return out
}

func first(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func parseBool(s string) (bool, error) {
	if strings.TrimSpace(s) == "" {
		return false, nil
	}
	return strconv.ParseBool(strings.TrimSpace(s))
}

func secretFromEnv(getenv Getenv, valueVar, fileVar string) (redact.Secret, error) {
	v, path := getenv(valueVar), getenv(fileVar)
	if v != "" && path != "" {
		return redact.Secret{}, fmt.Errorf("set only one of %s and %s", valueVar, fileVar)
	}
	if path != "" {
		b, err := ReadSecretFile(path)
		if err != nil {
			return redact.Secret{}, fmt.Errorf("%s: %w", fileVar, err)
		}
		return redact.NewSecret(string(b)), nil
	}
	return redact.NewSecret(strings.TrimSpace(v)), nil
}

// ReadSecretFile reads a small credential file and trims whitespace. It refuses files that other users can read.
func ReadSecretFile(path string) ([]byte, error) {
	b, err := readSecret(path, maxSecretFileBytes)
	if err != nil {
		return nil, err
	}
	return bytes.TrimSpace(b), nil
}

// ReadKeyFile reads a hex secp256k1 private key from a file with ReadSecretFile's permission rules. The key is never
// logged or included in errors.
func ReadKeyFile(path string) (*ecdsa.PrivateKey, error) {
	raw, err := ReadSecretFile(path)
	if err != nil {
		return nil, err
	}
	defer clear(raw)
	hexKey := bytes.TrimPrefix(raw, []byte("0x"))
	b := make([]byte, hex.DecodedLen(len(hexKey)))
	defer clear(b)
	if n, err := hex.Decode(b, hexKey); err != nil || n != 32 {
		return nil, errors.New("key file must contain a 32-byte hex private key")
	}
	key, err := crypto.ToECDSA(b)
	if err != nil {
		return nil, errors.New("key file does not contain a valid secp256k1 key")
	}
	return key, nil
}

var (
	symbolPattern = regexp.MustCompile(`^[A-Za-z0-9.]{1,16}$`)
	hhmmPattern   = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)
	weekdays      = map[string]time.Weekday{
		"Sun": time.Sunday, "Mon": time.Monday, "Tue": time.Tuesday, "Wed": time.Wednesday,
		"Thu": time.Thursday, "Fri": time.Friday, "Sat": time.Saturday,
	}
)

// LoadChain reads and validates a chain configuration file.
func LoadChain(path string) (Chain, error) {
	f, err := os.Open(path)
	if err != nil {
		return Chain{}, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxChainConfigBytes+1))
	if err != nil {
		return Chain{}, err
	}
	return ParseChain(data)
}

// ParseChain strictly decodes a chain configuration and applies defaults.
func ParseChain(data []byte) (Chain, error) {
	if len(data) > maxChainConfigBytes {
		return Chain{}, errors.New("chain config too large")
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var c Chain
	if err := dec.Decode(&c); err != nil {
		return Chain{}, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return Chain{}, errors.New("trailing data")
	}
	c.applyDefaults()
	return c, c.Validate()
}

func (c *Chain) applyDefaults() {
	if c.Uniswap.TradingAPIURL == "" {
		c.Uniswap.TradingAPIURL = DefaultUniswapAPIURL
	}
	if c.MarketHours.Timezone == "" && !c.MarketHours.AlwaysOpen {
		c.MarketHours = MarketHours{
			Timezone: "America/New_York", Open: "09:30", Close: "16:00",
			Weekdays: []string{"Mon", "Tue", "Wed", "Thu", "Fri"},
		}
	}
	e := &c.Execution
	if e.DecisionTTLSeconds == 0 {
		e.DecisionTTLSeconds = 60
	}
	if e.DeadlineSeconds == 0 {
		e.DeadlineSeconds = 180
	}
	if e.ReceiptTimeoutSeconds == 0 {
		e.ReceiptTimeoutSeconds = 120
	}
	if e.ProviderTimeoutSecs == 0 {
		e.ProviderTimeoutSecs = 20
	}
	if e.MaxGas == 0 {
		e.MaxGas = 1_000_000
	}
	if e.FeeMode == "" {
		e.FeeMode = FeeModeEIP1559
	}
	if c.Preflight.OperatorGasTrades == 0 {
		c.Preflight.OperatorGasTrades = DefaultOperatorGasTrades
	}
}

// Validate checks the chain configuration.
func (c Chain) Validate() error {
	if c.ChainID == 0 {
		return errors.New("chainId is required")
	}
	if c.MirrorURL != "" {
		if err := settings.CheckMirrorURL(c.ChainID, c.MirrorURL); err != nil {
			return err
		}
	}
	if len(c.Tokens) == 0 || len(c.Tokens) > 32 {
		return errors.New("tokens must list 1 to 32 entries")
	}
	seen := map[common.Address]bool{}
	for _, t := range c.Tokens {
		if !symbolPattern.MatchString(t.Symbol) {
			return fmt.Errorf("invalid token symbol %q", t.Symbol)
		}
		if t.Address == (common.Address{}) {
			return fmt.Errorf("token %s needs an address", t.Symbol)
		}
		if seen[t.Address] {
			return fmt.Errorf("duplicate token %s", t.Address.Hex())
		}
		seen[t.Address] = true
	}
	if len(c.Uniswap.StaticRoutes) > 32 {
		return errors.New("too many static routes")
	}
	for i, r := range c.Uniswap.StaticRoutes {
		if _, err := r.Route(); err != nil {
			return fmt.Errorf("uniswap.staticRoutes[%d]: %w", i, err)
		}
		_, okIn := c.Token(r.TokenIn)
		_, okOut := c.Token(r.TokenOut)
		if !okIn || !okOut {
			return fmt.Errorf("uniswap.staticRoutes[%d]: from and to must be configured tokens", i)
		}
	}
	if len(c.Uniswap.GuardedAdapters) > 8 {
		return errors.New("uniswap.guardedAdapters lists more than 8 adapters")
	}
	seenGuard := map[common.Address]bool{}
	for _, a := range c.Uniswap.GuardedAdapters {
		if a == (common.Address{}) || seenGuard[a] {
			return errors.New("uniswap.guardedAdapters has a zero or duplicate address")
		}
		seenGuard[a] = true
	}
	if u, err := url.Parse(c.Uniswap.TradingAPIURL); err != nil || u.Scheme != "https" {
		return errors.New("uniswap.tradingApiUrl must be an https URL")
	}
	if err := c.MarketHours.validate(); err != nil {
		return err
	}
	e := c.Execution
	if e.DecisionTTLSeconds < 10 || e.DecisionTTLSeconds > 900 {
		return errors.New("execution.decisionTtlSeconds must be within [10, 900]")
	}
	if e.DeadlineSeconds < e.DecisionTTLSeconds || e.DeadlineSeconds > 3600 {
		return errors.New("execution.deadlineSeconds must be within [decisionTtlSeconds, 3600]")
	}
	if e.ReceiptTimeoutSeconds < 5 || e.ReceiptTimeoutSeconds > 900 {
		return errors.New("execution.receiptTimeoutSeconds must be within [5, 900]")
	}
	if e.ProviderTimeoutSecs < 1 || e.ProviderTimeoutSecs > 120 {
		return errors.New("execution.providerTimeoutSeconds must be within [1, 120]")
	}
	if v := e.FeedFutureSkewSeconds; v != nil && (*v < 0 || *v > 120) {
		return errors.New("execution.feedFutureSkewSeconds must be within [0, 120]")
	}
	if e.MaxGas < 100_000 || e.MaxGas > 10_000_000 {
		return errors.New("execution.maxGas must be within [100000, 10000000]")
	}
	if e.FeeMode != FeeModeEIP1559 && e.FeeMode != FeeModeLegacyGasPrice {
		return fmt.Errorf("execution.feeMode %q must be %q or %q", e.FeeMode, FeeModeEIP1559, FeeModeLegacyGasPrice)
	}
	// A fee cap is required: without it the signer would accept whatever fee a faulty or hostile RPC suggests.
	if _, ok := parseWei(e.MaxFeePerGasWei); !ok {
		return errors.New("execution.maxFeePerGasWei is required and must be a positive decimal integer string")
	}
	pf := c.Preflight
	if pf.OperatorGasTrades < 1 || pf.OperatorGasTrades > 100 {
		return errors.New("preflight.operatorGasTrades must be within [1, 100]")
	}
	if len(pf.InventoryAdapters) > 8 {
		return errors.New("preflight.inventoryAdapters lists more than 8 adapters")
	}
	seenAdapter := map[common.Address]bool{}
	for _, a := range pf.InventoryAdapters {
		if a == (common.Address{}) || seenAdapter[a] {
			return errors.New("preflight.inventoryAdapters has a zero or duplicate address")
		}
		seenAdapter[a] = true
	}
	return nil
}

func parseWei(s string) (uint64, bool) {
	v, err := strconv.ParseUint(s, 10, 64)
	return v, err == nil && v > 0
}

// MaxFeePerGas returns the configured fee cap in wei. Validate requires it.
func (e Execution) MaxFeePerGas() uint64 {
	v, _ := parseWei(e.MaxFeePerGasWei)
	return v
}

// Route decodes the static route and validates it strictly in its encoding for the from and to tokens.
func (r StaticRoute) Route() (route.Static, error) {
	enc, err := route.ParseEncoding(r.Encoding)
	if err != nil {
		return route.Static{}, err
	}
	p, err := r.Bytes()
	if err != nil {
		return route.Static{}, err
	}
	if err := enc.Validate(p, r.TokenIn, r.TokenOut); err != nil {
		return route.Static{}, err
	}
	return route.Static{TokenIn: r.TokenIn, TokenOut: r.TokenOut, Encoding: enc, Path: p}, nil
}

// Bytes decodes the static route path.
func (r StaticRoute) Bytes() ([]byte, error) {
	s := strings.TrimPrefix(r.Path, "0x")
	if len(r.Path) < 2 || r.Path[:2] != "0x" || len(s) == 0 || len(s)%2 != 0 {
		return nil, fmt.Errorf("static route path %q must be 0x hex", r.Path)
	}
	b, err := hex.DecodeString(s)
	if err != nil {
		return nil, fmt.Errorf("static route path: %w", err)
	}
	return b, nil
}

// Token returns the configured token for an address.
func (c Chain) Token(addr common.Address) (Token, bool) {
	for _, t := range c.Tokens {
		if t.Address == addr {
			return t, true
		}
	}
	return Token{}, false
}

func (m MarketHours) validate() error {
	if m.AlwaysOpen {
		if m.Timezone != "" || m.Open != "" || m.Close != "" || len(m.Weekdays) > 0 {
			return errors.New("marketHours.alwaysOpen cannot be combined with timezone, open, close, or weekdays")
		}
		return nil
	}
	if _, err := m.Location(); err != nil {
		return err
	}
	if !hhmmPattern.MatchString(m.Open) || !hhmmPattern.MatchString(m.Close) || m.Open >= m.Close {
		return errors.New("marketHours open/close must be HH:MM with open before close")
	}
	if len(m.Weekdays) == 0 {
		return errors.New("marketHours.weekdays is empty")
	}
	for _, d := range m.Weekdays {
		if _, ok := weekdays[d]; !ok {
			return fmt.Errorf("unknown weekday %q", d)
		}
	}
	return nil
}

// Location returns the market's time zone.
func (m MarketHours) Location() (*time.Location, error) {
	loc, err := time.LoadLocation(m.Timezone)
	if err != nil {
		return nil, fmt.Errorf("marketHours.timezone: %w", err)
	}
	return loc, nil
}

// IsOpen reports whether t falls inside the configured regular session. An always-open market is always open.
func (m MarketHours) IsOpen(t time.Time) bool {
	if m.AlwaysOpen {
		return true
	}
	loc, err := m.Location()
	if err != nil {
		return false
	}
	lt := t.In(loc)
	open := false
	for _, d := range m.Weekdays {
		if weekdays[d] == lt.Weekday() {
			open = true
		}
	}
	if !open {
		return false
	}
	hm := lt.Format("15:04")
	return hm >= m.Open && hm < m.Close
}

// CrossCheck verifies that the parameters refer to the configured chain and tokens.
func CrossCheck(c Chain, p params.StockTrader) error {
	if p.ChainID != c.ChainID {
		return fmt.Errorf("params chainId %d does not match chain config %d", p.ChainID, c.ChainID)
	}
	if _, ok := c.Token(p.StockToken); !ok {
		return errors.New("params assets.stock is not in the chain config")
	}
	if _, ok := c.Token(p.QuoteToken); !ok {
		return errors.New("params assets.quote is not in the chain config")
	}
	return nil
}

// CheckRPCURL applies the RPC URL scheme rules: https or wss, or plain http or ws only on loopback hosts. The indexer
// uses the same rules as the orchestrator.
func CheckRPCURL(raw string) error { return checkRPCURL(raw) }

// URLSecretParts returns the forms of an RPC URL that a redactor must remove: the URL as parsed and as net/http prints
// it, and the parts that usually carry a key (password, user name, query values, long path segments).
func URLSecretParts(raw string) []string { return append([]string{raw}, urlSecretParts(raw)...) }

// checkRPCURL accepts https and wss RPC endpoints, and plain http or ws only on loopback hosts for local nodes. The
// orchestrator signs with the operator key, so a plaintext remote RPC could be read or tampered with in transit.
func checkRPCURL(raw string) error {
	u, err := url.ParseRequestURI(raw)
	if err != nil || u.Host == "" {
		return errors.New("RPC URL is not a valid URL")
	}
	switch u.Scheme {
	case "https", "wss":
		return nil
	case "http", "ws":
		host := u.Hostname()
		if host == "localhost" {
			return nil
		}
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			return nil
		}
		return errors.New("RPC URL must use https or wss unless it points at localhost")
	default:
		return errors.New("RPC URL must use https or wss")
	}
}
