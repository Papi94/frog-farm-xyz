package config

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/store"
)

// BYOIngest configures the public bring-your-own-agent ingest listener (POST /v1/byo/reports,
// POST /v1/byo/authorizations, and POST /v1/byo/proposals). It is off unless the section is present. The listener
// binds loopback only; the Cloudflare Tunnel publishes it on its own hostname (DEPLOY.md). While it is on, the house ingest must bind loopback
// too, so the private and public paths never meet.
type BYOIngest struct {
	// Listen is a loopback address, such as 127.0.0.1:8785.
	Listen string `json:"listen"`
	// SignerPerMinute and SignerBurst limit each verified signer: the operator for authorizations, the reporter for
	// reports, the proposer for proposals. MaxSigners bounds the signers tracked at once; it defaults to, and must be at least,
	// ingest.MinBYOSigners of the four limits.
	SignerPerMinute int `json:"signerPerMinute"`
	SignerBurst     int `json:"signerBurst"`
	MaxSigners      int `json:"maxSigners"`
	// GlobalPerMinute and GlobalBurst limit every BYO request whose signature verified, over all routes. Requests
	// refused before that never take a global token.
	GlobalPerMinute int `json:"globalPerMinute"`
	GlobalBurst     int `json:"globalBurst"`
	// RoutePerMinute and RouteBurst bound the unauthenticated work of the report and authorization routes, one bucket
	// each, before decoding. Defaults 240 and 60.
	RoutePerMinute int `json:"routePerMinute"`
	RouteBurst     int `json:"routeBurst"`
	// ClientIPHeader is "CF-Connecting-IP" when the listener is reachable only through a Cloudflare Tunnel; it keys a
	// per-source bucket (SourcePerMinute, SourceBurst, MaxSources; defaults 60, 20, 10000). Empty means no
	// per-source limit. The address is kept only as an in-memory HMAC, never stored or logged.
	ClientIPHeader  string `json:"clientIpHeader,omitempty"`
	SourcePerMinute int    `json:"sourcePerMinute"`
	SourceBurst     int    `json:"sourceBurst"`
	MaxSources      int    `json:"maxSources"`
	// VerifyConcurrency and RPCConcurrency bound concurrent signature recoveries and getGrant calls. Defaults 8, 4.
	VerifyConcurrency int `json:"verifyConcurrency"`
	RPCConcurrency    int `json:"rpcConcurrency"`
	// VaultBytesPerDay and OperatorBytesPerDay bound the log bytes of accepted reports and authorizations per vault
	// and per operator over any 24 h. Defaults 16 MiB and 8 MiB. Revocations are exempt.
	VaultBytesPerDay    int64 `json:"vaultBytesPerDay"`
	OperatorBytesPerDay int64 `json:"operatorBytesPerDay"`
	// HouseOperators are the hosted Farmhand operators, which this listener refuses: they report on the loopback
	// house ingest. At least one is required.
	HouseOperators []common.Address `json:"houseOperators"`
	// ProposalOpenPerAgent, ProposalOpenPerVault, and ProposalDailyPerAgent are the POST /v1/byo/proposals quotas:
	// pending proposals per vault and operator, pending proposals per vault, and proposals stored per operator in any
	// 24 h. They default to 5, 20, and 30.
	ProposalOpenPerAgent  int `json:"proposalOpenPerAgent"`
	ProposalOpenPerVault  int `json:"proposalOpenPerVault"`
	ProposalDailyPerAgent int `json:"proposalDailyPerAgent"`
	// ProposalGrantGraceDays is how many days after its newest grant expired an operator can still propose. Default 7.
	ProposalGrantGraceDays int `json:"proposalGrantGraceDays"`
	// ProposalPerMinute and ProposalBurst limit all proposal requests together, before the global bucket. They must
	// stay below globalPerMinute and globalBurst, so proposals cannot take the whole global limit from reports.
	// Defaults 60 and 20.
	ProposalPerMinute int `json:"proposalPerMinute"`
	ProposalBurst     int `json:"proposalBurst"`
}

// BYO ingest limits. The defaults suit an agent that checks in every few minutes.
const (
	defaultBYOSignerPerMinute = 12
	defaultBYOSignerBurst     = 6
	defaultBYOGlobalPerMinute = 300
	defaultBYOGlobalBurst     = 60
	maxBYOHouseOperators      = 64
	defaultBYOVaultBytes      = 16 << 20
	defaultBYOOperatorBytes   = 8 << 20
)

