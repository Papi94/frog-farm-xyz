package report

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// holdV2OK is a minimal hold.v2 from a hosted Trench Digger (provider rules).
const holdV2OK = `{"schemaVersion":"2","strategy":{"name":"trench-digger","version":"2.0.0","rulebook":"trench-digger-2.0.0"},` +
	`"provider":{"name":"rules"},"settingsHash":"0x5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c",` +
	`"dryRun":false,"state":"waiting","reasonCode":"no-dip",` +
	`"reasons":[{"code":"no-dip","fields":[{"key":"need","kind":"bps","value":"300"},{"key":"asset","kind":"symbol","value":"WBTC"},` +
	`{"key":"depth","kind":"bps","value":"110"}]}],` +
	`"watch":[{"code":"watch-dip","fields":[{"key":"price","kind":"price-e8","value":"9029000000000"},` +
	`{"key":"amount","kind":"amount","value":"50000000","decimals":6,"symbol":"USDC"}]}],` +
	`"checkedAt":"1796388600","nextCheckAt":"1796388900","coalesce":{"count":"6","sinceAt":"1796387100"},` +
	`"checks":[{"name":"price-fresh","ok":true}]}`

// externalV2OK is a minimal hold.v2 from a bring-your-own agent.
const externalV2OK = `{"schemaVersion":"2","strategy":{"name":"my-dip-agent","version":"0.1.0"},"provider":{"name":"external"},` +
	`"dryRun":true,"state":"waiting","reasonCode":"x-rsi-high",` +
	`"reasons":[{"code":"x-rsi-high","fields":[{"key":"rsi","kind":"bps","value":"7100"}]},` +
	`{"code":"byo-waiting-signal","fields":[{"key":"asset","kind":"symbol","value":"WBTC"}]}],` +
	`"watch":[],"checkedAt":"1796388600","nextCheckAt":"1796390400","coalesce":{"count":"1","sinceAt":"1796388600"},"checks":[]}`

const execV2OK = `{"schemaVersion":"2","txHash":"0x1111111111111111111111111111111111111111111111111111111111111111","decisionSequence":"4"}`

