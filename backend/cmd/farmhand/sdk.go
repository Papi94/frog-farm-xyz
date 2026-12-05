package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"os"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk"
	"github.com/Papi94/frog-farm-xyz/backend/farmhand/sdk/sources"
	"github.com/Papi94/frog-farm-xyz/backend/farmhands/weathervane"
	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/decision"
	"github.com/Papi94/frog-farm-xyz/backend/internal/farmhand"
	"github.com/Papi94/frog-farm-xyz/backend/internal/fills"
	"github.com/Papi94/frog-farm-xyz/backend/internal/policy"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
)

// sdkFetchTimeout bounds each signal source on a tick.
const sdkFetchTimeout = 15 * time.Second

// sdkOptions selects an SDK strategy. With --strategy unset, the farmhand runs the Stock Trader as before.
type sdkOptions struct {
	strategy string
	settings string
	market   string
}

func registerSDKFlags(fs *flag.FlagSet) *sdkOptions {
	o := &sdkOptions{}
	fs.StringVar(&o.strategy, "strategy", "", "run an SDK strategy from the registry, such as "+strings.Join(sdk.Names(), ", "))
	fs.StringVar(&o.settings, "settings", "", "settings JSON for --strategy, such as a trench-digger.v1 document")
	fs.StringVar(&o.market, "market", "", "reference market for the asset's signals, such as BTC-USD (default: from the token symbol)")
	return o
}

// attach builds the SDK runner and points the farmhand and its policy at the strategy. The chain, vault, grants, and
// tokens still come from the parameter file; the strategy's own routine comes from --settings.
func (o *sdkOptions) attach(fh *farmhand.Farmhand, cfg config.Config, pol *policy.Policy, caller sources.Caller, logger *slog.Logger) error {
	if o.strategy == "" {
		if o.settings != "" || o.market != "" {
			return errors.New("--settings and --market need --strategy")
		}
		return nil
	}
	spec, ok := sdk.Lookup(o.strategy)
	if !ok {
		return fmt.Errorf("unknown strategy %q; registered: %s", o.strategy, strings.Join(sdk.Names(), ", "))
	}
	if o.settings == "" {
		return fmt.Errorf("--strategy %s needs --settings with a %s document", spec.Name, spec.Settings.Schema())
	}
	raw, err := readSettings(o.settings)
	if err != nil {
		return fmt.Errorf("--settings: %w", err)
	}
	skew := sdkSkew(cfg.Chain.Execution.FeedFutureSkew())
	var model sdk.DecisionModel
	if sdkNeedsModel(spec, raw) {
		if model, err = sdkDecisionModel(cfg); err != nil {
			return err
		}
	}
	eng, err := sdk.NewEngine(spec, raw, sdk.Options{FutureSkew: skew, Model: model})
	if err != nil {
		return err
	}
	stock, _ := cfg.Chain.Token(cfg.Params.StockToken)
	mkt := o.market
	if mkt == "" {
		if mkt, ok = referenceMarket(stock.Symbol); !ok {
			return fmt.Errorf("no reference market known for %s; set --market, such as BTC-USD", stock.Symbol)
		}
	}
	if !sources.ValidMarket(mkt) {
		return errors.New("--market must look like BTC-USD")
	}
	srcs, err := sources.ForNeeds(eng.Signals(), []string{mkt}, sources.Env{
		HTTP: sources.NewHTTP(sources.CoinbaseHost), Caller: caller, Feeds: map[string]common.Address{mkt: stock.Feed},
		ClockSkew: skew,
	})
	if err != nil {
		return err
	}
	// The audit log restores the book on this chain, vault, and grants, when the current settings took effect, and any
	// park under them. New owner settings, such as a raised resumeNonce, have a new hash, so they start a fresh reset
	// and clear the park.
	hist, err := farmhand.LoadSDKHistory(cfg.AuditLog, farmhand.BookFilter{
		Strategy: spec.Name, ChainID: cfg.Chain.ChainID, Vault: cfg.Params.Vault,
		Grants: []*big.Int{cfg.Params.GrantIDs.Buy, cfg.Params.GrantIDs.Sell},
	}, spec, eng.Settings().Hash)
	if err != nil {
		return fmt.Errorf("read the strategy's book from the audit log: %w", err)
	}
	book := hist.Trades
	fh.SDK = &farmhand.SDKRunner{Engine: eng, Sources: srcs, FetchTimeout: sdkFetchTimeout, Market: mkt, Book: book, BookReadable: true,
		ResetAt: hist.ResetAt, Parked: hist.Parked, ParkedDry: hist.ParkedDry}
	fh.Policy = pol.ForStrategy(decision.Strategy{Name: spec.Name, Version: spec.Version}).WithSlippage(eng.MaxSlippageBps())
	set := eng.Settings()
	if w, ok := set.Value.(weathervane.Settings); ok && w.ExitBeforeExpiry {
		receipts, _ := caller.(fills.Receipts)
		nonces, _ := caller.(fills.Nonces)
		fh.SDK.Basis = &fills.Reconciler{
			Vault: cfg.Params.Vault, Asset: stock.Symbol, Operator: common.HexToAddress(fh.Operator),
			BuyGrant: cfg.Params.GrantIDs.Buy, SellGrant: cfg.Params.GrantIDs.Sell, Receipts: receipts, Nonces: nonces,
		}
	}
	logger.Info("sdk strategy", "strategy", spec.Name, "version", spec.Version, "rulebook", spec.Rulebook,
		"settings", set.Schema, "settingsHash", set.Hash, "market", mkt, "signals", len(srcs), "bookTrades", len(book), "resetAt", hist.ResetAt,
		"parked", hist.Parked != nil, "buyReview", eng.HasReviewer())
	return nil
}

