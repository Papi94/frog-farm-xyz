// Package config loads the indexer configuration: a strict JSON file plus the RPC URL override from the environment.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	backendconfig "github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
	"github.com/Papi94/frog-farm-xyz/backend/internal/settings"
)

// Environment variables.
const (
	EnvConfig = "INDEXER_CONFIG"
	// EnvRPCURL overrides rpcUrl. Treated as a secret because provider URLs often embed keys.
	EnvRPCURL = "INDEXER_RPC_URL"
)

const maxConfigBytes = 64 << 10

// Ingest configures the private ingest listener.
type Ingest struct {
	// Listen is the tailnet address, such as 100.101.102.103:8081.
	Listen            string `json:"listen"`
	ReporterPerMinute int    `json:"reporterPerMinute"`
	ReporterBurst     int    `json:"reporterBurst"`
	GlobalPerMinute   int    `json:"globalPerMinute"`
	GlobalBurst       int    `json:"globalBurst"`
}

// ReadAPI configures the public read listener.
type ReadAPI struct {
	Listen      string   `json:"listen"`
	CORSOrigins []string `json:"corsOrigins"`
}

// File is the JSON configuration file.
type File struct {
	ChainID             uint64         `json:"chainId"`
	RPCURL              string         `json:"rpcUrl"`
	Factory             common.Address `json:"factory"`
	StartBlock          uint64         `json:"startBlock"`
	Confirmations       uint64         `json:"confirmations"`
	MaxBlockRange       uint64         `json:"maxBlockRange"`
	AddressesPerQuery   int            `json:"addressesPerQuery"`
	PollIntervalSeconds int            `json:"pollIntervalSeconds"`
	DataDir             string         `json:"dataDir"`
	// BYOIngest is the optional public bring-your-own-agent ingest listener (byo.go).
	BYOIngest *BYOIngest `json:"byoIngest,omitempty"`
	// MirrorURL is the Hedera mirror node that resolves long-zero senders of settings transactions. Hedera chains
	// only; it defaults to settings.DefaultMirrorURL.
	MirrorURL string  `json:"mirrorUrl,omitempty"`
	Ingest    Ingest  `json:"ingest"`
	ReadAPI   ReadAPI `json:"readApi"`
	// HouseOperators are the hosted Farmhand operators, the list the agent manifest publishes. A plan whose grants
	// name one is hosted; any other plan is bring-your-own (PLAN 2.2).
	HouseOperators []common.Address `json:"houseOperators,omitempty"`
	// Stables are the cash tokens with their decimals. A BYO plan's stable is the first one its grants trade; the
	// decimals turn minTradeUsdE6 into raw units for budget-used and no-cash.
	Stables []Stable `json:"stables,omitempty"`
	// MinTradeUsdE6 is the Farmhand engine's smallest trade (the SDK CodeTooSmall floor) in USD E6, a decimal
	// string. It defaults to "5000000" ($5).
	MinTradeUsdE6 string `json:"minTradeUsdE6,omitempty"`
	// Money enables the vault money facts (transfers, Withdrawn, token metadata, Chainlink rounds). Optional.
	Money *Money `json:"money,omitempty"`
	// Testnet is served as summary.testnet.
	Testnet bool `json:"testnet,omitempty"`
	// Auth is the optional "Sign in with your wallet" section (auth.go). Absent means no sign-in routes and every
	// read public, exactly as before.
	Auth *Auth `json:"auth,omitempty"`
	// ChainNote is a chain-level catalog code served as summary.chainNote, such as chain-no-trading, or empty for
	// none. It must be one of ChainNotes: the UI renders it from catalog.json, never as prose.
	ChainNote string `json:"chainNote,omitempty"`
	// Storage is the high-water mark for agent records (reports, authorizations, proposals). Optional; the defaults
	// always apply.
	Storage Storage `json:"storage"`
	// GuardedAdapters are the chain's GuardedUniswapV3Adapter deployments with their immutable oracleRequired()
	// profile. Only the oracle-optional ones (oracleRequired false) bound the price of a grant whose token has the
	// price check off, so only those reach the settings assessment (unbounded-price).
	GuardedAdapters []GuardedAdapter `json:"guardedAdapters,omitempty"`
}

// Storage is the store's high-water mark (store.StorageLimits). Above MaxLogBytes, or with less than MinFreeBytes
// free on the data directory's file system, every ingest answers retry unavailable and writes nothing; chain batches
// still commit. Defaults 32 GiB and 1 GiB.
type Storage struct {
	MaxLogBytes  int64 `json:"maxLogBytes"`
	MinFreeBytes int64 `json:"minFreeBytes"`
}