func TestValidatePayloadV2(t *testing.T) {
	for name, c := range map[string]struct{ kind, payload string }{
		"hosted hold":                {KindHold, holdV2OK},
		"external hold":              {KindHold, externalV2OK},
		"execution context":          {KindExecutionContext, execV2OK},
		"v1 hold still accepted":     {KindHold, holdOK},
		"external without catalog":   {KindHold, strings.Replace(externalV2OK, `"byo-waiting-signal"`, `"x-waiting"`, 1)},
		"shared code from strategy":  {KindHold, strings.Replace(holdV2OK, `"watch-dip"`, `"watch-news"`, 1)},
		"field kinds":                {KindHold, strings.Replace(holdV2OK, `{"key":"depth","kind":"bps","value":"110"}`, `{"key":"depth","kind":"prob","value":"10000"},{"key":"n","kind":"count","value":"0"},{"key":"w","kind":"name","value":"drop-24h"},{"key":"p","kind":"price-e8","value":"-1"}`, 1)},
		"decimals 1.0 is an integer": {KindHold, strings.Replace(holdV2OK, `"decimals":6`, `"decimals":6.0`, 1)},
		"execution with settings":    {KindExecutionContext, strings.Replace(execV2OK, `"4"}`, `"4","settingsHash":"0x5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c"}`, 1)},
	} {
		if err := ValidatePayload(c.kind, []byte(c.payload)); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}

	cases := map[string]struct{ kind, payload, code string }{
		// The acceptance case: an x- code from a provider other than external.
		"x- reason from rules":       {KindHold, strings.Replace(holdV2OK, `"watch-dip"`, `"x-watch-dip"`, 1), CodePayloadInvalid},
		"x- reasonCode from rules":   {KindHold, strings.ReplaceAll(holdV2OK, `"no-dip"`, `"x-no-dip"`), CodePayloadInvalid},
		"x- code from jev":           {KindHold, strings.Replace(strings.Replace(holdV2OK, `"rules"`, `"jev"`, 1), `"watch-dip"`, `"x-watch"`, 1), CodePayloadInvalid},
		"code not in catalog":        {KindHold, strings.ReplaceAll(holdV2OK, `"no-dip"`, `"no-dips"`), CodePayloadInvalid},
		"other strategy's code":      {KindHold, strings.ReplaceAll(holdV2OK, `"no-dip"`, `"in-cash"`), CodePayloadInvalid},
		"plan line as reason":        {KindHold, strings.ReplaceAll(holdV2OK, `"no-dip"`, `"plan-starting"`), CodePayloadInvalid},
		"external standard unknown":  {KindHold, strings.Replace(externalV2OK, `"byo-waiting-signal"`, `"waiting-signal"`, 1), CodePayloadInvalid},
		"reasonCode mismatch":        {KindHold, strings.Replace(holdV2OK, `"reasonCode":"no-dip"`, `"reasonCode":"cooldown"`, 1), CodePayloadInvalid},
		"duplicate field key":        {KindHold, strings.Replace(holdV2OK, `"key":"depth"`, `"key":"need"`, 1), CodePayloadInvalid},
		"duplicate watch field key":  {KindHold, strings.Replace(holdV2OK, `"key":"price"`, `"key":"amount"`, 1), CodePayloadInvalid},
		"rules without settingsHash": {KindHold, strings.Replace(holdV2OK, `"settingsHash":"0x5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c",`, ``, 1), CodePayloadInvalid},
		"unknown provider":           {KindHold, strings.Replace(holdV2OK, `"rules"`, `"stock"`, 1), CodePayloadInvalid},
		"provider answer":            {KindHold, strings.Replace(holdV2OK, `{"name":"rules"}`, `{"name":"rules","answer":{"choice":"hold","confidence":1}}`, 1), CodePayloadInvalid},
		"summary free text":          {KindHold, strings.Replace(holdV2OK, `"dryRun"`, `"summary":"held","dryRun"`, 1), CodePayloadInvalid},
		"no reasons":                 {KindHold, strings.Replace(holdV2OK, `"reasons":[{"code":"no-dip","fields":[{"key":"need","kind":"bps","value":"300"},{"key":"asset","kind":"symbol","value":"WBTC"},{"key":"depth","kind":"bps","value":"110"}]}]`, `"reasons":[]`, 1), CodePayloadInvalid},
		"fields null":                {KindHold, strings.Replace(holdV2OK, `"reasons":[{"code":"no-dip","fields":[{"key":"need","kind":"bps","value":"300"},{"key":"asset","kind":"symbol","value":"WBTC"},{"key":"depth","kind":"bps","value":"110"}]}]`, `"reasons":[{"code":"no-dip","fields":null}]`, 1), CodePayloadInvalid},
		"fields missing":             {KindHold, strings.Replace(holdV2OK, `"reasons":[{"code":"no-dip","fields":[{"key":"need","kind":"bps","value":"300"},{"key":"asset","kind":"symbol","value":"WBTC"},{"key":"depth","kind":"bps","value":"110"}]}]`, `"reasons":[{"code":"no-dip"}]`, 1), CodePayloadInvalid},
		"amount without symbol":      {KindHold, strings.Replace(holdV2OK, `,"symbol":"USDC"`, ``, 1), CodePayloadInvalid},
		"decimals on bps":            {KindHold, strings.Replace(holdV2OK, `"value":"300"}`, `"value":"300","decimals":2}`, 1), CodePayloadInvalid},
		"decimals 37":                {KindHold, strings.Replace(holdV2OK, `"decimals":6`, `"decimals":37`, 1), CodePayloadInvalid},
		"decimals fraction":          {KindHold, strings.Replace(holdV2OK, `"decimals":6`, `"decimals":6.5`, 1), CodePayloadInvalid},
		"negative count":             {KindHold, strings.Replace(holdV2OK, `"value":"300"}`, `"value":"300"},{"key":"n","kind":"count","value":"-1"}`, 1), CodePayloadInvalid},
		"prob above 10000":           {KindHold, strings.Replace(holdV2OK, `"value":"300"}`, `"value":"300"},{"key":"p","kind":"prob","value":"10001"}`, 1), CodePayloadInvalid},
		"name with uppercase":        {KindHold, strings.Replace(holdV2OK, `"value":"300"}`, `"value":"300"},{"key":"w","kind":"name","value":"Drop"}`, 1), CodePayloadInvalid},
		"text kind":                  {KindHold, strings.Replace(holdV2OK, `"kind":"symbol"`, `"kind":"text"`, 1), CodePayloadInvalid},
		"numeric value":              {KindHold, strings.Replace(holdV2OK, `"value":"300"`, `"value":300`, 1), CodePayloadInvalid},
		"checkedAt integer":          {KindHold, strings.Replace(holdV2OK, `"checkedAt":"1796388600"`, `"checkedAt":1796388600`, 1), CodePayloadInvalid},
		"state buying in hold":       {KindHold, strings.Replace(holdV2OK, `"waiting"`, `"buying"`, 1), CodePayloadInvalid},
		"x- check name":              {KindHold, strings.Replace(externalV2OK, `"checks":[]`, `"checks":[{"name":"x-mine","ok":true}]`, 1), CodePayloadInvalid},
		"execution note":             {KindExecutionContext, strings.Replace(execV2OK, `"4"}`, `"4","note":"sent"}`, 1), CodePayloadInvalid},
		"v2 hold as decision":        {KindDecision, holdV2OK, CodePayloadInvalid},
		"version 3":                  {KindHold, strings.Replace(holdV2OK, `"schemaVersion":"2"`, `"schemaVersion":"3"`, 1), CodePayloadInvalid},
		"version as number":          {KindHold, strings.Replace(holdV2OK, `"schemaVersion":"2"`, `"schemaVersion":2`, 1), CodePayloadInvalid},
		"version missing":            {KindHold, strings.Replace(holdV2OK, `"schemaVersion":"2",`, ``, 1), CodePayloadInvalid},
		"version differently cased":  {KindHold, strings.Replace(holdV2OK, `"schemaVersion"`, `"SchemaVersion"`, 1), CodePayloadInvalid},
		"v1 member in v2":            {KindHold, strings.Replace(holdV2OK, `"dryRun"`, `"rateLimitedUntil":1796388900,"dryRun"`, 1), CodePayloadInvalid},
		"unknown kind":               {"guard", holdV2OK, CodeMalformed},
	}
	for name, c := range cases {
		err := ValidatePayload(c.kind, []byte(c.payload))
		if CodeOf(err) != c.code {
			t.Errorf("%s: got %v, want %s", name, err, c.code)
		}
		if err != nil && (strings.Contains(err.Error(), "x-watch") || strings.Contains(err.Error(), "no-dips")) {
			t.Errorf("%s: the error quotes the payload: %v", name, err)
		}
	}
}