// sdkNeedsModel is farmhand.SDKNeedsModel: the OpenRouter client is built only for settings that need it.
func sdkNeedsModel(spec sdk.Spec, raw []byte) bool { return farmhand.SDKNeedsModel(spec, raw) }

// sdkDecisionModel is the pinned OpenRouter decision model an SDK strategy's buy reviewer may use, or nil when no
// OpenRouter key is configured. A strategy whose settings ask for the model then refuses to start.
func sdkDecisionModel(cfg config.Config) (sdk.DecisionModel, error) {
	if !cfg.OpenRouterAPIKey.IsSet() {
		return nil, nil
	}
	or, err := provider.NewOpenRouter(provider.OpenRouterOptions{
		APIKey: cfg.OpenRouterAPIKey, Timeout: time.Duration(cfg.Chain.Execution.ProviderTimeoutSecs) * time.Second,
	})
	if err != nil {
		return nil, fmt.Errorf("decision model: %w", err)
	}
	return farmhand.SDKModel{Checker: or}, nil
}

// sdkSkew maps the chain config's feed future skew, where zero is strict, to the SDK's, where zero is the default and
// a negative value is strict.
func sdkSkew(d time.Duration) time.Duration {
	if d <= 0 {
		return -1
	}
	return d
}

func readSettings(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	b, err := io.ReadAll(io.LimitReader(f, sdk.MaxSettingsBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > sdk.MaxSettingsBytes {
		return nil, fmt.Errorf("settings exceed %d bytes", sdk.MaxSettingsBytes)
	}
	return b, nil
}

// knownMarkets maps token symbols, without a test "t" prefix, to their Coinbase USD market.
var knownMarkets = map[string]string{
	"BTC": "BTC-USD", "WBTC": "BTC-USD", "CBBTC": "BTC-USD",
	"ETH": "ETH-USD", "WETH": "ETH-USD",
	"HBAR": "HBAR-USD", "WHBAR": "HBAR-USD",
	"LINK": "LINK-USD",
}

// referenceMarket maps a token symbol to its Coinbase USD market, such as tWBTC or cbBTC to BTC-USD. Test tokens carry
// a lowercase "t" prefix. Tokenized stocks and other symbols need --market.
func referenceMarket(symbol string) (string, bool) {
	m, ok := knownMarkets[strings.ToUpper(strings.TrimPrefix(symbol, "t"))]
	return m, ok
}