// Storage defaults and bounds.
const (
	defaultMaxLogBytes  = 32 << 30
	defaultMinFreeBytes = 1 << 30
)

// StorageLimits returns the store's high-water mark.
func (f File) StorageLimits() store.StorageLimits {
	return store.StorageLimits{MaxLogBytes: f.Storage.MaxLogBytes, MinFreeBytes: f.Storage.MinFreeBytes}
}

// GuardedAdapter is one guarded adapter and its profile.
type GuardedAdapter struct {
	Address        common.Address `json:"address"`
	OracleRequired bool           `json:"oracleRequired"`
}

// OracleOptionalGuards lists the guarded adapters whose profile allows a token's price check off.
func (f File) OracleOptionalGuards() []common.Address {
	var out []common.Address
	for _, g := range f.GuardedAdapters {
		if !g.OracleRequired && g.Address != (common.Address{}) {
			out = append(out, g.Address)
		}
	}
	return out
}

// ChainNotes are the chain-level codes of schemas/reports/catalog.json (plan entries in group chain).
var ChainNotes = []string{"chain-no-trading"}

// SummaryConfig returns the summary and history configuration. The head reads are wired by the caller.
func (f File) SummaryConfig() store.SummaryConfig {
	c := store.SummaryConfig{Testnet: f.Testnet, ChainNote: f.ChainNote}
	if f.Money != nil {
		c.NativeSymbol = f.Money.NativeSymbol
	}
	return c
}

// Stable is one configured cash token. Decimals is required: a missing value would otherwise read as 0 and shrink
// the minimum trade to a few raw units.
type Stable struct {
	Address  common.Address `json:"address"`
	Decimals *uint8         `json:"decimals"`
}

// PlanConfig returns the plan index configuration. Balances are wired by the caller.
func (f File) PlanConfig() store.PlanConfig {
	c := store.PlanConfig{HouseOperators: append([]common.Address(nil), f.HouseOperators...)}
	for _, s := range f.Stables {
		if s.Decimals != nil {
			c.Stables = append(c.Stables, store.Stable{Address: s.Address, Decimals: *s.Decimals})
		}
	}
	if v, ok := new(big.Int).SetString(f.MinTradeUsdE6, 10); ok {
		c.MinTradeUsdE6 = v
	}
	return c
}

// MoneyToken is a configured chain token and its Chainlink USD feed (deploy/chains.json).
type MoneyToken struct {
	Address             common.Address `json:"address"`
	Feed                common.Address `json:"feed"`
	MaxStalenessSeconds uint64         `json:"maxStalenessSeconds"`
}

// RoundWalk bounds the Chainlink round walker.
type RoundWalk struct {
	// MaxCalls is the history budget of getRoundData calls per process; 0 means 5000.
	MaxCalls int `json:"maxCalls,omitempty"`
	// PollSeconds is the time between syncs; 0 means 300.
	PollSeconds int `json:"pollSeconds,omitempty"`
}

// Money configures the money facts. Only these tokens are priced; every token a vault names is still followed.
type Money struct {
	Tokens []MoneyToken `json:"tokens"`
	// NativeSymbol names the native coin reported beside the totals, such as HBAR.
	NativeSymbol     string    `json:"nativeSymbol"`
	MaxTrackedTokens int       `json:"maxTrackedTokens,omitempty"`
	RoundWalk        RoundWalk `json:"roundWalk"`
}

// Config is the loaded configuration.
type Config struct {
	File
	RPCURL redact.Secret
}

// PollInterval returns the follower poll interval.
func (c Config) PollInterval() time.Duration {
	return time.Duration(c.PollIntervalSeconds) * time.Second
}

// Secrets returns the RPC URL forms a redactor must remove.
func (c Config) Secrets() []string { return backendconfig.URLSecretParts(c.RPCURL.Value()) }

// Load reads the file at path and applies the environment override and defaults.
func Load(path string, getenv func(string) string) (Config, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	if path == "" {
		path = getenv(EnvConfig)
	}
	if path == "" {
		return Config{}, fmt.Errorf("set --config or %s", EnvConfig)
	}
	f, err := os.Open(path)
	if err != nil {
		return Config{}, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxConfigBytes+1))
	if err != nil {
		return Config{}, err
	}
	file, err := Parse(b)
	if err != nil {
		return Config{}, err
	}
	rpc := strings.TrimSpace(getenv(EnvRPCURL))
	if rpc == "" {
		rpc = strings.TrimSpace(file.RPCURL)
	}
	if rpc == "" {
		return Config{}, fmt.Errorf("set rpcUrl or %s", EnvRPCURL)
	}
	if err := backendconfig.CheckRPCURL(rpc); err != nil {
		return Config{}, err
	}
	file.RPCURL = ""
	return Config{File: file, RPCURL: redact.NewSecret(rpc)}, nil
}