func TestPayloadVersion(t *testing.T) {
	for payload, want := range map[string]string{holdOK: PayloadV1, holdV2OK: PayloadV2, execV2OK: PayloadV2} {
		if got, err := PayloadVersion([]byte(payload)); err != nil || got != want {
			t.Errorf("PayloadVersion = %q, %v; want %q", got, err, want)
		}
	}
	for _, p := range []string{`{}`, `[]`, `{"schemaVersion":1}`, `{"schemaVersion":"v2"}`, `{"schemaVersion":null}`} {
		if _, err := PayloadVersion([]byte(p)); CodeOf(err) != CodePayloadInvalid {
			t.Errorf("%s: %v", p, err)
		}
	}
	// v1 payloads have no v2 rules, and execution-context.v2 has no reasons.
	if err := CheckPayloadRules(KindHold, []byte(holdOK)); err != nil {
		t.Error(err)
	}
	if err := CheckPayloadRules(KindExecutionContext, []byte(execV2OK)); err != nil {
		t.Error(err)
	}
}

func TestProvidersV2(t *testing.T) {
	var doc struct {
		Defs struct {
			Provider struct {
				Properties struct {
					Name struct {
						Enum []string `json:"enum"`
					} `json:"name"`
				} `json:"properties"`
			} `json:"provider"`
			Field struct {
				Properties struct {
					Kind struct {
						Enum []string `json:"enum"`
					} `json:"kind"`
				} `json:"properties"`
			} `json:"field"`
		} `json:"$defs"`
	}
	b, err := os.ReadFile(reportsDir + "/payloads/hold.v2.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	if got, want := strings.Join(ProvidersV2(), ","), strings.Join(doc.Defs.Provider.Properties.Name.Enum, ","); got != want {
		t.Errorf("ProvidersV2 = %s, schema enum %s", got, want)
	}
	if len(fieldValueRe) != len(doc.Defs.Field.Properties.Kind.Enum) {
		t.Errorf("field kinds: Go has %d, schema %d", len(fieldValueRe), len(doc.Defs.Field.Properties.Kind.Enum))
	}
	for _, k := range doc.Defs.Field.Properties.Kind.Enum {
		if fieldValueRe[k] == nil {
			t.Errorf("field kind %s has no value pattern", k)
		}
	}
	if !IsCodeV2("x-rsi-high") || !IsCodeV2("no-dip") || IsCodeV2("x-") || IsCodeV2("x-"+strings.Repeat("a", 47)) || IsCodeV2("X-a") {
		t.Error("IsCodeV2")
	}
	if !IsCustomCode("x-a") || IsCustomCode("xa") || IsCustomCode("box-x") {
		t.Error("IsCustomCode")
	}
}

