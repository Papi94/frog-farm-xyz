// Package params loads Stock Trader Farmhand operating parameters (schemas/farmhands/stock-trader.v1).
//
// Parameters are the owner's operating choices. They can only narrow what the on-chain grants allow; the vault
// enforces the grants independently.
package params

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"os"
	"regexp"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/modelid"
	"github.com/Papi94/frog-farm-xyz/backend/internal/units"
)

const (
	// SchemaVersion is the parameter schema version this package implements.
	SchemaVersion = "1"
	// Farmhand is the template these parameters belong to.
	Farmhand = "stock-trader"
	// StrategyVersion is the version of the Stock Trader strategy template implemented by the orchestrator.
	StrategyVersion = "1.0.0"

	maxFileBytes = 16 << 10
	maxNotes     = 500
	// maxModelNotes bounds notes sent to the OpenRouter decision model (provider.MaxModelNotes).
	maxModelNotes = 280
)

// GrantIDs are the vault grants the Farmhand may use. Either may be nil.
type GrantIDs struct {
	Buy  *big.Int
	Sell *big.Int
}

// Provider selects the decision provider.
type Provider struct {
	Name  string `json:"name"`
	Model string `json:"model"`
}

// StockTrader holds validated operating parameters.
type StockTrader struct {
	ChainID         uint64
	Vault           common.Address
	GrantIDs        GrantIDs
	StockToken      common.Address
	QuoteToken      common.Address
	TradeSize       string
	CooldownSeconds int64
	MaxTradesPerDay int
	MinConfidence   float64
	MarketHoursOnly bool
	Provider        Provider
	StrategyNotes   string
}

type wireGrantIDs struct {
	Buy  *string `json:"buy,omitempty"`
	Sell *string `json:"sell,omitempty"`
}

type wireAssets struct {
	Stock *string `json:"stock"`
	Quote *string `json:"quote"`
}

type wire struct {
	SchemaVersion   *string       `json:"schemaVersion"`
	Farmhand        *string       `json:"farmhand"`
	ChainID         *uint64       `json:"chainId"`
	Vault           *string       `json:"vault"`
	GrantIDs        *wireGrantIDs `json:"grantIds"`
	Assets          *wireAssets   `json:"assets"`
	TradeSize       *string       `json:"tradeSize"`
	CooldownSeconds *int64        `json:"cooldownSeconds"`
	MaxTradesPerDay *int          `json:"maxTradesPerDay"`
	MinConfidence   *float64      `json:"minConfidence"`
	MarketHoursOnly *bool         `json:"marketHoursOnly"`
	Provider        *Provider     `json:"provider"`
	StrategyNotes   *string       `json:"strategyNotes,omitempty"`
}