func (b *BYOIngest) applyDefaults() {
	if b == nil {
		return
	}
	if b.SignerPerMinute == 0 {
		b.SignerPerMinute = defaultBYOSignerPerMinute
	}
	if b.SignerBurst == 0 {
		b.SignerBurst = defaultBYOSignerBurst
	}
	if b.GlobalPerMinute == 0 {
		b.GlobalPerMinute = defaultBYOGlobalPerMinute
	}
	if b.GlobalBurst == 0 {
		b.GlobalBurst = defaultBYOGlobalBurst
	}
	if b.ProposalOpenPerAgent == 0 {
		b.ProposalOpenPerAgent = ingest.DefaultProposalOpenPerAgent
	}
	if b.ProposalOpenPerVault == 0 {
		b.ProposalOpenPerVault = ingest.DefaultProposalOpenPerVault
	}
	if b.ProposalDailyPerAgent == 0 {
		b.ProposalDailyPerAgent = ingest.DefaultProposalDailyPerAgent
	}
	if b.ProposalPerMinute == 0 {
		b.ProposalPerMinute = ingest.DefaultProposalPerMinute
	}
	if b.ProposalBurst == 0 {
		b.ProposalBurst = ingest.DefaultProposalBurst
	}
	if b.ProposalGrantGraceDays == 0 {
		b.ProposalGrantGraceDays = int(ingest.DefaultProposalGrantGrace / (24 * time.Hour))
	}
	if b.MaxSigners == 0 {
		b.MaxSigners = ingest.MinBYOSigners(b.SignerPerMinute, b.SignerBurst, b.GlobalPerMinute, b.GlobalBurst)
	}
	if b.RoutePerMinute == 0 {
		b.RoutePerMinute = ingest.DefaultBYORoutePerMinute
	}
	if b.RouteBurst == 0 {
		b.RouteBurst = ingest.DefaultBYORouteBurst
	}
	if b.SourcePerMinute == 0 {
		b.SourcePerMinute = ingest.DefaultBYOSourcePerMinute
	}
	if b.SourceBurst == 0 {
		b.SourceBurst = ingest.DefaultBYOSourceBurst
	}
	if b.MaxSources == 0 {
		b.MaxSources = ingest.DefaultBYOMaxSources
	}
	if b.VerifyConcurrency == 0 {
		b.VerifyConcurrency = ingest.DefaultVerifyConcurrency
	}
	if b.RPCConcurrency == 0 {
		b.RPCConcurrency = ingest.DefaultRPCConcurrency
	}
	if b.VaultBytesPerDay == 0 {
		b.VaultBytesPerDay = defaultBYOVaultBytes
	}
	if b.OperatorBytesPerDay == 0 {
		b.OperatorBytesPerDay = defaultBYOOperatorBytes
	}
}

