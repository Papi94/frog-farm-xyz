package schemas

// TestIndexerFixtureConsistency checks the indexer's valid fixtures beyond their schemas: every embedded report record
// carries real signatures under an authorization that covers it, its payload passes its kind's schema, and it agrees
// with the item around it (vault, grant, transaction, tokens, amounts, reason, state, and times). Summary fixtures
// follow the plan state machine of PLAN 2.2, the catalog, and the money and book arithmetic.

import (
	"encoding/json"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

type servedRecord struct {
	SchemaVersion string               `json:"schemaVersion"`
	ChainID       uint64               `json:"chainId"`
	Report        report.ReportMessage `json:"report"`
	Signature     string               `json:"signature"`
	PayloadBase64 string               `json:"payloadBase64"`
	Authorization struct {
		Authorization report.AuthorizationMessage `json:"authorization"`
		Signature     string                      `json:"signature"`
	} `json:"authorization"`
}

type recordPayload struct {
	SchemaVersion string  `json:"schemaVersion"`
	State         *string `json:"state"`
	ReasonCode    string  `json:"reasonCode"`
	Reasons       []struct {
		Code string `json:"code"`
	} `json:"reasons"`
	Provider struct {
		Name string `json:"name"`
	} `json:"provider"`
	SettingsHash *string `json:"settingsHash"`
	CheckedAt    string  `json:"checkedAt"`
	NextCheckAt  string  `json:"nextCheckAt"`
	Coalesce     struct {
		Count   string `json:"count"`
		SinceAt string `json:"sinceAt"`
	} `json:"coalesce"`
	AssetIn          string `json:"assetIn"`
	AssetOut         string `json:"assetOut"`
	AmountIn         string `json:"amountIn"`
	MinAmountOut     string `json:"minAmountOut"`
	TxHash           string `json:"txHash"`
	DecisionSequence string `json:"decisionSequence"`
}

// checkRecord verifies a served record's signatures and payload and returns its message and decoded payload.
func checkRecord(t *testing.T, where string, raw json.RawMessage) (report.ReportMessage, recordPayload) {
	t.Helper()
	var rec servedRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatalf("%s: %v", where, err)
	}
	vr, err := report.ReportRequest{SchemaVersion: "1", ChainID: rec.ChainID, Report: rec.Report, Signature: rec.Signature,
		PayloadBase64: rec.PayloadBase64}.Verify()
	if err != nil {
		t.Fatalf("%s: report does not verify: %v", where, err)
	}
	va, err := report.AuthorizationRequest{SchemaVersion: "1", ChainID: rec.ChainID, Authorization: rec.Authorization.Authorization,
		Signature: rec.Authorization.Signature}.Verify()
	if err != nil {
		t.Fatalf("%s: authorization does not verify: %v", where, err)
	}
	if err := report.Covers(va, vr); err != nil {
		t.Errorf("%s: authorization does not cover the report: %v", where, err)
	}
	var p recordPayload
	if err := json.Unmarshal(vr.Payload, &p); err != nil {
		t.Fatalf("%s: payload: %v", where, err)
	}
	s := compileID(t, fmt.Sprintf("reports/payloads/%s.v%s.schema.json", rec.Report.Kind, p.SchemaVersion), "")
	if err := schemaValid(s, vr.Payload); err != nil {
		t.Errorf("%s: payload fails %s.v%s: %v", where, rec.Report.Kind, p.SchemaVersion, err)
	}
	if p.SchemaVersion == "1" {
		if err := report.ValidatePayload(rec.Report.Kind, vr.Payload); err != nil {
			t.Errorf("%s: v1 payload fails the Go check: %v", where, err)
		}
	}
	if p.SchemaVersion == "2" && rec.Report.Kind == report.KindHold && (len(p.Reasons) == 0 || p.Reasons[0].Code != p.ReasonCode) {
		t.Errorf("%s: reasons[0].code differs from reasonCode", where)
	}
	return rec.Report, p
}

func eq(a, b string) bool { return strings.EqualFold(a, b) }

