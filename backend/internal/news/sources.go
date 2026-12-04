package news

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/Papi94/frog-farm-xyz/backend/internal/chainlink"
	"github.com/Papi94/frog-farm-xyz/backend/internal/signals"
)

// News hosts. SEC EDGAR is left out until there is an admin contact for its required User-Agent, and the BLS
// calendar is read from a file for the same reason (bls.gov refuses automated clients without one).
const (
	NasdaqHost    = "www.nasdaqtrader.com"
	FedHost       = "www.federalreserve.gov"
	CoinbaseState = "status.coinbase.com"
	HederaState   = "status.hedera.com"
	DefiLlamaHost = "api.llama.fi"
	GDELTHost     = "api.gdeltproject.org"
)

// Hosts lists every news host.
var Hosts = []string{NasdaqHost, FedHost, CoinbaseState, HederaState, DefiLlamaHost, GDELTHost}

// SourceListHash binds the allowlisted source URLs into the rulebook.
var SourceListHash = hashJSON([]string{
	"https://" + NasdaqHost + "/rss.aspx?feed=tradehalts",
	"https://" + FedHost + "/feeds/press_monetary.xml",
	"fomc-table:" + FOMCTableHash,
	"bls-calendar:file",
	"https://" + CoinbaseState + "/api/v2/summary.json",
	"https://" + HederaState + "/api/v2/summary.json",
	"https://" + DefiLlamaHost + "/hacks",
	"chain:chainlink-usdc-usd",
	"https://" + GDELTHost + "/api/v2/doc/doc?query=bitcoin",
})

// Items is a reading of news items.
type Items = signals.Reading[[]Item]

func clock(c signals.Clock) time.Time {
	if c == nil {
		return time.Now().UTC()
	}
	return c()
}

// Poll freshness: a Tier A source counts as healthy for 30 minutes after a successful poll (R25).
const PollMaxAge = 30 * time.Minute

// ---- Nasdaq trade halts (Tier A). Only market-wide circuit breakers touch Weathervane's scope.

type nasdaqRSS struct {
	Channel struct {
		PubDate string `xml:"pubDate"`
		Items   []struct {
			Symbol         string `xml:"http://www.nasdaqtrader.com/ IssueSymbol"`
			Reason         string `xml:"http://www.nasdaqtrader.com/ ReasonCode"`
			HaltDate       string `xml:"http://www.nasdaqtrader.com/ HaltDate"`
			HaltTime       string `xml:"http://www.nasdaqtrader.com/ HaltTime"`
			ResumptionDate string `xml:"http://www.nasdaqtrader.com/ ResumptionDate"`
			ResumptionTime string `xml:"http://www.nasdaqtrader.com/ ResumptionTradeTime"`
		} `xml:"item"`
	} `xml:"channel"`
}

// NasdaqHalts reads the Nasdaq trade halt RSS. A market-wide circuit breaker (reason MWC1-3) is a severe
// MARKET_WIDE_BREAKER flag that stays active until 30 minutes after resumption (or 24 hours without one).
type NasdaqHalts struct {
	Client *signals.Client
	Now    signals.Clock
}

func (NasdaqHalts) Name() string { return string(SrcNasdaqHalts) }

func (s NasdaqHalts) Fetch(ctx context.Context) (Items, error) {
	now := clock(s.Now)
	data, err := s.Client.Get(ctx, "https://"+NasdaqHost+"/rss.aspx?feed=tradehalts", "text/xml", "application/xml", "application/rss+xml")
	if err != nil {
		return Items{}, err
	}
	items, err := ParseNasdaqHalts(data)
	if err != nil {
		return Items{}, err
	}
	return Items{Source: s.Name(), At: now, FetchedAt: now, MaxAge: PollMaxAge, Value: items}, nil
}

