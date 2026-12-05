// Package drip is the testnet tester funding drip: one request sends a tester's address a small amount of the native
// coin (HBAR on Hedera testnet) and fixed amounts of the demo tokens from a hot wallet, with no signature from the
// tester. Every abuse control is enforced here, on the server: a Cloudflare Turnstile check, one drip per wallet
// address per cooldown and at most ipMaxClaims (default 5) per client IP (both persisted across restarts), hourly and
// daily caps on what leaves the hot wallet, a refusal list and a contract-address refusal, and a kill switch (config,
// a pause file, and a balance floor). Drips run one at a time on a single worker, so the hot wallet's nonces are
// serialized, and every transaction is recorded before it is broadcast so a retry or a restart can never pay twice.
//
// TESTNET ONLY. Config refuses any chain that is not a known testnet.
package drip

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/netip"
	"os"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/api"
	"github.com/Papi94/frog-farm-xyz/backend/internal/units"
)

// Secret file environment variables. Config never holds a secret value: only these variables name files.
const (
	// EnvKeyFile names the hot wallet's hex private key file (0600, or a systemd credential).
	EnvKeyFile = "DRIP_KEY_FILE"
	// EnvTurnstileSecretFile names the Turnstile secret key file.
	EnvTurnstileSecretFile = "TURNSTILE_SECRET_FILE"
	// EnvConfig is the config path when --config is not given.
	EnvConfig = "DRIP_CONFIG"
)

// Testnets the drip may run on: Hedera testnet and Base Sepolia.
var testnets = map[uint64]bool{296: true, 84532: true}

// Config is the drip's JSON config. Amounts of the native coin are decimal strings in whole coins ("20" HBAR).
type Config struct {
	ChainID      uint64 `json:"chainId"`
	RPCURL       string `json:"rpcUrl"`
	Listen       string `json:"listen"`
	StateDir     string `json:"stateDir"`
	Enabled      bool   `json:"enabled"`
	PauseFile    string `json:"pauseFile,omitempty"`
	NativeSymbol string `json:"nativeSymbol,omitempty"`
	// NativeAmount is sent per drip, in whole coins. Default "20".
	NativeAmount string `json:"nativeAmount,omitempty"`
	// NativeStepWei is the smallest native unit the chain accepts in a transaction value. Hedera: 10^10 (1 tinybar).
	NativeStepWei string `json:"nativeStepWei,omitempty"`
	// Faucet, when set, supplies token amounts left empty in Tokens (its amountA and amountB).
	Faucet string        `json:"faucet,omitempty"`
	Tokens []TokenConfig `json:"tokens"`

	// AddressCooldownSeconds is the primary limit: one drip per wallet address per window. Default 86400.
	AddressCooldownSeconds int64 `json:"addressCooldownSeconds,omitempty"`
	// IPCooldownSeconds and IPMaxClaims are the looser anti-abuse limit per network connection: at most IPMaxClaims
	// drips per client IP (IPv6 per /64) per IPCooldownSeconds, so a shared office or VPN can still serve several
	// testers. Defaults 86400 and 5; IPMaxClaims 1 gives the old one-per-connection rule.
	IPCooldownSeconds int64 `json:"ipCooldownSeconds,omitempty"`
	IPMaxClaims       int   `json:"ipMaxClaims,omitempty"`
	// HourlyCap and DailyCap bound what leaves the hot wallet (value plus the most each transaction can cost in
	// gas), in whole native coins, over rolling windows. Defaults "100" and "400".
	HourlyCap string `json:"hourlyCap,omitempty"`
	DailyCap  string `json:"dailyCap,omitempty"`
	// MinBalance pauses the drip when the hot wallet would fall below it. Default "50".
	MinBalance string `json:"minBalance,omitempty"`
	// Refuse lists addresses that never receive a drip: the house operator, owner, reporters, funders, and similar.
	Refuse []string `json:"refuse,omitempty"`

	CORSOrigins []string `json:"corsOrigins"`
	// TrustCloudflareIP takes the client IP from CF-Connecting-IP. It requires a loopback listen address (127.0.0.0/8,
	// ::1 or localhost) behind a Cloudflare Tunnel on the same host; config refuses it on any other listener.
	TrustCloudflareIP bool            `json:"trustCloudflareIP,omitempty"`
	Turnstile         TurnstileConfig `json:"turnstile"`

	MaxGasPerTx      uint64 `json:"maxGasPerTx,omitempty"`
	MaxFeePerGasWei  string `json:"maxFeePerGasWei"`
	GasBufferPercent uint64 `json:"gasBufferPercent,omitempty"`
	// RespondWithinSeconds is how long POST waits for the drip to finish before answering 202 with the pending drip.
	RespondWithinSeconds int64 `json:"respondWithinSeconds,omitempty"`
	// DropAfterSeconds is how long after its broadcast a transaction with no receipt, whose nonce is still unused, is
	// taken as never executed and is signed again at the same nonce (at most MaxAttempts signatures per transfer). It
	// must be at least 210: Hedera's 180 s validity window plus a margin. Default 240.
	DropAfterSeconds int64 `json:"dropAfterSeconds,omitempty"`
	MaxAttempts      int   `json:"maxAttempts,omitempty"`
	MaxQueue         int   `json:"maxQueue,omitempty"`
	// ExplorerTxURL is prefixed to a transaction hash for the explorer link.
	ExplorerTxURL string `json:"explorerTxUrl,omitempty"`
}