// houseOperators is the fixtures' indexer config: anvil account 1. BYO fixtures use other operators.
var houseOperators = map[string]bool{"0x70997970c51812dc3a010c7d01b50e0d17dc79c8": true}

func isHouse(op string) bool { return houseOperators[strings.ToLower(op)] }

// identity is one plan's identity members, wherever they appear: summary plan, previous and overlap plans, the
// heartbeat, and activity hire items. Absent members are nil; hasFarmhand and hasSettings say whether the payload
// carries them.
type identity struct {
	kind, farmhand, status, code *string
	hasFarmhand, hasSettings     bool
	settingsSet                  bool
}

// checkIdentity applies the one identity rule: byo has no farmhand, settings, status, or code; hosted has a status;
// verified has farmhand and settings; missing and invalid have neither, and invalid has a settings verifier code
// with a catalog entry.
func checkIdentity(t *testing.T, where string, id identity, cat catalogDoc) {
	t.Helper()
	val := func(p *string) string {
		if p == nil {
			return ""
		}
		return *p
	}
	kind, status := val(id.kind), val(id.status)
	hasFarmhand := id.hasFarmhand && id.farmhand != nil
	switch {
	case kind == "":
		if hasFarmhand || id.settingsSet || id.status != nil || id.code != nil {
			t.Errorf("%s: no plan, but identity members are set", where)
		}
	case kind == "byo":
		if hasFarmhand || id.settingsSet || id.status != nil || id.code != nil {
			t.Errorf("%s: BYO with a farmhand, settings, settingsStatus, or settingsInvalidCode", where)
		}
	case kind != "hosted":
		t.Errorf("%s: unknown plan kind %q", where, kind)
	case status == "verified":
		if (id.hasFarmhand && !hasFarmhand) || (id.hasSettings && !id.settingsSet) || id.code != nil {
			t.Errorf("%s: verified hosted plan without farmhand or settings, or with a code", where)
		}
	case status == "missing" || status == "invalid":
		if hasFarmhand || id.settingsSet {
			t.Errorf("%s: hosted plan with %s settings has a farmhand or settings", where, status)
		}
		if (status == "invalid") != (id.code != nil) {
			t.Errorf("%s: settingsInvalidCode must be set exactly when settings are invalid", where)
		}
	default:
		t.Errorf("%s: hosted plan without a settingsStatus", where)
	}
	if id.code != nil {
		if _, ok := cat.Plan[*id.code]; !ok || !slices.Contains(settingsCodes, *id.code) {
			t.Errorf("%s: settingsInvalidCode %s is not a settings verifier code with a catalog entry", where, *id.code)
		}
	}
}