// ParseNasdaqHalts parses the halt feed's typed fields; names and descriptions are ignored.
func ParseNasdaqHalts(data []byte) ([]Item, error) {
	var rss nasdaqRSS
	if err := xml.Unmarshal(data, &rss); err != nil {
		return nil, fmt.Errorf("%w: halts feed: %v", signals.ErrFetch, err)
	}
	var out []Item
	for _, it := range rss.Channel.Items {
		switch strings.TrimSpace(it.Reason) {
		case "MWC1", "MWC2", "MWC3":
		default:
			continue
		}
		halt, err := time.ParseInLocation("01/02/2006 15:04:05.000", strings.TrimSpace(it.HaltDate)+" "+strings.TrimSpace(it.HaltTime), eastern)
		if err != nil {
			return nil, fmt.Errorf("%w: halt time", signals.ErrFetch)
		}
		until := halt.Add(24 * time.Hour)
		if rd, rt := strings.TrimSpace(it.ResumptionDate), strings.TrimSpace(it.ResumptionTime); rd != "" && rt != "" {
			res, err := time.ParseInLocation("01/02/2006 15:04:05.000", rd+" "+rt, eastern)
			if err != nil {
				return nil, fmt.Errorf("%w: resumption time", signals.ErrFetch)
			}
			until = res.Add(30 * time.Minute)
		}
		id := strings.TrimSpace(it.Symbol) + "|" + strings.TrimSpace(it.Reason)
		out = append(out, Item{ItemID: ItemID(SrcNasdaqHalts, id, halt), Source: SrcNasdaqHalts, Tier: TierA,
			Category: CatMarketWideBreaker, Scope: ScopeMarket, Severity: SevSevere, PublishedAt: halt.UTC(), ActiveUntil: until.UTC()})
	}
	return out, nil
}

// ---- Federal Reserve monetary policy releases (Tier A): each opens a quiet window after it (R20).

type rss struct {
	Channel struct {
		Items []struct {
			GUID    string `xml:"guid"`
			PubDate string `xml:"pubDate"`
		} `xml:"item"`
	} `xml:"channel"`
}

// FedMonetary reads the Federal Reserve's monetary policy press release feed. Each release is a MACRO_RELEASE item
// at its publication time; titles are not read.
type FedMonetary struct {
	Client *signals.Client
	Now    signals.Clock
}

func (FedMonetary) Name() string { return string(SrcFedMonetary) }

func (s FedMonetary) Fetch(ctx context.Context) (Items, error) {
	now := clock(s.Now)
	data, err := s.Client.Get(ctx, "https://"+FedHost+"/feeds/press_monetary.xml", "text/xml", "application/xml", "application/rss+xml")
	if err != nil {
		return Items{}, err
	}
	items, err := ParseFedRSS(data)
	if err != nil {
		return Items{}, err
	}
	return Items{Source: s.Name(), At: now, FetchedAt: now, MaxAge: PollMaxAge, Value: items}, nil
}

// parseRSSDate reads an RSS pubDate (RFC 1123, with a one- or two-digit day and a zone name or offset).
func parseRSSDate(v string) (time.Time, error) {
	v = strings.TrimSpace(v)
	for _, layout := range []string{"Mon, 2 Jan 2006 15:04:05 MST", "Mon, 2 Jan 2006 15:04:05 -0700"} {
		if t, err := time.Parse(layout, v); err == nil {
			return t, nil
		}
	}
	return time.Time{}, errors.New("bad pubDate")
}

// ParseFedRSS reads each item's guid and publication time.
func ParseFedRSS(data []byte) ([]Item, error) {
	var r rss
	if err := xml.Unmarshal(data, &r); err != nil {
		return nil, fmt.Errorf("%w: fed feed: %v", signals.ErrFetch, err)
	}
	if len(r.Channel.Items) == 0 {
		return nil, fmt.Errorf("%w: empty fed feed", signals.ErrFetch)
	}
	var out []Item
	for _, it := range r.Channel.Items {
		t, err := parseRSSDate(it.PubDate)
		if err != nil {
			return nil, fmt.Errorf("%w: fed pubDate", signals.ErrFetch)
		}
		out = append(out, Item{ItemID: ItemID(SrcFedMonetary, strings.TrimSpace(it.GUID), t), Source: SrcFedMonetary, Tier: TierA,
			Category: CatMacroRelease, Scope: ScopeMarket, PublishedAt: t.UTC(), FirstSeenAt: t.UTC()})
	}
	return out, nil
}

// ---- Scheduled macro calendars (Tier A): the hashed FOMC table and the BLS release calendar.

// FOMCTable serves the hashed FOMC statement table. Past its last meeting it fails, so the news check holds until
// the table is extended.
type FOMCTable struct{ Now signals.Clock }

