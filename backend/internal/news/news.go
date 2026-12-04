// Package news is the news feed's Phase N-A: official and structured sources only, used only to restrict trading.
// Every source is normalised into typed flags (enums, times, counts, and opaque item hashes). Headline and incident
// text is parsed only to find structured fields and is dropped: it never reaches a decision model, a report, or a
// log. News can freeze trading (R18), open a macro quiet window (R20), block buys in a news storm (R24), and hold
// everything when the news check itself is down (R25). It can never enable a trade.
package news

import (
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/crypto"
)

// Category is a taxonomy v1 event category (the subset Phase N-A produces).
type Category string

const (
	CatVenueOutage       Category = "VENUE_OUTAGE"
	CatChainHalt         Category = "CHAIN_HALT"
	CatHackExploit       Category = "HACK_EXPLOIT"
	CatStablecoinDepeg   Category = "STABLECOIN_DEPEG"
	CatMarketWideBreaker Category = "MARKET_WIDE_BREAKER"
	CatMacroRelease      Category = "MACRO_RELEASE"
	CatMacroScheduled    Category = "MACRO_SCHEDULED"
)

// Severity of a flag. Severe comes only from Tier A or structured confirmations.
type Severity string

const (
	SevWatch  Severity = "watch"
	SevAlert  Severity = "alert"
	SevSevere Severity = "severe"
)

func (s Severity) rank() int {
	switch s {
	case SevWatch:
		return 1
	case SevAlert:
		return 2
	case SevSevere:
		return 3
	}
	return 0
}

// Direction of a flag. Phase N-A flags are all negative; no rule reads a positive direction.
type Direction string

const DirNeg Direction = "neg"

// Scope is what a flag touches, from a deterministic alias table over structured fields.
type Scope string

const (
	ScopeBTC           Scope = "BTC"
	ScopeMarket        Scope = "MARKET"
	ScopeCoinbase      Scope = "VENUE:coinbase"
	ScopeKraken        Scope = "VENUE:kraken"
	ScopeHederaTestnet Scope = "CHAIN:hedera-testnet"
	ScopeUSDC          Scope = "USDC"
)

// WeathervaneScope is Weathervane's news scope.
var WeathervaneScope = []Scope{ScopeBTC, ScopeMarket, ScopeCoinbase, ScopeKraken, ScopeHederaTestnet, ScopeUSDC}

// SourceID names an allowlisted source.
type SourceID string

const (
	SrcNasdaqHalts   SourceID = "nasdaq-halts"
	SrcFedMonetary   SourceID = "fed-monetary"
	SrcFOMCTable     SourceID = "fomc-table"
	SrcBLSCalendar   SourceID = "bls-calendar"
	SrcCoinbaseState SourceID = "statuspage-coinbase"
	SrcHederaStatus  SourceID = "statuspage-hedera"
	SrcDefiLlama     SourceID = "defillama-hacks"
	SrcUSDCPeg       SourceID = "chain-usdc-peg"
	SrcGDELT         SourceID = "gdelt-volume"
)

// Tier of a source.
type Tier string

const (
	TierA Tier = "A"
	TierB Tier = "B"
)

// Item is one normalised news item. It carries no text.
type Item struct {
	ItemID      string    `json:"itemId"`
	Source      SourceID  `json:"source"`
	Tier        Tier      `json:"tier"`
	Category    Category  `json:"cat"`
	Scope       Scope     `json:"asset"`
	Severity    Severity  `json:"sev"`
	PublishedAt time.Time `json:"publishedAt"`
	FirstSeenAt time.Time `json:"firstSeenAt"`
	// ActiveUntil, when set, keeps the item active regardless of its TTL (an unresolved incident or an open halt).
	ActiveUntil time.Time `json:"activeUntil,omitzero"`
}

// ItemID is keccak256(source || id || publishedAt), an opaque hash.
func ItemID(src SourceID, id string, published time.Time) string {
	return crypto.Keccak256Hash([]byte(src), []byte{0}, []byte(id), []byte{0}, []byte(published.UTC().Format(time.RFC3339))).Hex()
}