// TokenConfig is one demo token paid per drip. Amount is in raw units; empty takes it from the faucet.
type TokenConfig struct {
	Symbol   string `json:"symbol"`
	Address  string `json:"address"`
	Decimals uint8  `json:"decimals"`
	Amount   string `json:"amount,omitempty"`
}

// TurnstileConfig configures the Cloudflare Turnstile check. The secret comes from TURNSTILE_SECRET_FILE.
type TurnstileConfig struct {
	// Required refuses to start without a secret. Only local development turns it off.
	Required bool `json:"required"`
	// SiteKey is the public widget key, echoed by the status endpoint for the UI.
	SiteKey string `json:"siteKey,omitempty"`
	// Hostnames, when set, are the only hostnames a solved challenge may come from.
	Hostnames []string `json:"hostnames,omitempty"`
	// Action, when set, must match the widget's action.
	Action string `json:"action,omitempty"`
	// VerifyURL overrides Cloudflare's siteverify endpoint (tests only).
	VerifyURL string `json:"verifyUrl,omitempty"`
}

// Settings is a validated config with parsed values.
type Settings struct {
	ChainID         uint64
	RPCURL          string
	Listen          string
	StateDir        string
	Enabled         bool
	PauseFile       string
	NativeSymbol    string
	NativeAmount    *big.Int // wei
	Faucet          common.Address
	Tokens          []Token
	AddressCooldown time.Duration
	IPCooldown      time.Duration
	IPMaxClaims     int
	HourlyCap       *big.Int
	DailyCap        *big.Int
	MinBalance      *big.Int
	Refuse          map[common.Address]bool
	CORSOrigins     []string
	TrustCFIP       bool
	Turnstile       TurnstileConfig
	MaxGasPerTx     uint64
	MaxFeePerGas    *big.Int
	GasBuffer       uint64
	RespondWithin   time.Duration
	DropAfter       time.Duration
	MaxAttempts     int
	MaxQueue        int
	ExplorerTxURL   string
	PollInterval    time.Duration
	// ResumeEvery is how often the worker retries pending drips, such as those held while paused.
	ResumeEvery time.Duration
	// Request limits per client IP and in total, checked before any chain read or Turnstile call. Not config keys:
	// the defaults (DefaultStatusPerIP and the rest) apply; a zero PerMinute turns one off (tests only).
	StatusPerIP, StatusGlobal, DripPerIP, DripGlobal RateLimit
}

// Token is a demo token with its per-drip amount in raw units. A nil Amount is filled from the faucet at startup.
type Token struct {
	Symbol   string
	Address  common.Address
	Decimals uint8
	Amount   *big.Int
}