func (FOMCTable) Name() string { return string(SrcFOMCTable) }

func (s FOMCTable) Fetch(context.Context) (Items, error) {
	now := clock(s.Now)
	if !FOMCCovers(now) {
		return Items{}, errors.New("FOMC table is past its last meeting")
	}
	return Items{Source: s.Name(), At: now, FetchedAt: now, MaxAge: PollMaxAge, Value: macroItems(SrcFOMCTable, FOMCEvents())}, nil
}

// BLSCalendar reads the BLS release calendar from a file the operator downloads (bls.gov refuses automated clients
// without a contact User-Agent). It fails when the file is missing, unreadable, or no longer covers both a future
// CPI and a future Employment Situation release.
//
// TODO(news): fetch https://www.bls.gov/schedule/news_release/bls.ics directly once an admin contact for the
// User-Agent is approved, as for SEC EDGAR.
type BLSCalendar struct {
	Path string
	Now  signals.Clock
}

func (BLSCalendar) Name() string { return string(SrcBLSCalendar) }

func (s BLSCalendar) Fetch(context.Context) (Items, error) {
	now := clock(s.Now)
	if s.Path == "" {
		return Items{}, errors.New("no BLS calendar file")
	}
	f, err := os.Open(s.Path)
	if err != nil {
		return Items{}, errors.New("BLS calendar file unreadable")
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, MaxICSBytes+1))
	if err != nil {
		return Items{}, errors.New("BLS calendar file unreadable")
	}
	events, err := ParseBLSCalendar(data)
	if err != nil {
		return Items{}, err
	}
	if !BLSCovers(events, now) {
		return Items{}, errors.New("BLS calendar does not cover the coming releases")
	}
	return Items{Source: s.Name(), At: now, FetchedAt: now, MaxAge: PollMaxAge, Value: macroItems(SrcBLSCalendar, events)}, nil
}

func macroItems(src SourceID, evs []MacroEvent) []Item {
	out := make([]Item, 0, len(evs))
	for _, e := range evs {
		out = append(out, Item{ItemID: ItemID(src, e.Kind, e.At), Source: src, Tier: TierA, Category: CatMacroScheduled,
			Scope: ScopeMarket, PublishedAt: e.At, FirstSeenAt: e.At})
	}
	return out
}

// ---- Statuspage summaries (Tier A, structured).

type statusSummary struct {
	Page struct {
		ID string `json:"id"`
	} `json:"page"`
	Components []struct {
		ID     string `json:"id"`
		Name   string `json:"name"`
		Status string `json:"status"`
	} `json:"components"`
	Incidents []struct {
		ID         string     `json:"id"`
		Impact     string     `json:"impact"`
		Status     string     `json:"status"`
		StartedAt  *time.Time `json:"started_at"`
		CreatedAt  time.Time  `json:"created_at"`
		ResolvedAt *time.Time `json:"resolved_at"`
		Components []struct {
			ID string `json:"id"`
		} `json:"components"`
	} `json:"incidents"`
}

// Statuspage reads a company status page. Components in scope are chosen by an exact name list or a name prefix,
// over the structured component list. An unresolved incident touching a scoped component (or naming none) is severe
// at impact critical, alert at major, and watch at minor; a scoped component in major outage is an alert and in
// partial outage or degraded a watch. Only severe flags act in Phase N-A (R18).
type Statuspage struct {
	Client   *signals.Client
	Source   SourceID
	Host     string
	Scope    Scope
	Category Category
	// Components are exact component names in scope; Prefixes match names that start with them.
	Components []string
	Prefixes   []string
	Now        signals.Clock
}

func (s Statuspage) Name() string { return string(s.Source) }

func (s Statuspage) Fetch(ctx context.Context) (Items, error) {
	now := clock(s.Now)
	data, err := s.Client.Get(ctx, "https://"+s.Host+"/api/v2/summary.json", "application/json")
	if err != nil {
		return Items{}, err
	}
	items, err := s.Parse(data, now)
	if err != nil {
		return Items{}, err
	}
	return Items{Source: s.Name(), At: now, FetchedAt: now, MaxAge: PollMaxAge, Value: items}, nil
}