// validateBYO checks the byoIngest section against the rest of the file. Without the section it accepts anything.
func (f File) validateBYO() error {
	b := f.BYOIngest
	if b == nil {
		return nil
	}
	if err := checkLoopback(b.Listen); err != nil {
		return errors.New("byoIngest.listen " + err.Error())
	}
	if err := checkLoopback(f.Ingest.Listen); err != nil {
		return errors.New("ingest.listen must stay on loopback while byoIngest is on: it " + err.Error())
	}
	if b.Listen == f.Ingest.Listen || b.Listen == f.ReadAPI.Listen {
		return errors.New("byoIngest.listen must differ from ingest.listen and readApi.listen")
	}
	if b.SignerPerMinute < 1 || b.SignerPerMinute > 600 || b.SignerBurst < 1 || b.SignerBurst > 100 ||
		b.GlobalPerMinute < 1 || b.GlobalPerMinute > 6000 || b.GlobalBurst < 1 || b.GlobalBurst > 1000 ||
		b.MaxSigners > 100_000 {
		return errors.New("byoIngest rate limits are out of range")
	}
	if b.MaxSigners < ingest.MinBYOSigners(b.SignerPerMinute, b.SignerBurst, b.GlobalPerMinute, b.GlobalBurst) {
		return errors.New("byoIngest.maxSigners is below what the global limit can fill")
	}
	if b.ProposalOpenPerAgent < 1 || b.ProposalOpenPerAgent > 100 || b.ProposalOpenPerVault < 1 ||
		b.ProposalOpenPerVault > 1000 || b.ProposalOpenPerAgent > b.ProposalOpenPerVault ||
		b.ProposalDailyPerAgent < 1 || b.ProposalDailyPerAgent > 10_000 ||
		b.ProposalGrantGraceDays < 1 || b.ProposalGrantGraceDays > 30 {
		return errors.New("byoIngest proposal quotas are out of range")
	}
	if b.ProposalPerMinute < 1 || b.ProposalPerMinute >= b.GlobalPerMinute || b.ProposalBurst < 1 ||
		b.ProposalBurst >= b.GlobalBurst {
		return errors.New("byoIngest proposalPerMinute and proposalBurst must be positive and below the global limits")
	}
	if b.RoutePerMinute < 1 || b.RoutePerMinute > 60_000 || b.RouteBurst < 1 || b.RouteBurst > 10_000 ||
		b.SourcePerMinute < 1 || b.SourcePerMinute > 6000 || b.SourceBurst < 1 || b.SourceBurst > 1000 ||
		b.MaxSources < 1 || b.MaxSources > 1_000_000 {
		return errors.New("byoIngest route and source limits are out of range")
	}
	if b.ClientIPHeader != "" && !slices.Contains(ClientIPHeaders, b.ClientIPHeader) {
		return fmt.Errorf("byoIngest.clientIpHeader must be empty or one of %v", ClientIPHeaders)
	}
	if b.VerifyConcurrency < 1 || b.VerifyConcurrency > 256 || b.RPCConcurrency < 1 || b.RPCConcurrency > 64 {
		return errors.New("byoIngest.verifyConcurrency must be within [1, 256] and rpcConcurrency within [1, 64]")
	}
	if b.VaultBytesPerDay < 64<<10 || b.VaultBytesPerDay > 1<<34 || b.OperatorBytesPerDay < 64<<10 ||
		b.OperatorBytesPerDay > b.VaultBytesPerDay*1024 {
		return errors.New("byoIngest byte quotas are out of range: at least 65536 bytes, vaultBytesPerDay at most 16 GiB")
	}
	if len(b.HouseOperators) == 0 || len(b.HouseOperators) > maxBYOHouseOperators {
		return errors.New("byoIngest.houseOperators must list 1 to 64 addresses")
	}
	seen := map[common.Address]bool{}
	for _, a := range b.HouseOperators {
		if a == (common.Address{}) || seen[a] {
			return errors.New("byoIngest.houseOperators holds the zero address or a duplicate")
		}
		seen[a] = true
	}
	return nil
}

// checkLoopback accepts only a loopback IP literal with a port.
func checkLoopback(listen string) error {
	host, _, err := net.SplitHostPort(listen)
	if err != nil {
		return errors.New("must be host:port")
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !ip.Unmap().IsLoopback() {
		return errors.New("must be a loopback IP address, such as 127.0.0.1")
	}
	return nil
}

// CheckBYOIngest refuses --allow-public-ingest while byoIngest is on: with a public BYO path, the house ingest stays
// on loopback.
func CheckBYOIngest(f File, allowPublicIngest bool) error {
	if f.BYOIngest != nil && allowPublicIngest {
		return errors.New("--allow-public-ingest cannot be used with byoIngest; the house ingest stays on loopback")
	}
	return nil
}

// BYOConfig returns the BYO ingest handler configuration, or false when byoIngest is off.
func (f File) BYOConfig() (ingest.BYOConfig, bool) {
	b := f.BYOIngest
	if b == nil {
		return ingest.BYOConfig{}, false
	}
	return ingest.BYOConfig{
		ChainID:         f.ChainID,
		SignerPerMinute: b.SignerPerMinute,
		SignerBurst:     b.SignerBurst,
		MaxSigners:      b.MaxSigners,
		GlobalPerMinute: b.GlobalPerMinute,
		GlobalBurst:     b.GlobalBurst,
		HouseOperators:  append([]common.Address(nil), b.HouseOperators...),
		Proposals: store.ProposalLimits{
			OpenPerAgent: b.ProposalOpenPerAgent, OpenPerVault: b.ProposalOpenPerVault,
			DailyPerAgent: b.ProposalDailyPerAgent,
		},
		ProposalGrantGrace: time.Duration(b.ProposalGrantGraceDays) * 24 * time.Hour,
		ProposalPerMinute:  b.ProposalPerMinute,
		ProposalBurst:      b.ProposalBurst,
		RoutePerMinute:     b.RoutePerMinute,
		RouteBurst:         b.RouteBurst,
		SourceHeader:       b.ClientIPHeader,
		SourcePerMinute:    b.SourcePerMinute,
		SourceBurst:        b.SourceBurst,
		MaxSources:         b.MaxSources,
		VerifyConcurrency:  b.VerifyConcurrency,
		RPCConcurrency:     b.RPCConcurrency,
		Quota:              store.AgentQuota{VaultBytesPerDay: b.VaultBytesPerDay, OperatorBytesPerDay: b.OperatorBytesPerDay},
	}, true
}