func TestIndexerFixtureConsistency(t *testing.T) {
	var cat catalogDoc
	readJSON(t, "reports/catalog.json", &cat)

	t.Run("heartbeat", func(t *testing.T) {
		for name, b := range fixtures(t, "indexer/heartbeat.v1/valid") {
			var hb struct {
				ChainID             uint64            `json:"chainId"`
				Vault               string            `json:"vault"`
				PlanKind            *string           `json:"planKind"`
				SettingsStatus      *string           `json:"settingsStatus"`
				SettingsInvalidCode *string           `json:"settingsInvalidCode"`
				SettingsHash        *string           `json:"settingsHash"`
				Reports             []json.RawMessage `json:"reports"`
				Liveness            *struct {
					Status, LastCheckAt, NextCheckAt *string
				} `json:"liveness"`
				LatestExecution *struct {
					GrantID string `json:"grantId"`
				} `json:"latestExecution"`
			}
			if err := json.Unmarshal(b, &hb); err != nil {
				t.Fatal(err)
			}
			checkIdentity(t, name, identity{kind: hb.PlanKind, status: hb.SettingsStatus, code: hb.SettingsInvalidCode,
				hasSettings: true, settingsSet: hb.SettingsHash != nil}, cat)
			var newest recordPayload
			for i, raw := range hb.Reports {
				where := fmt.Sprintf("%s reports[%d]", name, i)
				msg, p := checkRecord(t, where, raw)
				if !eq(msg.Vault, hb.Vault) {
					t.Errorf("%s: record vault %s, heartbeat vault %s", where, msg.Vault, hb.Vault)
				}
				if hb.PlanKind != nil && (*hb.PlanKind == "hosted") != isHouse(msg.Operator) {
					t.Errorf("%s: a %s plan's report names operator %s", where, *hb.PlanKind, msg.Operator)
				}
				if p.SchemaVersion == "2" {
					switch {
					case hb.SettingsHash != nil && (p.SettingsHash == nil || *p.SettingsHash != *hb.SettingsHash):
						t.Errorf("%s: payload settingsHash does not match the plan", where)
					case hb.SettingsHash == nil && p.Provider.Name != "external":
						t.Errorf("%s: a plan without settings has a non-external report", where)
					}
					if p.CheckedAt > newest.CheckedAt {
						newest = p
					}
				}
			}
			if hb.Liveness == nil {
				continue
			}
			if *hb.Liveness.Status == "first-check-pending" {
				if len(hb.Reports) != 0 || hb.Liveness.LastCheckAt != nil {
					t.Errorf("%s: first-check-pending with reports or a last check", name)
				}
				continue
			}
			if hb.Liveness.LastCheckAt == nil || *hb.Liveness.LastCheckAt != newest.CheckedAt ||
				hb.Liveness.NextCheckAt == nil || *hb.Liveness.NextCheckAt != newest.NextCheckAt {
				t.Errorf("%s: liveness times do not come from the newest report", name)
			}
		}
	})

	t.Run("activity", func(t *testing.T) {
		for name, b := range fixtures(t, "indexer/activity.v1/valid") {
			var doc struct {
				Items []map[string]json.RawMessage `json:"items"`
			}
			if err := json.Unmarshal(b, &doc); err != nil {
				t.Fatal(err)
			}
			str := func(it map[string]json.RawMessage, k string) string {
				var s string
				_ = json.Unmarshal(it[k], &s)
				return s
			}
			vault, last := "", ""
			for i, it := range doc.Items {
				where := fmt.Sprintf("%s items[%d]", name, i)
				at := str(it, "time")
				if str(it, "kind") == "checks" {
					at = str(it, "to")
				}
				if last != "" && at > last {
					t.Errorf("%s: items are not newest first", where)
				}
				last = at
				sameVault := func(msg report.ReportMessage) {
					if vault == "" {
						vault = msg.Vault
					} else if !eq(vault, msg.Vault) {
						t.Errorf("%s: records from two vaults", where)
					}
				}
				switch str(it, "kind") {
				case "hire":
					var h struct {
						PlanKind            *string `json:"planKind"`
						Farmhand            *string `json:"farmhand"`
						SettingsStatus      *string `json:"settingsStatus"`
						SettingsInvalidCode *string `json:"settingsInvalidCode"`
						SettingsHash        *string `json:"settingsHash"`
						Raw                 []struct {
							Event string
							Args  map[string]any
						} `json:"raw"`
					}
					b, _ := json.Marshal(it)
					if err := json.Unmarshal(b, &h); err != nil {
						t.Fatal(err)
					}
					checkIdentity(t, where, identity{kind: h.PlanKind, farmhand: h.Farmhand, status: h.SettingsStatus,
						code: h.SettingsInvalidCode, hasFarmhand: true, hasSettings: true, settingsSet: h.SettingsHash != nil}, cat)
					for _, ev := range h.Raw {
						if op, ok := ev.Args["operator"].(string); ok && ev.Event == "GrantCreated" &&
							h.PlanKind != nil && (*h.PlanKind == "hosted") != isHouse(op) {
							t.Errorf("%s: a %s hire creates a grant for operator %s", where, *h.PlanKind, op)
						}
					}
				case "checks":
					msg, p := checkRecord(t, where+" latest", it["latest"])
					sameVault(msg)
					if msg.GrantID != str(it, "grantId") || p.ReasonCode != str(it, "reasonCode") ||
						!strings.HasPrefix(str(it, "id"), "checks:"+msg.GrantID+":") || !strings.HasSuffix(str(it, "id"), "-"+msg.Sequence) {
						t.Errorf("%s: latest record grant, sequence, or reason differs from the item", where)
					}
					var state *string
					_ = json.Unmarshal(it["state"], &state)
					if p.SchemaVersion == "1" {
						if state != nil || msg.IssuedAt != str(it, "to") {
							t.Errorf("%s: a v1 run must have state null and end at the record's issuedAt", where)
						}
					} else if state == nil || p.State == nil || *state != *p.State || p.CheckedAt != str(it, "to") ||
						p.Coalesce.Count != str(it, "count") || p.Coalesce.SinceAt != str(it, "from") {
						t.Errorf("%s: state, to, count, or from differ from the latest hold.v2", where)
					}
				case "trade":
					var recs []json.RawMessage
					_ = json.Unmarshal(it["reports"], &recs)
					decisions := map[string]bool{}
					var contexts []recordPayload
					for j, raw := range recs {
						msg, p := checkRecord(t, fmt.Sprintf("%s reports[%d]", where, j), raw)
						sameVault(msg)
						if msg.GrantID != str(it, "grantId") {
							t.Errorf("%s: record grant %s, item grant %s", where, msg.GrantID, str(it, "grantId"))
						}
						switch msg.Kind {
						case report.KindDecision:
							decisions[msg.Sequence] = true
							if !eq(p.AssetIn, str(it, "tokenIn")) || !eq(p.AssetOut, str(it, "tokenOut")) ||
								p.AmountIn != str(it, "amountIn") || p.MinAmountOut != str(it, "minAmountOut") {
								t.Errorf("%s: decision tokens or amounts differ from the trade", where)
							}
						case report.KindExecutionContext:
							contexts = append(contexts, p)
							if p.TxHash != str(it, "txHash") {
								t.Errorf("%s: execution-context names tx %s, trade is %s", where, p.TxHash, str(it, "txHash"))
							}
						default:
							t.Errorf("%s: a trade carries a %s record", where, msg.Kind)
						}
					}
					for _, c := range contexts {
						if len(decisions) > 0 && !decisions[c.DecisionSequence] {
							t.Errorf("%s: execution-context decisionSequence %s matches no decision here", where, c.DecisionSequence)
						}
					}
				}
			}
		}
	})

	t.Run("summary", func(t *testing.T) {
		for name, b := range fixtures(t, "indexer/summary.v1/valid") {
			checkSummary(t, name, b, cat)
		}
	})
}