func (s Statuspage) inScope(name string) bool {
	for _, c := range s.Components {
		if name == c {
			return true
		}
	}
	for _, p := range s.Prefixes {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

// Parse maps a summary to items.
func (s Statuspage) Parse(data []byte, now time.Time) ([]Item, error) {
	var sum statusSummary
	if err := json.Unmarshal(data, &sum); err != nil {
		return nil, fmt.Errorf("%w: statuspage: %v", signals.ErrFetch, err)
	}
	if sum.Page.ID == "" || len(sum.Components) == 0 {
		return nil, fmt.Errorf("%w: statuspage without components", signals.ErrFetch)
	}
	scoped := map[string]bool{}
	var out []Item
	for _, c := range sum.Components {
		if !s.inScope(c.Name) {
			continue
		}
		scoped[c.ID] = true
		sev := Severity("")
		switch c.Status {
		case "operational", "under_maintenance":
		case "major_outage":
			sev = SevAlert
		case "partial_outage", "degraded_performance":
			sev = SevWatch
		default:
			return nil, fmt.Errorf("%w: unknown component status", signals.ErrFetch)
		}
		if sev != "" {
			out = append(out, Item{ItemID: ItemID(s.Source, "component|"+c.ID+"|"+c.Status, time.Time{}), Source: s.Source, Tier: TierA,
				Category: s.Category, Scope: s.Scope, Severity: sev, PublishedAt: now, ActiveUntil: now.Add(PollMaxAge)})
		}
	}
	if len(scoped) == 0 {
		return nil, fmt.Errorf("%w: no scoped components on the status page", signals.ErrFetch)
	}
	for _, inc := range sum.Incidents {
		if inc.ResolvedAt != nil || inc.Status == "resolved" || inc.Status == "postmortem" {
			continue
		}
		touches := len(inc.Components) == 0
		for _, c := range inc.Components {
			touches = touches || scoped[c.ID]
		}
		if !touches {
			continue
		}
		sev := Severity("")
		switch inc.Impact {
		case "critical":
			sev = SevSevere
		case "major":
			sev = SevAlert
		case "minor":
			sev = SevWatch
		case "none", "maintenance":
		default:
			return nil, fmt.Errorf("%w: unknown incident impact", signals.ErrFetch)
		}
		if sev == "" {
			continue
		}
		started := inc.CreatedAt
		if inc.StartedAt != nil {
			started = *inc.StartedAt
		}
		out = append(out, Item{ItemID: ItemID(s.Source, "incident|"+inc.ID, started), Source: s.Source, Tier: TierA,
			Category: s.Category, Scope: s.Scope, Severity: sev, PublishedAt: started.UTC(), ActiveUntil: now.Add(PollMaxAge)})
	}
	return out, nil
}

// CoinbaseStatus is Coinbase's status page, scoped to BTC trading and the API.
func CoinbaseStatus(c *signals.Client, now signals.Clock) Statuspage {
	return Statuspage{Client: c, Source: SrcCoinbaseState, Host: CoinbaseState, Scope: ScopeCoinbase, Category: CatVenueOutage,
		Components: []string{"Bitcoin", "Trading", "Coinbase - Advanced Trade", "Coinbase - API", "USD Coin"}, Now: now}
}

// HederaStatus is Hedera's status page, scoped to the testnet network.
func HederaStatus(c *signals.Client, now signals.Clock) Statuspage {
	return Statuspage{Client: c, Source: SrcHederaStatus, Host: HederaState, Scope: ScopeHederaTestnet, Category: CatChainHalt,
		Prefixes: []string{"Hedera Testnet "}, Now: now}
}

// ---- DefiLlama hacks (Tier A, structured; hours-to-days latency, so it confirms rather than alerts).

// SevereHackUSD is the loss at which a hack in scope is severe.
const SevereHackUSD = 10_000_000

// HackLookback is how far back a hack's date may be and still be new: DefiLlama records arrive late.
const HackLookback = 72 * time.Hour

// DefiLlamaHacks reads DefiLlama's hack list. Scope comes from an alias table over the structured chain list and
// the protocol name's tokens; a hack in scope of at least $10M is severe, otherwise a watch.
type DefiLlamaHacks struct {
	Client *signals.Client
	Now    signals.Clock
}

func (DefiLlamaHacks) Name() string { return string(SrcDefiLlama) }

func (s DefiLlamaHacks) Fetch(ctx context.Context) (Items, error) {
	now := clock(s.Now)
	data, err := s.Client.Get(ctx, "https://"+DefiLlamaHost+"/hacks", "application/json")
	if err != nil {
		return Items{}, err
	}
	items, err := ParseHacks(data, now)
	if err != nil {
		return Items{}, err
	}
	return Items{Source: s.Name(), At: now, FetchedAt: now, MaxAge: PollMaxAge, Value: items}, nil
}

var hackChainScope = map[string]Scope{"bitcoin": ScopeBTC}

var hackNameScope = map[string]Scope{"coinbase": ScopeCoinbase, "kraken": ScopeKraken, "circle": ScopeUSDC, "usdc": ScopeUSDC,
	"wbtc": ScopeBTC, "bitgo": ScopeBTC, "hashport": ScopeHederaTestnet}

// ParseHacks maps recent hack records in scope to items.
func ParseHacks(data []byte, now time.Time) ([]Item, error) {
	var rows []struct {
		Date   json.Number `json:"date"`
		Name   string      `json:"name"`
		Amount *float64    `json:"amount"`
		Chain  []string    `json:"chain"`
	}
	if err := json.Unmarshal(data, &rows); err != nil {
		return nil, fmt.Errorf("%w: hacks: %v", signals.ErrFetch, err)
	}
	if len(rows) == 0 {
		return nil, fmt.Errorf("%w: empty hack list", signals.ErrFetch)
	}
	var out []Item
	for _, r := range rows {
		sec, err := strconv.ParseInt(string(r.Date), 10, 64)
		if err != nil {
			return nil, fmt.Errorf("%w: hack date", signals.ErrFetch)
		}
		date := time.Unix(sec, 0).UTC()
		if now.Sub(date) > HackLookback || date.After(now.Add(24*time.Hour)) {
			continue
		}
		scopes := map[Scope]bool{}
		for _, c := range r.Chain {
			if sc, ok := hackChainScope[strings.ToLower(strings.TrimSpace(c))]; ok {
				scopes[sc] = true
			}
		}
		for _, tok := range tokens(r.Name) {
			if sc, ok := hackNameScope[tok]; ok {
				scopes[sc] = true
			}
		}
		sev := SevWatch
		if r.Amount != nil && !math.IsNaN(*r.Amount) && *r.Amount >= SevereHackUSD {
			sev = SevSevere
		}
		for sc := range scopes {
			out = append(out, Item{ItemID: ItemID(SrcDefiLlama, string(sc)+"|"+r.Name, date), Source: SrcDefiLlama, Tier: TierA,
				Category: CatHackExploit, Scope: sc, Severity: sev, PublishedAt: date})
		}
	}
	return out, nil
}

// ---- On-chain USDC peg (Tier A, chain).

// PegLimitBps is how far Chainlink USDC/USD may be from $1 before a severe depeg flag.
const PegLimitBps = 100

// USDCPeg reads Chainlink USDC/USD. A round older than its 25-hour staleness limit fails the source.
type USDCPeg struct {
	Round  signals.Source[chainlink.Round]
	MaxAge time.Duration
	Now    signals.Clock
}

func (USDCPeg) Name() string { return string(SrcUSDCPeg) }

func (s USDCPeg) Fetch(ctx context.Context) (Items, error) {
	now := clock(s.Now)
	r, err := s.Round.Fetch(ctx)
	if err != nil {
		return Items{}, err
	}
	if !r.Fresh(now) || r.Value.AnswerE8() <= 0 {
		return Items{}, errors.New("USDC/USD round stale or invalid")
	}
	var items []Item
	gap := r.Value.AnswerE8() - 100_000_000
	if gap < 0 {
		gap = -gap
	}
	if gap*10_000 > PegLimitBps*100_000_000 {
		items = append(items, Item{ItemID: ItemID(SrcUSDCPeg, r.Value.ID.String(), r.At), Source: SrcUSDCPeg, Tier: TierA,
			Category: CatStablecoinDepeg, Scope: ScopeUSDC, Severity: SevSevere, PublishedAt: r.At, ActiveUntil: now.Add(PollMaxAge)})
	}
	return Items{Source: s.Name(), At: now, FetchedAt: now, MaxAge: PollMaxAge, Value: items}, nil
}

// ---- GDELT news volume and tone (Tier B, no model): the R24 storm signal.

// Storm is R24's reading: the latest volume bucket's z-score against the prior 30 days, and the recent average tone.
type Storm struct {
	Z     float64 `json:"z"`
	Tone  float64 `json:"tone"`
	Storm bool    `json:"storm"`
}

// GDELTStorm reads GDELT DOC 2.0 volume and tone timelines for a query, one request at a time (GDELT asks for at
// most one request every 5 seconds). A storm is z > 3 with average tone at or below -3.
type GDELTStorm struct {
	Client *signals.Client
	Query  string
	// Pause is the wait between the two requests.
	Pause time.Duration
	Now   signals.Clock
}

func (s GDELTStorm) Name() string { return string(SrcGDELT) }

type gdeltTimeline struct {
	Timeline []struct {
		Series string `json:"series"`
		Data   []struct {
			Date  string  `json:"date"`
			Value float64 `json:"value"`
		} `json:"data"`
	} `json:"timeline"`
}

func (s GDELTStorm) get(ctx context.Context, mode, span string) ([]float64, time.Time, error) {
	q := url.Values{"query": {s.Query}, "mode": {mode}, "timespan": {span}, "format": {"json"}}
	data, err := s.Client.Get(ctx, "https://"+GDELTHost+"/api/v2/doc/doc?"+q.Encode(), "application/json")
	if err != nil {
		return nil, time.Time{}, err
	}
	var tl gdeltTimeline
	if err := json.Unmarshal(data, &tl); err != nil || len(tl.Timeline) == 0 || len(tl.Timeline[0].Data) == 0 {
		return nil, time.Time{}, fmt.Errorf("%w: gdelt timeline", signals.ErrFetch)
	}
	pts := tl.Timeline[0].Data
	var vals []float64
	for _, p := range pts {
		if math.IsNaN(p.Value) || math.IsInf(p.Value, 0) {
			return nil, time.Time{}, fmt.Errorf("%w: gdelt value", signals.ErrFetch)
		}
		vals = append(vals, p.Value)
	}
	last, err := time.Parse("20060102T150405Z", pts[len(pts)-1].Date)
	if err != nil {
		return nil, time.Time{}, fmt.Errorf("%w: gdelt date", signals.ErrFetch)
	}
	return vals, last, nil
}

func (s GDELTStorm) Fetch(ctx context.Context) (signals.Reading[Storm], error) {
	now := clock(s.Now)
	vol, at, err := s.get(ctx, "timelinevolraw", "30d")
	if err != nil {
		return signals.Reading[Storm]{}, err
	}
	select {
	case <-ctx.Done():
		return signals.Reading[Storm]{}, ctx.Err()
	case <-time.After(s.Pause):
	}
	tone, _, err := s.get(ctx, "timelinetone", "1d")
	if err != nil {
		return signals.Reading[Storm]{}, err
	}
	st, err := StormOf(vol, tone)
	if err != nil {
		return signals.Reading[Storm]{}, err
	}
	return signals.Reading[Storm]{Source: s.Name(), At: at, FetchedAt: now, MaxAge: 2 * time.Hour, Value: st}, nil
}

// StormOf computes R24: z of the last volume bucket against the earlier ones, and the mean of the last six tone
// buckets.
func StormOf(vol, tone []float64) (Storm, error) {
	if len(vol) < 48 || len(tone) == 0 {
		return Storm{}, errors.New("too few timeline points")
	}
	prior := vol[:len(vol)-1]
	m := 0.0
	for _, v := range prior {
		m += v
	}
	m /= float64(len(prior))
	sd := 0.0
	for _, v := range prior {
		sd += (v - m) * (v - m)
	}
	sd = math.Sqrt(sd / float64(len(prior)-1))
	if sd == 0 {
		return Storm{}, errors.New("flat volume timeline")
	}
	st := Storm{Z: (vol[len(vol)-1] - m) / sd}
	recent := tone[max(0, len(tone)-6):]
	for _, v := range recent {
		st.Tone += v
	}
	st.Tone /= float64(len(recent))
	st.Storm = st.Z > 3 && st.Tone <= -3
	return st, nil
}