// hederaValidity is the longest a Hedera transaction stays valid after its valid start (transactionValidDuration is
// at most 180 s). MinDropAfter adds a margin for clock skew and relay delay.
const (
	hederaValidity = 180 * time.Second
	MinDropAfter   = hederaValidity + 30*time.Second
)

// nativeDecimals is the EVM decimals of the native coin's transaction value (weibar on Hedera).
const nativeDecimals = 18

// LoadConfig reads and validates a config file.
func LoadConfig(path string) (Settings, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return Settings{}, err
	}
	var c Config
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil {
		return Settings{}, fmt.Errorf("config: %w", err)
	}
	return c.Settings()
}

// Settings validates c and applies defaults.
func (c Config) Settings() (Settings, error) {
	s := Settings{
		ChainID: c.ChainID, RPCURL: c.RPCURL, Listen: c.Listen, StateDir: c.StateDir, Enabled: c.Enabled,
		PauseFile: c.PauseFile, NativeSymbol: or(c.NativeSymbol, "HBAR"), CORSOrigins: c.CORSOrigins,
		TrustCFIP: c.TrustCloudflareIP, Turnstile: c.Turnstile, Refuse: map[common.Address]bool{},
		ExplorerTxURL: c.ExplorerTxURL, PollInterval: 2 * time.Second, ResumeEvery: 15 * time.Second,
		StatusPerIP: DefaultStatusPerIP, StatusGlobal: DefaultStatusGlobal, DripPerIP: DefaultDripPerIP, DripGlobal: DefaultDripGlobal,
	}
	if !testnets[c.ChainID] {
		return s, fmt.Errorf("chainId %d is not a supported testnet; the drip is testnet only", c.ChainID)
	}
	if c.RPCURL == "" || c.Listen == "" || c.StateDir == "" {
		return s, errors.New("rpcUrl, listen and stateDir are required")
	}
	if c.TrustCloudflareIP && !loopbackListen(c.Listen) {
		return s, errors.New("trustCloudflareIP needs listen on a loopback address (127.0.0.0/8, ::1 or localhost) behind the Cloudflare Tunnel; anyone else who can reach the listener, on a public, private or tailnet address, can forge CF-Connecting-IP")
	}
	var err error
	if s.NativeAmount, err = units.Parse(or(c.NativeAmount, "20"), nativeDecimals); err != nil {
		return s, fmt.Errorf("nativeAmount: %w", err)
	}
	step := big.NewInt(1)
	if c.NativeStepWei != "" {
		if step, err = units.ParseUint(c.NativeStepWei); err != nil || step.Sign() <= 0 {
			return s, errors.New("nativeStepWei must be a positive integer")
		}
	}
	if new(big.Int).Mod(s.NativeAmount, step).Sign() != 0 {
		return s, errors.New("nativeAmount is not a whole number of the chain's smallest unit (nativeStepWei)")
	}
	if c.Faucet != "" {
		if !common.IsHexAddress(c.Faucet) {
			return s, errors.New("faucet is not an address")
		}
		s.Faucet = common.HexToAddress(c.Faucet)
	}
	seen := map[common.Address]bool{}
	for _, t := range c.Tokens {
		if t.Symbol == "" || !common.IsHexAddress(t.Address) {
			return s, fmt.Errorf("token %q needs a symbol and an address", t.Symbol)
		}
		tok := Token{Symbol: t.Symbol, Address: common.HexToAddress(t.Address), Decimals: t.Decimals}
		if seen[tok.Address] {
			return s, fmt.Errorf("token %s listed twice", t.Symbol)
		}
		seen[tok.Address] = true
		if t.Amount != "" {
			if tok.Amount, err = units.ParseUint(t.Amount); err != nil || tok.Amount.Sign() <= 0 {
				return s, fmt.Errorf("token %s amount must be a positive raw integer", t.Symbol)
			}
		} else if s.Faucet == (common.Address{}) {
			return s, fmt.Errorf("token %s has no amount and no faucet is configured", t.Symbol)
		}
		s.Tokens = append(s.Tokens, tok)
	}
	s.AddressCooldown = seconds(c.AddressCooldownSeconds, 86400)
	s.IPCooldown = seconds(c.IPCooldownSeconds, 86400)
	switch {
	case c.IPMaxClaims == 0:
		s.IPMaxClaims = DefaultIPMaxClaims
	case c.IPMaxClaims < 0 || c.IPMaxClaims > MaxIPMaxClaims:
		return s, fmt.Errorf("ipMaxClaims must be between 1 and %d", MaxIPMaxClaims)
	default:
		s.IPMaxClaims = c.IPMaxClaims
	}
	if s.HourlyCap, err = units.Parse(or(c.HourlyCap, "100"), nativeDecimals); err != nil {
		return s, fmt.Errorf("hourlyCap: %w", err)
	}
	if s.DailyCap, err = units.Parse(or(c.DailyCap, "400"), nativeDecimals); err != nil {
		return s, fmt.Errorf("dailyCap: %w", err)
	}
	if s.MinBalance, err = units.Parse(or(c.MinBalance, "50"), nativeDecimals); err != nil {
		return s, fmt.Errorf("minBalance: %w", err)
	}
	for _, a := range c.Refuse {
		if !common.IsHexAddress(a) {
			return s, fmt.Errorf("refuse: %q is not an address", a)
		}
		s.Refuse[common.HexToAddress(a)] = true
	}
	for _, t := range s.Tokens {
		s.Refuse[t.Address] = true
	}
	if s.Faucet != (common.Address{}) {
		s.Refuse[s.Faucet] = true
	}
	for _, o := range c.CORSOrigins {
		if err := api.ValidateOrigin(o); err != nil {
			return s, fmt.Errorf("corsOrigins %q: %w", o, err)
		}
	}
	if c.MaxFeePerGasWei == "" {
		return s, errors.New("maxFeePerGasWei is required; the drip refuses to sign without a fee cap")
	}
	if s.MaxFeePerGas, err = units.ParseUint(c.MaxFeePerGasWei); err != nil || s.MaxFeePerGas.Sign() <= 0 {
		return s, errors.New("maxFeePerGasWei must be a positive integer")
	}
	s.MaxGasPerTx = c.MaxGasPerTx
	if s.MaxGasPerTx == 0 {
		s.MaxGasPerTx = 1_000_000
	}
	s.GasBuffer = c.GasBufferPercent
	if s.GasBuffer == 0 {
		s.GasBuffer = 20
	}
	s.RespondWithin = seconds(c.RespondWithinSeconds, 45)
	s.DropAfter = seconds(c.DropAfterSeconds, 240)
	if s.DropAfter < MinDropAfter {
		return s, fmt.Errorf("dropAfterSeconds must be at least %d: above Hedera's %d s transaction validity window plus a margin",
			int(MinDropAfter/time.Second), int(hederaValidity/time.Second))
	}
	s.MaxAttempts = c.MaxAttempts
	if s.MaxAttempts <= 0 {
		s.MaxAttempts = 3
	}
	s.MaxQueue = c.MaxQueue
	if s.MaxQueue <= 0 {
		s.MaxQueue = 20
	}
	return s, nil
}

// loopbackListen reports whether a listen address is reachable only from this host: a loopback IP (127.0.0.0/8 or ::1)
// or "localhost". Only such a listener can trust CF-Connecting-IP, because the only client that can reach it is the
// local Cloudflare Tunnel connector. A private (10/8, 172.16/12, 192.168/16) or tailnet (100.64/10) address is not
// enough: any other host on that LAN or tailnet could connect directly and forge the header. A wildcard, a public IP,
// or another hostname is refused too.
func loopbackListen(listen string) bool {
	host, _, err := net.SplitHostPort(listen)
	if err != nil {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	return ip.Unmap().IsLoopback()
}

func or(v, d string) string {
	if v == "" {
		return d
	}
	return v
}

func seconds(v, d int64) time.Duration {
	if v <= 0 {
		v = d
	}
	return time.Duration(v) * time.Second
}