func TestEmbeddedCatalogMatchesSpec(t *testing.T) {
	spec, err := os.ReadFile(reportsDir + "/catalog.json")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(spec, catalogJSON) {
		t.Fatal("internal/report/catalog.json differs from schemas/reports/catalog.json; from backend/, run: " +
			"cp ../schemas/reports/catalog.json internal/report/catalog.json")
	}
	if !CatalogHas("trench-digger", "no-dip") || !CatalogHas("weathervane", "in-cash") || !CatalogHas("my-agent", "byo-practice") {
		t.Error("CatalogHas misses a catalog code")
	}
	if CatalogHas("trench-digger", "in-cash") || CatalogHas("my-agent", "no-dip") || CatalogHas("trench-digger", "plan-starting") ||
		CatalogHas("weathervane", "x-custom") {
		t.Error("CatalogHas accepts a code outside the strategy's lookup")
	}
	if _, err := parseCatalog([]byte(`{"shared":{}}`)); err == nil {
		t.Error("an empty catalog parsed")
	}
}

// Payload size. A payload is legal only up to MaxPayloadBytes, and the v2 schemas alone allow far more: 8 reasons
// and 3 watch entries of 8 maximum-width fields each, plus 48 checks, come to about 21 KB. The catalog bounds what a
// hosted Farmhand reports (each standard code has fixed field keys and kinds), so the test below builds the largest
// payload a hosted Farmhand can sign from the catalog itself and requires it to fit. x- codes from external agents
// are bounded only by MaxPayloadBytes, which the signer and the indexer both enforce (TestOversizePayloadRejected).

// maxHostedChecks bounds the checks a hosted report carries: internal/policy and the SDK runner name at most 21 today.
const maxHostedChecks = 24

type catalogEntryDoc struct {
	Group  string `json:"group"`
	Fields []struct {
		Key  string `json:"key"`
		Kind string `json:"kind"`
	} `json:"fields"`
}

