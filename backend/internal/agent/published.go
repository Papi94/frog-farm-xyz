package agent

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"

	"github.com/ethereum/go-ethereum/common"

	"github.com/Papi94/frog-farm-xyz/backend/internal/route"
)

// PublishedManifest is the pinned manifest in the shape of the hosted apps/web/public/agents/v1/manifest.json that
// scripts/agent-manifest.sh writes: chains keyed by chain ID, factory as {address}, tokens keyed by symbol, and
// lowercase addresses. frogfarm-agent manifest prints it, and CheckPublished compares a published file with it.
type PublishedManifest struct {
	Version string                    `json:"version"`
	Chains  map[string]PublishedChain `json:"chains"`
}

// PublishedChain is one chain of the published manifest. Fields the binary does not pin (deploy records, explorer,
// mirror URL) are not part of it and are ignored by CheckPublished.
type PublishedChain struct {
	ChainID         uint64                    `json:"chainId"`
	Key             string                    `json:"key"`
	Name            string                    `json:"name"`
	Status          string                    `json:"status"`
	Testnet         bool                      `json:"testnet"`
	Factory         *PublishedAddress         `json:"factory"`
	RPCURLs         []string                  `json:"rpcUrls,omitempty"`
	ReadAPIURL      string                    `json:"readApiUrl,omitempty"`
	BYOIngestURL    string                    `json:"byoIngestUrl,omitempty"`
	AppBaseURL      string                    `json:"appBaseUrl,omitempty"`
	AppBaseURLs     []string                  `json:"appBaseUrls,omitempty"`
	FeeMode         string                    `json:"feeMode,omitempty"`
	ExecuteGasLimit uint64                    `json:"executeGasLimit,omitempty"`
	HouseOperators  *[]string                 `json:"houseOperators,omitempty"`
	Adapters        []PublishedAdapter        `json:"adapters,omitempty"`
	Tokens          map[string]PublishedToken `json:"tokens,omitempty"`
}

// PublishedAddress is {"address": "0x…"}.
type PublishedAddress struct {
	Address string `json:"address"`
}

// PublishedAdapter is one adapter of the published manifest.
type PublishedAdapter struct {
	Address       string `json:"address"`
	Name          string `json:"name"`
	Tier          int    `json:"tier"`
	DemoOnly      bool   `json:"demoOnly"`
	RouteEncoding string `json:"routeEncoding"`
}

// PublishedToken is one token of the published manifest.
type PublishedToken struct {
	Address  string `json:"address"`
	Decimals uint8  `json:"decimals"`
	Feed     string `json:"feed"`
}

// publishedEncoding names a route encoding as the web app and the published manifest do.
func publishedEncoding(e route.Encoding) string {
	if e == route.EncodingV3Path {
		return "uniswap-v3-path"
	}
	return string(e)
}

// Published returns m in the published shape.
func (m Manifest) Published() PublishedManifest {
	out := PublishedManifest{Version: m.Version, Chains: map[string]PublishedChain{}}
	for _, c := range m.Chains {
		p := PublishedChain{ChainID: c.ChainID, Key: c.Key, Name: c.Name, Status: c.Status, Testnet: c.Testnet}
		if c.Status != StatusNotDeployed && c.Factory != (common.Address{}) {
			p.Factory = &PublishedAddress{Address: hexAddr(c.Factory)}
			p.RPCURLs, p.ReadAPIURL, p.BYOIngestURL = c.RPCURLs, c.ReadAPIURL, c.BYOIngestURL
			p.AppBaseURL, p.AppBaseURLs = c.AppBaseURL, c.AppBaseURLs
			p.FeeMode, p.ExecuteGasLimit = c.FeeMode, c.ExecuteGasLimit
			ops := []string{}
			for _, h := range c.HouseOperators {
				ops = append(ops, hexAddr(h))
			}
			p.HouseOperators = &ops
			for _, a := range c.Adapters {
				p.Adapters = append(p.Adapters, PublishedAdapter{Address: hexAddr(a.Address), Name: a.Name, Tier: a.Tier,
					DemoOnly: a.DemoOnly, RouteEncoding: publishedEncoding(a.Encoding)})
			}
			p.Tokens = map[string]PublishedToken{}
			for _, t := range c.Tokens {
				p.Tokens[t.Symbol] = PublishedToken{Address: hexAddr(t.Address), Decimals: t.Decimals, Feed: hexAddr(t.Feed)}
			}
		}
		out.Chains[u64(c.ChainID)] = p
	}
	return out
}