// Flag is a typed news flag as it goes into a signed report: enums and hashes only, at most 3 item ids.
type Flag struct {
	Category     Category  `json:"cat"`
	Scope        Scope     `json:"asset"`
	Direction    Direction `json:"dir"`
	Severity     Severity  `json:"sev"`
	SourceCount  int       `json:"srcCount"`
	TierMax      Tier      `json:"tierMax"`
	FirstSeenAt  time.Time `json:"firstSeenAt"`
	AgeS         int64     `json:"ageS"`
	ClassifiedBy string    `json:"classifiedBy"`
	ItemIDs      []string  `json:"itemIds"`
}

// TTL by severity: how long a flag stays active after it was first seen.
var TTL = map[Severity]time.Duration{SevWatch: 6 * time.Hour, SevAlert: 24 * time.Hour, SevSevere: 24 * time.Hour}

// MaxFlags bounds the flags in a snapshot.
const MaxFlags = 3

// active reports whether an item still counts at now.
func (it Item) active(now time.Time) bool {
	if !it.ActiveUntil.IsZero() && now.Before(it.ActiveUntil) {
		return true
	}
	return now.Sub(it.FirstSeenAt) < TTL[it.Severity] && !it.FirstSeenAt.After(now)
}

// Flags clusters active items by category and scope, keeping the highest severity, sorted by severity then first
// seen, at most MaxFlags.
func Flags(items []Item, now time.Time) []Flag {
	type key struct {
		c Category
		s Scope
	}
	groups := map[key]*Flag{}
	srcs := map[key]map[SourceID]bool{}
	for _, it := range items {
		if !it.active(now) || it.Severity.rank() == 0 {
			continue
		}
		k := key{it.Category, it.Scope}
		f, ok := groups[k]
		if !ok {
			f = &Flag{Category: it.Category, Scope: it.Scope, Direction: DirNeg, Severity: it.Severity, TierMax: it.Tier,
				FirstSeenAt: it.FirstSeenAt, ClassifiedBy: "rule"}
			groups[k], srcs[k] = f, map[SourceID]bool{}
		}
		if it.Severity.rank() > f.Severity.rank() {
			f.Severity = it.Severity
		}
		if it.FirstSeenAt.Before(f.FirstSeenAt) {
			f.FirstSeenAt = it.FirstSeenAt
		}
		srcs[k][it.Source] = true
		if len(f.ItemIDs) < 3 {
			f.ItemIDs = append(f.ItemIDs, it.ItemID)
		}
	}
	out := make([]Flag, 0, len(groups))
	for k, f := range groups {
		f.SourceCount = len(srcs[k])
		f.AgeS = int64(now.Sub(f.FirstSeenAt) / time.Second)
		sort.Strings(f.ItemIDs)
		out = append(out, *f)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Severity.rank() != out[j].Severity.rank() {
			return out[i].Severity.rank() > out[j].Severity.rank()
		}
		if !out[i].FirstSeenAt.Equal(out[j].FirstSeenAt) {
			return out[i].FirstSeenAt.Before(out[j].FirstSeenAt)
		}
		return string(out[i].Category)+string(out[i].Scope) < string(out[j].Category)+string(out[j].Scope)
	})
	if len(out) > MaxFlags {
		out = out[:MaxFlags]
	}
	return out
}

// Seen remembers when each item id was first seen, so a flag's TTL runs from first sight, not from a restart.
type Seen interface {
	FirstSeen(id string, now time.Time) time.Time
}

// MemorySeen is an in-memory Seen.
type MemorySeen map[string]time.Time

func (m MemorySeen) FirstSeen(id string, now time.Time) time.Time {
	if t, ok := m[id]; ok {
		return t
	}
	m[id] = now
	return now
}

// hashJSON is keccak256 of a value's JSON encoding, for the source list, taxonomy, and calendar hashes.
func hashJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return crypto.Keccak256Hash(b).Hex()
}

// Taxonomy is the categories Phase N-A can produce; TaxonomyHash binds them into the rulebook.
var Taxonomy = []Category{CatVenueOutage, CatChainHalt, CatHackExploit, CatStablecoinDepeg, CatMarketWideBreaker,
	CatMacroRelease, CatMacroScheduled}

// TaxonomyHash is the hash of Taxonomy.
var TaxonomyHash = hashJSON(Taxonomy)

// tokens splits a structured name into lower-case alphanumeric tokens for alias matching.
func tokens(s string) []string {
	return strings.FieldsFunc(strings.ToLower(s), func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9')
	})
}