// maxField returns a field of the given key and kind with the widest legal value.
func maxField(key, kind string) map[string]any {
	values := map[string]string{
		FieldBps: "-" + strings.Repeat("9", 19), FieldPriceE8: "-" + strings.Repeat("9", 19),
		FieldCount: strings.Repeat("9", 19), FieldSeconds: strings.Repeat("9", 19), FieldTime: strings.Repeat("9", 19),
		FieldProb: "10000", FieldSymbol: strings.Repeat("S", 16), FieldName: strings.Repeat("n", 32),
		FieldAmount: strings.Repeat("9", 78),
	}
	f := map[string]any{"key": key, "kind": kind, "value": values[kind]}
	if kind == FieldAmount {
		f["decimals"] = maxDecimals
		f["symbol"] = strings.Repeat("S", 16)
	}
	return f
}

func compactSize(t *testing.T, v any) int {
	t.Helper()
	return len(marshalCompact(t, v))
}

// largestReasons returns the catalog entry for strategy (its own codes and the shared ones) whose reason, with every
// field at its widest, is largest, overall and in the watch group.
func largestReasons(t *testing.T, strategy string, shared, own map[string]catalogEntryDoc) (reason, watch map[string]any) {
	t.Helper()
	build := func(code string, e catalogEntryDoc) map[string]any {
		fields := []any{}
		for _, f := range e.Fields {
			fields = append(fields, maxField(f.Key, f.Kind))
		}
		return map[string]any{"code": code, "fields": fields}
	}
	for _, scope := range []map[string]catalogEntryDoc{shared, own} {
		for code, e := range scope {
			r := build(code, e)
			if reason == nil || compactSize(t, r) > compactSize(t, reason) {
				reason = r
			}
			if e.Group == "watch" && (watch == nil || compactSize(t, r) > compactSize(t, watch)) {
				watch = r
			}
		}
	}
	if reason == nil || watch == nil {
		t.Fatalf("%s: no catalog reason or watch entry", strategy)
	}
	return reason, watch
}

func repeat(v any, n int) []any {
	out := make([]any, n)
	for i := range out {
		out[i] = v
	}
	return out
}

func maxHostedPayloads(t *testing.T) map[string][]byte {
	t.Helper()
	var doc struct {
		Shared     map[string]catalogEntryDoc            `json:"shared"`
		Strategies map[string]map[string]catalogEntryDoc `json:"strategies"`
	}
	if err := json.Unmarshal(catalogJSON, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Strategies) == 0 {
		t.Fatal("the catalog has no strategies")
	}
	hash := "0x" + strings.Repeat("a", 64)
	maxTime, maxUint := strings.Repeat("9", 13), strings.Repeat("9", 78)
	out := map[string][]byte{}
	for name, own := range doc.Strategies {
		reason, watch := largestReasons(t, name, doc.Shared, own)
		checks := repeat(map[string]any{"name": strings.Repeat("c", maxCodeLen), "ok": false}, maxHostedChecks)
		common := map[string]any{
			"schemaVersion": PayloadV2,
			"strategy": map[string]any{"name": name, "version": strings.Repeat("1", maxVersionLen),
				"rulebook": strings.Repeat("r", maxNameLen)},
			"provider":     map[string]any{"name": ProviderOpenRouter, "model": strings.Repeat("m", maxNameLen)},
			"settingsHash": hash,
			"dryRun":       false,
			"reasons":      repeat(reason, MaxReasons),
			"watch":        repeat(watch, MaxWatch),
			"position":     map[string]any{"asset": "0x" + strings.Repeat("a", 40), "fills": strings.Repeat("9", 19), "fingerprint": hash},
			"checkedAt":    maxTime,
			"nextCheckAt":  maxTime,
			"checks":       checks,
		}
		hold := map[string]any{"state": "finished", "reasonCode": reason["code"],
			"coalesce": map[string]any{"count": strings.Repeat("9", 10), "sinceAt": maxTime}}
		decision := map[string]any{"state": "selling", "assetIn": "0x" + strings.Repeat("b", 40), "assetOut": "0x" + strings.Repeat("c", 40),
			"amountIn": maxUint, "minAmountOut": maxUint, "routeHash": hash, "routeSource": "uniswap-api", "quotedAmountOut": maxUint,
			"deadline": int64(maxUnixTime), "expiresAt": int64(maxUnixTime),
			"simulation": map[string]any{"ok": false, "amountOut": maxUint, "errorCode": strings.Repeat("e", maxCodeLen),
				"rateLimitedUntil": int64(maxUnixTime)}}
		for kind, extra := range map[string]map[string]any{KindHold: hold, KindDecision: decision} {
			p := map[string]any{}
			for k, v := range common {
				p[k] = v
			}
			for k, v := range extra {
				p[k] = v
			}
			out[name+"/"+kind] = marshalCompact(t, p)
		}
	}
	return out
}

