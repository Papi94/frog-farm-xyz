package report

import (
	_ "embed"
	"encoding/json"
	"fmt"
)

// catalogJSON is a copy of schemas/reports/catalog.json, the one reason-code catalog. go:embed cannot reach outside
// the module, so TestEmbeddedCatalogMatchesSpec fails when the copy differs from the specification. Whoever
// regenerates the catalog refreshes the copy, from backend/:
//
//	cp ../schemas/reports/catalog.json internal/report/catalog.json
//
//go:embed catalog.json
var catalogJSON []byte

// catalogCodes holds the reason codes of the catalog: shared codes, and codes per strategy name.
type catalogCodes struct {
	shared     map[string]bool
	strategies map[string]map[string]bool
}

var catalog = mustParseCatalog(catalogJSON)

func mustParseCatalog(b []byte) catalogCodes {
	c, err := parseCatalog(b)
	if err != nil {
		panic(err)
	}
	return c
}

func parseCatalog(b []byte) (catalogCodes, error) {
	var doc struct {
		Shared     map[string]json.RawMessage            `json:"shared"`
		Strategies map[string]map[string]json.RawMessage `json:"strategies"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		return catalogCodes{}, fmt.Errorf("report: embedded catalog: %w", err)
	}
	if len(doc.Shared) == 0 {
		return catalogCodes{}, fmt.Errorf("report: embedded catalog has no shared codes")
	}
	c := catalogCodes{shared: map[string]bool{}, strategies: map[string]map[string]bool{}}
	for code := range doc.Shared {
		c.shared[code] = true
	}
	for name, codes := range doc.Strategies {
		c.strategies[name] = map[string]bool{}
		for code := range codes {
			c.strategies[name][code] = true
		}
	}
	return c, nil
}

// CatalogHas reports whether a v2 reason or watch code of a report from strategy has a catalog entry, looked up the
// way the renderer does: strategies[strategy][code], then shared[code]. x- custom codes are never in the catalog;
// the plan and chain lines are not reason codes.
func CatalogHas(strategy, code string) bool {
	return catalog.strategies[strategy][code] || catalog.shared[code]
}