func bigOf(t *testing.T, s *string) *big.Int {
	t.Helper()
	if s == nil {
		return nil
	}
	v, ok := new(big.Int).SetString(*s, 10)
	if !ok {
		t.Fatalf("not an integer: %q", *s)
	}
	return v
}

func pow10(n int) *big.Int { return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil) }

func sameInt(a *big.Int, b *string, t *testing.T) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return a.Cmp(bigOf(t, b)) == 0
}

type summaryDoc struct {
	Money struct {
		WorthToday       *string `json:"worthTodayUsdE6"`
		TotalDeposited   *string `json:"totalDepositedUsdE6"`
		TotalWithdrawn   *string `json:"totalWithdrawnUsdE6"`
		NetDeposited     *string `json:"netDepositedUsdE6"`
		GainLoss         *string `json:"gainLossUsdE6"`
		GainLossBps      *string `json:"gainLossBps"`
		HoldDepositsNow  *string `json:"holdDepositsNowUsdE6"`
		MarketMove       *string `json:"marketMoveUsdE6"`
		PlanTradesEffect *string `json:"planTradesEffectUsdE6"`
		ByToken          []struct {
			Token           string  `json:"token"`
			DepositedRaw    *string `json:"depositedRaw"`
			WithdrawnRaw    *string `json:"withdrawnRaw"`
			Decimals        int     `json:"decimals"`
			BalanceNowRaw   *string `json:"balanceNowRaw"`
			PriceE8         *string `json:"priceE8"`
			WorthTodayUsdE6 *string `json:"worthTodayUsdE6"`
			PriceStatus     string  `json:"priceStatus"`
		} `json:"byToken"`
		Pricing struct {
			Partial        bool     `json:"partial"`
			PartialReasons []string `json:"partialReasons"`
		} `json:"pricing"`
	} `json:"money"`
	PreviousPlans []struct {
		Kind           *string `json:"kind"`
		Farmhand       *string `json:"farmhand"`
		SettingsStatus *string `json:"settingsStatus"`
	} `json:"previousPlans"`
	Overlap *struct {
		Plans []struct {
			Kind           *string `json:"kind"`
			Farmhand       *string `json:"farmhand"`
			SettingsStatus *string `json:"settingsStatus"`
			Operator       string  `json:"operator"`
		} `json:"plans"`
	} `json:"overlap"`
	Plan *struct {
		Kind                string
		Operator            string
		Farmhand            *string
		SettingsStatus      *string `json:"settingsStatus"`
		SettingsInvalidCode *string `json:"settingsInvalidCode"`
		Settings            *struct {
			Exit *struct {
				Mode  string
				UpPct int
			}
		}
		State     string
		Activity  *string
		EndReason *string
		Liveness  struct{ Status string }
		Latest    *struct {
			GrantID    string
			ReasonCode string
		}
		Grants []struct {
			GrantID string
			Role    string
			Revoked bool
		}
		Assets []struct {
			Asset struct {
				Address  string
				Decimals int
			}
			Stable struct{ Address string }
			Book   *struct {
				Cost, Realized                                       *string
				Units, Bought, Sold, VaultHoldsRaw, BasisE8, ValueE8 *string
				AvgCostE8, UpBps                                     *string
				Oversell                                             bool
			}
			TakeProfit *struct {
				UpPct     int
				TargetBps string
				Finished  bool
			}
			Price *struct{ AssetE8 *string }
		}
	}
}