// TestLargestHostedPayloadFits signs the largest hosted hold.v2 and decision.v2 the catalog allows for each strategy
// and checks that the payload fits MaxPayloadBytes and its ingest request fits MaxRequestBytes.
func TestLargestHostedPayloadFits(t *testing.T) {
	reporterKey := devKey(t, 2)
	r := Report{
		Vault: common.HexToAddress("0x5FbDB2315678afecb367f032d93F642f64180aa3"), GrantID: maxUint256,
		Operator: crypto.PubkeyToAddress(devKey(t, 1).PublicKey), Reporter: crypto.PubkeyToAddress(reporterKey.PublicKey),
		Sequence: 1<<64 - 1, IssuedAt: 1<<64 - 1,
	}
	for name, payload := range maxHostedPayloads(t) {
		kind := name[strings.Index(name, "/")+1:]
		if err := ValidatePayload(kind, payload); err != nil {
			t.Fatalf("%s: the largest payload is not legal: %v", name, err)
		}
		if len(payload) > MaxPayloadBytes {
			t.Fatalf("%s: %d bytes, over the %d-byte cap", name, len(payload), MaxPayloadBytes)
		}
		rr := r
		rr.Kind = kind
		req, err := SignReport(4294967295, rr, payload, reporterKey)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		body := marshalCompact(t, req)
		if len(body) > MaxRequestBytes {
			t.Fatalf("%s: request of %d bytes, over the %d-byte ingest limit", name, len(body), MaxRequestBytes)
		}
		if _, err := req.Verify(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		t.Logf("%s: payload %d bytes, request %d bytes", name, len(payload), len(body))
	}
}

// TestOversizePayloadRejected builds a schema-valid external hold.v2 with every array full and every field at its
// widest. It is far over MaxPayloadBytes, so ValidatePayload and SignReport refuse it as payload-too-large.
func TestOversizePayloadRejected(t *testing.T) {
	fields := []any{}
	for i := 0; i < MaxReasonFields; i++ {
		fields = append(fields, maxField(strings.Repeat("k", 23)+string(rune('a'+i)), FieldAmount))
	}
	custom := map[string]any{"code": "x-" + strings.Repeat("c", maxCodeLen-2), "fields": fields}
	p := map[string]any{
		"schemaVersion": PayloadV2, "strategy": map[string]any{"name": "my-agent", "version": "1"},
		"provider": map[string]any{"name": ProviderExternal}, "dryRun": false, "state": "waiting",
		"reasonCode": custom["code"], "reasons": repeat(custom, MaxReasons), "watch": repeat(custom, MaxWatch),
		"checkedAt": "1", "nextCheckAt": "1", "coalesce": map[string]any{"count": "1", "sinceAt": "1"},
		"checks": repeat(map[string]any{"name": strings.Repeat("c", maxCodeLen), "ok": true}, maxChecks),
	}
	b := marshalCompact(t, p)
	if len(b) <= MaxPayloadBytes {
		t.Fatalf("%d bytes; the test needs an oversize payload", len(b))
	}
	if err := ValidatePayload(KindHold, b); CodeOf(err) != CodePayloadTooLarge {
		t.Errorf("ValidatePayload: %v", err)
	}
	key := devKey(t, 2)
	r := Report{Reporter: crypto.PubkeyToAddress(key.PublicKey), Kind: KindHold}
	if _, err := SignReport(8453, r, b, key); CodeOf(err) != CodePayloadTooLarge {
		t.Errorf("SignReport: %v", err)
	}
}