// CheckPublished compares a published manifest.json with m and returns every mismatch as a JSON path, sorted. An
// empty result means the file pins exactly what the binary pins. A published appBaseUrl must be one of the binary's
// app origins; a published appBaseUrls list must equal them. Extra published fields are ignored.
func (m Manifest) CheckPublished(b []byte) ([]string, error) {
	var doc struct {
		Chains map[string]json.RawMessage `json:"chains"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		return nil, fmt.Errorf("published manifest is not JSON: %w", err)
	}
	want := m.Published()
	var bad []string
	diff := func(path string, ok bool) {
		if !ok {
			bad = append(bad, path)
		}
	}
	for id, w := range want.Chains {
		raw, ok := doc.Chains[id]
		if !ok {
			bad = append(bad, "/chains/"+id)
			continue
		}
		var got PublishedChain
		if err := json.Unmarshal(raw, &got); err != nil {
			bad = append(bad, "/chains/"+id)
			continue
		}
		p := "/chains/" + id + "/"
		diff(p+"chainId", got.ChainID == w.ChainID)
		diff(p+"key", got.Key == w.Key)
		diff(p+"name", got.Name == w.Name)
		diff(p+"status", got.Status == w.Status)
		diff(p+"testnet", got.Testnet == w.Testnet)
		diff(p+"factory", (got.Factory == nil) == (w.Factory == nil) &&
			(w.Factory == nil || strings.EqualFold(got.Factory.Address, w.Factory.Address)))
		if w.Factory == nil {
			continue
		}
		diff(p+"rpcUrls", slices.Equal(got.RPCURLs, w.RPCURLs))
		diff(p+"readApiUrl", got.ReadAPIURL == w.ReadAPIURL)
		diff(p+"byoIngestUrl", got.BYOIngestURL == w.BYOIngestURL)
		diff(p+"appBaseUrl", slices.Contains(w.AppBaseURLs, got.AppBaseURL))
		diff(p+"appBaseUrls", got.AppBaseURLs == nil || slices.Equal(got.AppBaseURLs, w.AppBaseURLs))
		diff(p+"feeMode", got.FeeMode == w.FeeMode)
		diff(p+"executeGasLimit", got.ExecuteGasLimit == w.ExecuteGasLimit)
		diff(p+"houseOperators", got.HouseOperators != nil && slices.EqualFunc(*got.HouseOperators, *w.HouseOperators, strings.EqualFold))
		diff(p+"adapters", slices.EqualFunc(got.Adapters, w.Adapters, func(a, b PublishedAdapter) bool {
			return strings.EqualFold(a.Address, b.Address) && a.Name == b.Name && a.Tier == b.Tier && a.DemoOnly == b.DemoOnly &&
				a.RouteEncoding == b.RouteEncoding
		}))
		diff(p+"tokens", len(got.Tokens) == len(w.Tokens))
		for sym, wt := range w.Tokens {
			gt, ok := got.Tokens[sym]
			diff(p+"tokens/"+sym, ok && strings.EqualFold(gt.Address, wt.Address) && gt.Decimals == wt.Decimals &&
				strings.EqualFold(gt.Feed, wt.Feed))
		}
	}
	sort.Strings(bad)
	return bad, nil
}

// EncodePublished renders the published view as indented JSON for the manifest command.
func EncodePublished(m Manifest) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(m.Published()); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