func checkSummary(t *testing.T, name string, b []byte, cat catalogDoc) {
	t.Helper()
	var d summaryDoc
	if err := json.Unmarshal(b, &d); err != nil {
		t.Fatal(err)
	}
	m := d.Money
	sum := new(big.Int)
	missing := false
	for i, tk := range m.ByToken {
		worth := tk.WorthTodayUsdE6
		if tk.PriceE8 == nil {
			missing = true
			if worth != nil || tk.PriceStatus != "missing" {
				t.Errorf("%s byToken[%d]: unpriced token with a worth or status %s", name, i, tk.PriceStatus)
			}
			continue
		}
		want := new(big.Int).Div(new(big.Int).Mul(bigOf(t, tk.BalanceNowRaw), bigOf(t, tk.PriceE8)), pow10(tk.Decimals+2))
		if !sameInt(want, worth, t) {
			t.Errorf("%s byToken[%d]: worth %v, balance x price gives %v", name, i, *worth, want)
		}
		sum.Add(sum, want)
	}
	net := new(big.Int).Sub(bigOf(t, m.TotalDeposited), bigOf(t, m.TotalWithdrawn))
	gain := new(big.Int).Sub(sum, net)
	if !sameInt(sum, m.WorthToday, t) || !sameInt(net, m.NetDeposited, t) || !sameInt(gain, m.GainLoss, t) {
		t.Errorf("%s: worthToday, netDeposited, or gainLoss does not add up", name)
	}
	if net.Sign() > 0 {
		if !sameInt(new(big.Int).Quo(new(big.Int).Mul(gain, big.NewInt(10000)), net), m.GainLossBps, t) {
			t.Errorf("%s: gainLossBps is not gain x 10000 / net", name)
		}
	} else if m.GainLossBps != nil {
		t.Errorf("%s: gainLossBps set with no positive net deposit", name)
	}
	if hold := bigOf(t, m.HoldDepositsNow); hold != nil {
		if !sameInt(new(big.Int).Sub(hold, net), m.MarketMove, t) || !sameInt(new(big.Int).Sub(sum, hold), m.PlanTradesEffect, t) {
			t.Errorf("%s: marketMove or planTradesEffect does not add up", name)
		}
	} else if m.MarketMove != nil || m.PlanTradesEffect != nil {
		t.Errorf("%s: comparison set without holdDepositsNow", name)
	}
	if m.Pricing.Partial != (len(m.Pricing.PartialReasons) > 0) || (missing && !m.Pricing.Partial) {
		t.Errorf("%s: pricing.partial disagrees with the reasons or the unpriced tokens", name)
	}

	for i, pp := range d.PreviousPlans {
		checkIdentity(t, fmt.Sprintf("%s previousPlans[%d]", name, i), identity{kind: pp.Kind, farmhand: pp.Farmhand,
			status: pp.SettingsStatus, hasFarmhand: true}, cat)
	}
	if d.Overlap != nil {
		for i, op := range d.Overlap.Plans {
			where := fmt.Sprintf("%s overlap.plans[%d]", name, i)
			checkIdentity(t, where, identity{kind: op.Kind, farmhand: op.Farmhand, status: op.SettingsStatus, hasFarmhand: true}, cat)
			if op.Kind != nil && (*op.Kind == "hosted") != isHouse(op.Operator) {
				t.Errorf("%s: a %s plan has operator %s", where, *op.Kind, op.Operator)
			}
		}
	}
	// Replay: each balance is deposits - withdrawals plus the plan's trades, from its book. For the asset that is
	// bought - sold; for the stable it is -(cost - realized), the stable paid for what the plan still holds less the
	// profit it took. The fixtures' previous plans never traded.
	for i, tk := range m.ByToken {
		want := new(big.Int).Sub(bigOf(t, tk.DepositedRaw), bigOf(t, tk.WithdrawnRaw))
		if d.Plan != nil {
			for _, a := range d.Plan.Assets {
				if a.Book == nil {
					continue
				}
				if eq(a.Asset.Address, tk.Token) {
					want.Add(want, new(big.Int).Sub(bigOf(t, a.Book.Bought), bigOf(t, a.Book.Sold)))
				}
				if eq(a.Stable.Address, tk.Token) {
					want.Sub(want, new(big.Int).Sub(bigOf(t, a.Book.Cost), bigOf(t, a.Book.Realized)))
				}
			}
		}
		if !sameInt(want, tk.BalanceNowRaw, t) {
			t.Errorf("%s byToken[%d]: balance %s, cashflows and book replay to %v", name, i, *tk.BalanceNowRaw, want)
		}
	}
	p := d.Plan
	if p == nil {
		return
	}
	kind := p.Kind
	checkIdentity(t, name+" plan", identity{kind: &kind, farmhand: p.Farmhand, status: p.SettingsStatus, code: p.SettingsInvalidCode,
		hasFarmhand: true, hasSettings: true, settingsSet: p.Settings != nil}, cat)
	if (p.Kind == "hosted") != isHouse(p.Operator) {
		t.Errorf("%s: a %s plan has operator %s", name, p.Kind, p.Operator)
	}
	if p.State == "starting" {
		if p.Latest != nil || p.Liveness.Status != "first-check-pending" {
			t.Errorf("%s: starting plan with a latest report or liveness %s", name, p.Liveness.Status)
		}
	} else {
		if p.Latest == nil || p.Liveness.Status == "first-check-pending" {
			t.Fatalf("%s: %s plan without a latest report", name, p.State)
		}
		found := false
		for _, g := range p.Grants {
			found = found || g.GrantID == p.Latest.GrantID
		}
		if !found {
			t.Errorf("%s: latest grant %s is not a plan grant", name, p.Latest.GrantID)
		}
		code := p.Latest.ReasonCode
		if p.Farmhand != nil {
			if _, ok := cat.lookup(*p.Farmhand, code); !ok {
				t.Errorf("%s: latest code %s is not in the catalog for %s", name, code, *p.Farmhand)
			}
		} else if _, ok := cat.Shared[code]; !ok && (p.Kind == "hosted" || !strings.HasPrefix(code, "x-")) {
			t.Errorf("%s: latest code %s needs a shared entry, or an x- code for BYO", name, code)
		}
		if p.State == "parked" && code != "parked" && code != "parked-holding" && code != "park-exit" {
			t.Errorf("%s: parked with latest code %s", name, code)
		}
	}
	allRevoked, buyLive, sellLive := true, false, false
	for _, g := range p.Grants {
		allRevoked = allRevoked && g.Revoked
		buyLive = buyLive || (g.Role == "buy" && !g.Revoked)
		sellLive = sellLive || (g.Role == "sell" && !g.Revoked)
	}
	if p.EndReason != nil {
		switch *p.EndReason {
		case "stopped":
			if !allRevoked {
				t.Errorf("%s: stopped with a live grant", name)
			}
		case "took-profit":
			if p.Latest.ReasonCode != "finished-took-profit" {
				t.Errorf("%s: took-profit with latest code %s", name, p.Latest.ReasonCode)
			}
			for i, a := range p.Assets {
				if a.TakeProfit == nil || !a.TakeProfit.Finished {
					t.Errorf("%s assets[%d]: took-profit but takeProfit.finished is not true", name, i)
				}
			}
		}
	}
	if p.State == "running" && p.Activity != nil {
		if (*p.Activity == "sell-only") != (!buyLive && sellLive) {
			t.Errorf("%s: activity %s with buy live %v and sell live %v", name, *p.Activity, buyLive, sellLive)
		}
	}
	var exit *struct {
		Mode  string
		UpPct int
	}
	if p.Settings != nil {
		exit = p.Settings.Exit
	}
	for i, a := range p.Assets {
		where := fmt.Sprintf("%s assets[%d]", name, i)
		tp := exit != nil && exit.Mode == "takeProfit"
		if (a.TakeProfit != nil) != tp {
			t.Errorf("%s: takeProfit present %v, exit takeProfit %v", where, a.TakeProfit != nil, tp)
		}
		if a.TakeProfit != nil && (a.TakeProfit.UpPct != exit.UpPct || a.TakeProfit.TargetBps != fmt.Sprint(exit.UpPct*100)) {
			t.Errorf("%s: takeProfit upPct or targetBps differs from the exit", where)
		}
		bk := a.Book
		if bk == nil {
			continue
		}
		units := bigOf(t, bk.Units)
		if bk.Oversell {
			if bk.AvgCostE8 != nil {
				t.Errorf("%s: oversell with an average cost", where)
			}
			continue
		}
		if !sameInt(new(big.Int).Sub(bigOf(t, bk.Bought), bigOf(t, bk.Sold)), bk.Units, t) || !sameInt(units, bk.VaultHoldsRaw, t) {
			t.Errorf("%s: units is not bought - sold or differs from vaultHoldsRaw", where)
		}
		if a.Price == nil {
			continue
		}
		value := new(big.Int).Div(new(big.Int).Mul(units, bigOf(t, a.Price.AssetE8)), pow10(a.Asset.Decimals))
		basis := bigOf(t, bk.BasisE8)
		if !sameInt(value, bk.ValueE8, t) {
			t.Errorf("%s: valueE8 is not units x price", where)
		}
		if units.Sign() > 0 && !sameInt(new(big.Int).Div(new(big.Int).Mul(basis, pow10(a.Asset.Decimals)), units), bk.AvgCostE8, t) {
			t.Errorf("%s: avgCostE8 is not basis / units", where)
		}
		if basis.Sign() > 0 && !sameInt(new(big.Int).Quo(new(big.Int).Mul(new(big.Int).Sub(value, basis), big.NewInt(10000)), basis), bk.UpBps, t) {
			t.Errorf("%s: upBps is not (value - basis) x 10000 / basis", where)
		}
	}
}
