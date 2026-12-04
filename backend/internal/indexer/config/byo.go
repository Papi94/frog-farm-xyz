package config

import (
	"errors"
	"net"
	"net/netip"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/indexer/ingest"
)

// BYOIngest configures the public bring-your-own-agent ingest listener (POST /v1/byo/reports and
// POST /v1/byo/authorizations). It is off unless the section is present. The listener binds loopback only; the
// Cloudflare Tunnel publishes it on its own hostname (DEPLOY.md). While it is on, the house ingest must bind loopback
// too, so the private and public paths never meet.
type BYOIngest struct {
	// Listen is a loopback address, such as 127.0.0.1:8785.
	Listen string `json:"listen"`
	// SignerPerMinute and SignerBurst limit each verified signer: the operator for authorizations, the reporter for
	// reports. MaxSigners bounds the signers tracked at once; it defaults to, and must be at least,
	// ingest.MinBYOSigners of the four limits.
	SignerPerMinute int `json:"signerPerMinute"`
	SignerBurst     int `json:"signerBurst"`
	MaxSigners      int `json:"maxSigners"`
	// GlobalPerMinute and GlobalBurst limit every BYO request before it is decoded.
	GlobalPerMinute int `json:"globalPerMinute"`
	GlobalBurst     int `json:"globalBurst"`
	// HouseOperators are the hosted Farmhand operators, which this listener refuses: they report on the loopback
	// house ingest. At least one is required.
	HouseOperators []common.Address `json:"houseOperators"`
}

// BYO ingest limits. The defaults suit an agent that checks in every few minutes.
const (
	defaultBYOSignerPerMinute = 12
	defaultBYOSignerBurst     = 6
	defaultBYOGlobalPerMinute = 300
	defaultBYOGlobalBurst     = 60
	maxBYOHouseOperators      = 64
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
	if b.MaxSigners == 0 {
		b.MaxSigners = ingest.MinBYOSigners(b.SignerPerMinute, b.SignerBurst, b.GlobalPerMinute, b.GlobalBurst)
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
	}, true
}
