package main

import (
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/config"
	"github.com/Papi94/frog-farm-xyz/backend/internal/params"
	"github.com/Papi94/frog-farm-xyz/backend/internal/provider"
	"github.com/Papi94/frog-farm-xyz/backend/internal/redact"
)

func TestNewProviderOpenRouter(t *testing.T) {
	cfg := config.Config{
		Params:           params.StockTrader{Provider: params.Provider{Name: "openrouter", Model: provider.OpenRouterModel}},
		OpenRouterAPIKey: redact.NewSecret(strings.Repeat("ok", 12)),
	}
	cfg.Chain.Execution.ProviderTimeoutSecs = 20
	p, err := newProvider(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := p.(*provider.OpenRouter); !ok || p.Name() != "openrouter" || p.Model() != provider.OpenRouterModel {
		t.Fatalf("provider = %T %s %s", p, p.Name(), p.Model())
	}
	cfg.Params.Provider.Model = "liquid/d1.3-ultra"
	if _, err := newProvider(cfg); err == nil {
		t.Fatal("unpinned model accepted")
	}
}