var (
	addressPattern   = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	grantIDPattern   = regexp.MustCompile(`^[1-9][0-9]{0,76}$`)
	tradeSizePattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,11})(\.[0-9]{1,18})?$`)
	zeroPattern      = regexp.MustCompile(`^0(\.0+)?$`)
)

// Load reads and validates a parameter file.
func Load(path string) (StockTrader, error) {
	f, err := os.Open(path)
	if err != nil {
		return StockTrader{}, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxFileBytes+1))
	if err != nil {
		return StockTrader{}, err
	}
	return Parse(data)
}

// Parse strictly decodes and validates parameters.
func Parse(data []byte) (StockTrader, error) {
	if len(data) > maxFileBytes {
		return StockTrader{}, fmt.Errorf("parameters exceed %d bytes", maxFileBytes)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var w wire
	if err := dec.Decode(&w); err != nil {
		return StockTrader{}, fmt.Errorf("decode parameters: %w", err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return StockTrader{}, errors.New("decode parameters: trailing data")
	}
	return fromWire(w)
}

func fromWire(w wire) (StockTrader, error) {
	if w.SchemaVersion == nil || *w.SchemaVersion != SchemaVersion {
		return StockTrader{}, errors.New("schemaVersion must be \"1\"")
	}
	if w.Farmhand == nil || *w.Farmhand != Farmhand {
		return StockTrader{}, errors.New("farmhand must be \"stock-trader\"")
	}
	if w.ChainID == nil || w.Vault == nil || w.GrantIDs == nil || w.Assets == nil || w.Assets.Stock == nil || w.Assets.Quote == nil ||
		w.TradeSize == nil || w.CooldownSeconds == nil || w.MaxTradesPerDay == nil || w.MinConfidence == nil ||
		w.MarketHoursOnly == nil || w.Provider == nil {
		return StockTrader{}, errors.New("missing required parameter")
	}
	p := StockTrader{
		ChainID:         *w.ChainID,
		TradeSize:       *w.TradeSize,
		CooldownSeconds: *w.CooldownSeconds,
		MaxTradesPerDay: *w.MaxTradesPerDay,
		MinConfidence:   *w.MinConfidence,
		MarketHoursOnly: *w.MarketHoursOnly,
		Provider:        *w.Provider,
	}
	if w.StrategyNotes != nil {
		p.StrategyNotes = *w.StrategyNotes
	}
	var err error
	if p.Vault, err = parseAddress("vault", *w.Vault); err != nil {
		return StockTrader{}, err
	}
	if p.StockToken, err = parseAddress("assets.stock", *w.Assets.Stock); err != nil {
		return StockTrader{}, err
	}
	if p.QuoteToken, err = parseAddress("assets.quote", *w.Assets.Quote); err != nil {
		return StockTrader{}, err
	}
	if w.GrantIDs.Buy == nil && w.GrantIDs.Sell == nil {
		return StockTrader{}, errors.New("grantIds needs a buy or sell grant")
	}
	if p.GrantIDs.Buy, err = parseGrantID(w.GrantIDs.Buy); err != nil {
		return StockTrader{}, err
	}
	if p.GrantIDs.Sell, err = parseGrantID(w.GrantIDs.Sell); err != nil {
		return StockTrader{}, err
	}
	if err := p.Validate(); err != nil {
		return StockTrader{}, err
	}
	return p, nil
}

func parseAddress(name, s string) (common.Address, error) {
	if !addressPattern.MatchString(s) {
		return common.Address{}, fmt.Errorf("%s is not a 0x-prefixed 20-byte address", name)
	}
	a := common.HexToAddress(s)
	if a == (common.Address{}) {
		return common.Address{}, fmt.Errorf("%s is the zero address", name)
	}
	return a, nil
}

func parseGrantID(s *string) (*big.Int, error) {
	if s == nil {
		return nil, nil
	}
	if !grantIDPattern.MatchString(*s) {
		return nil, fmt.Errorf("invalid grant id %q", *s)
	}
	return units.ParseUint(*s)
}

// Validate checks the bounds from stock-trader.v1.
func (p StockTrader) Validate() error {
	if p.ChainID == 0 || p.ChainID > math.MaxUint32 {
		return errors.New("chainId out of range")
	}
	if p.StockToken == p.QuoteToken {
		return errors.New("assets.stock and assets.quote must differ")
	}
	if p.GrantIDs.Buy != nil && p.GrantIDs.Sell != nil && p.GrantIDs.Buy.Cmp(p.GrantIDs.Sell) == 0 {
		return errors.New("buy and sell grants must differ")
	}
	if len(p.TradeSize) > 32 || !tradeSizePattern.MatchString(p.TradeSize) || zeroPattern.MatchString(p.TradeSize) {
		return fmt.Errorf("tradeSize %q must be a positive decimal string", p.TradeSize)
	}
	if p.CooldownSeconds < 60 || p.CooldownSeconds > 604800 {
		return errors.New("cooldownSeconds must be within [60, 604800]")
	}
	if p.MaxTradesPerDay < 1 || p.MaxTradesPerDay > 48 {
		return errors.New("maxTradesPerDay must be within [1, 48]")
	}
	if math.IsNaN(p.MinConfidence) || p.MinConfidence < 0 || p.MinConfidence > 1 {
		return errors.New("minConfidence must be within [0, 1]")
	}
	if p.Provider.Name != "jev" && p.Provider.Name != "mock" && p.Provider.Name != "openrouter" {
		return fmt.Errorf("unknown provider %q", p.Provider.Name)
	}
	if p.Provider.Name == "openrouter" && len([]rune(p.StrategyNotes)) > maxModelNotes {
		return fmt.Errorf("strategyNotes exceeds %d characters, the limit for the openrouter decision model", maxModelNotes)
	}
	if !modelid.Valid(p.Provider.Model) {
		return errors.New("invalid provider model")
	}
	if len([]rune(p.StrategyNotes)) > maxNotes {
		return fmt.Errorf("strategyNotes exceeds %d characters", maxNotes)
	}
	for _, r := range p.StrategyNotes {
		if r < 0x20 || r == 0x7f {
			return errors.New("strategyNotes contains control characters")
		}
	}
	return nil
}

// TradeSizeUnits converts the trade size to quote token base units.
func (p StockTrader) TradeSizeUnits(quoteDecimals uint8) (*big.Int, error) {
	return units.Parse(p.TradeSize, quoteDecimals)
}