// Parse strictly decodes and validates a configuration file.
func Parse(b []byte) (File, error) {
	if len(b) > maxConfigBytes {
		return File{}, errors.New("config too large")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var f File
	if err := dec.Decode(&f); err != nil {
		return File{}, fmt.Errorf("config: %w", err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return File{}, errors.New("config: trailing data")
	}
	f.applyDefaults()
	f.BYOIngest.applyDefaults()
	f.Auth.applyDefaults()
	if err := f.Validate(); err != nil {
		return f, err
	}
	if err := f.validateAuth(); err != nil {
		return f, err
	}
	return f, f.validateBYO()
}

func (f *File) applyDefaults() {
	if f.MaxBlockRange == 0 {
		f.MaxBlockRange = 2000
	}
	if f.AddressesPerQuery == 0 {
		f.AddressesPerQuery = 200
	}
	if f.PollIntervalSeconds == 0 {
		f.PollIntervalSeconds = 5
	}
	if f.MinTradeUsdE6 == "" {
		f.MinTradeUsdE6 = "5000000"
	}
	if f.Storage.MaxLogBytes == 0 {
		f.Storage.MaxLogBytes = defaultMaxLogBytes
	}
	if f.Storage.MinFreeBytes == 0 {
		f.Storage.MinFreeBytes = defaultMinFreeBytes
	}
	in := &f.Ingest
	if in.ReporterPerMinute == 0 {
		in.ReporterPerMinute = 60
	}
	if in.ReporterBurst == 0 {
		in.ReporterBurst = 20
	}
	if in.GlobalPerMinute == 0 {
		in.GlobalPerMinute = 600
	}
	if in.GlobalBurst == 0 {
		in.GlobalBurst = 100
	}
}

// Validate checks ranges. It does not check the ingest address; CheckIngestAddress does, with the operator's flag.
func (f File) Validate() error {
	if f.ChainID == 0 || f.ChainID > 4294967295 {
		return errors.New("chainId must be between 1 and 4294967295")
	}
	if f.Factory == (common.Address{}) {
		return errors.New("factory is required")
	}
	if f.MaxBlockRange > 100_000 {
		return errors.New("maxBlockRange must be at most 100000")
	}
	if f.Confirmations > 10_000 {
		return errors.New("confirmations must be at most 10000")
	}
	if f.AddressesPerQuery < 1 || f.AddressesPerQuery > 1000 {
		return errors.New("addressesPerQuery must be within [1, 1000]")
	}
	if f.PollIntervalSeconds < 1 || f.PollIntervalSeconds > 300 {
		return errors.New("pollIntervalSeconds must be within [1, 300]")
	}
	if strings.TrimSpace(f.DataDir) == "" {
		return errors.New("dataDir is required")
	}
	if f.Storage.MaxLogBytes < 64<<20 || f.Storage.MaxLogBytes > 1<<40 || f.Storage.MinFreeBytes < 1 ||
		f.Storage.MinFreeBytes > 1<<40 {
		return errors.New("storage.maxLogBytes must be within [64 MiB, 1 TiB] and storage.minFreeBytes within [1, 1 TiB]")
	}
	if f.MirrorURL != "" {
		if err := settings.CheckMirrorURL(f.ChainID, f.MirrorURL); err != nil {
			return err
		}
	}
	if f.Money != nil {
		if err := f.Money.validate(); err != nil {
			return err
		}
	}
	in := f.Ingest
	if in.ReporterPerMinute < 1 || in.ReporterPerMinute > 6000 || in.ReporterBurst < 1 || in.ReporterBurst > 1000 ||
		in.GlobalPerMinute < 1 || in.GlobalPerMinute > 60000 || in.GlobalBurst < 1 || in.GlobalBurst > 10000 {
		return errors.New("ingest rate limits are out of range")
	}
	if _, _, err := net.SplitHostPort(in.Listen); err != nil {
		return errors.New("ingest.listen must be host:port")
	}
	if _, _, err := net.SplitHostPort(f.ReadAPI.Listen); err != nil {
		return errors.New("readApi.listen must be host:port")
	}
	if in.Listen == f.ReadAPI.Listen {
		return errors.New("ingest.listen and readApi.listen must differ")
	}
	if len(f.ReadAPI.CORSOrigins) > 32 {
		return errors.New("readApi.corsOrigins lists more than 32 origins")
	}
	for _, o := range f.ReadAPI.CORSOrigins {
		if err := api.ValidateOrigin(o); err != nil {
			return fmt.Errorf("readApi.corsOrigins: %w", err)
		}
	}
	return f.validatePlan()
}

var minTradePattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,17})$`)

func (f File) validatePlan() error {
	if len(f.HouseOperators) > 32 {
		return errors.New("houseOperators lists more than 32 operators")
	}
	seen := map[common.Address]bool{}
	for _, a := range f.HouseOperators {
		if a == (common.Address{}) || seen[a] {
			return errors.New("houseOperators has a zero or repeated address")
		}
		seen[a] = true
	}
	if len(f.GuardedAdapters) > 8 {
		return errors.New("guardedAdapters lists more than 8 adapters")
	}
	seen = map[common.Address]bool{}
	for _, g := range f.GuardedAdapters {
		if g.Address == (common.Address{}) || seen[g.Address] {
			return errors.New("guardedAdapters has a zero or repeated address")
		}
		seen[g.Address] = true
	}
	if len(f.Stables) > 16 {
		return errors.New("stables lists more than 16 tokens")
	}
	seen = map[common.Address]bool{}
	for _, s := range f.Stables {
		if s.Decimals == nil {
			return errors.New("stables: every entry needs decimals")
		}
		if s.Address == (common.Address{}) || seen[s.Address] || *s.Decimals > 36 {
			return errors.New("stables has a zero or repeated address, or decimals above 36")
		}
		seen[s.Address] = true
	}
	if !minTradePattern.MatchString(f.MinTradeUsdE6) {
		return errors.New("minTradeUsdE6 must be a decimal string")
	}
	if f.ChainNote != "" && !slices.Contains(ChainNotes, f.ChainNote) {
		return fmt.Errorf("chainNote must be empty or one of %v", ChainNotes)
	}
	return nil
}

// tailnetV4 is Tailscale's IPv4 range (the RFC 6598 shared address space). Its IPv6 range fd7a:115c:a1e0::/48 is a
// unique local address and counts as private.
var tailnetV4 = netip.MustParsePrefix("100.64.0.0/10")

// CheckIngestAddress refuses an ingest listen address that is a wildcard, a hostname, or a public IP unless
// allowPublic is set. Loopback, private, and tailnet addresses are accepted.
func CheckIngestAddress(listen string, allowPublic bool) error {
	host, _, err := net.SplitHostPort(listen)
	if err != nil {
		return errors.New("ingest.listen must be host:port")
	}
	if allowPublic {
		return nil
	}
	const hint = "; bind ingest to the tailnet address or pass --allow-public-ingest for the public fallback"
	if host == "" {
		return errors.New("ingest.listen has no host, which listens on every interface" + hint)
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return errors.New("ingest.listen must be an IP address, not a hostname" + hint)
	}
	ip = ip.Unmap().WithZone("")
	switch {
	case ip.IsUnspecified():
		return errors.New("ingest.listen is a wildcard address" + hint)
	case ip.IsLoopback(), ip.IsPrivate(), tailnetV4.Contains(ip):
		return nil
	}
	return errors.New("ingest.listen is a public address" + hint)
}

var nativeSymbolRE = regexp.MustCompile(`^[A-Za-z0-9.]{1,16}$`)

func (m Money) validate() error {
	if len(m.Tokens) == 0 || len(m.Tokens) > 64 {
		return errors.New("money.tokens must list 1 to 64 tokens")
	}
	seen := map[common.Address]bool{}
	for _, t := range m.Tokens {
		if t.Address == (common.Address{}) || t.Feed == (common.Address{}) || seen[t.Address] {
			return errors.New("money.tokens needs distinct token addresses, each with a feed")
		}
		seen[t.Address] = true
		if t.MaxStalenessSeconds < 1 || t.MaxStalenessSeconds > 30*86400 {
			return errors.New("money.tokens maxStalenessSeconds must be within [1, 2592000]")
		}
	}
	if !nativeSymbolRE.MatchString(m.NativeSymbol) {
		return errors.New("money.nativeSymbol must match ^[A-Za-z0-9.]{1,16}$")
	}
	if m.MaxTrackedTokens != 0 && (m.MaxTrackedTokens < len(m.Tokens) || m.MaxTrackedTokens > 256) {
		return errors.New("money.maxTrackedTokens must be within [len(tokens), 256]")
	}
	if m.RoundWalk.MaxCalls < 0 || m.RoundWalk.MaxCalls > 100_000 {
		return errors.New("money.roundWalk.maxCalls must be within [0, 100000]")
	}
	if m.RoundWalk.PollSeconds != 0 && (m.RoundWalk.PollSeconds < 30 || m.RoundWalk.PollSeconds > 3600) {
		return errors.New("money.roundWalk.pollSeconds must be within [30, 3600]")
	}
	return nil
}
