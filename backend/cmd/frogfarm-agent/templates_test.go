package main

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/Papi94/frog-farm-xyz/backend/internal/agent"
	"github.com/Papi94/frog-farm-xyz/backend/internal/report"
)

// The BYO template agents in examples/byo-agents are host configs and prompts, not code. This smoke test needs no
// network and no keys. It checks that the configs start this binary key-free in practice mode with placeholders
// only, that the prompts carry the skill's never-do list, and that every reason code, field and example payload in
// the templates passes the report catalog and the v2 payload rules.

const (
	repoRoot     = "../../.."
	templatesDir = repoRoot + "/examples/byo-agents"
	skillDir     = repoRoot + "/apps/web/public/agents/v1/0.1.0"
)

type tmplCatalogEntry struct {
	Group  string `json:"group"`
	Fields []struct {
		Key  string `json:"key"`
		Kind string `json:"kind"`
	} `json:"fields"`
}

type tmplCatalog struct {
	Names      map[string]string                     `json:"names"`
	Shared     map[string]tmplCatalogEntry           `json:"shared"`
	Strategies map[string]map[string]json.RawMessage `json:"strategies"`
}

var (
	codeRe       = regexp.MustCompile(`^(x-)?[a-z][a-z0-9]*(-[a-z0-9]+)*$`)
	fieldKeyRe   = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9]{0,23}$`)
	fieldSpecRe  = regexp.MustCompile("^([a-zA-Z][a-zA-Z0-9]{0,23}):([a-z0-9-]+)(?:=([a-z0-9-]+))?$")
	backtickRe   = regexp.MustCompile("`([^`\n]+)`")
	fenceRe      = regexp.MustCompile("(?s)```json\n(.*?)```")
	toolishRe    = regexp.MustCompile(`^[a-z]+(_[a-z]+)+$`)
	strategyRe   = regexp.MustCompile("Name in reports: `([a-z0-9-]+)`")
	addressRe    = regexp.MustCompile(`0x[0-9a-fA-F]{40}`)
	hex64Re      = regexp.MustCompile(`[0-9a-fA-F]{64}`)
	ocPlaceRe    = regexp.MustCompile(`^\{env:[A-Z][A-Z0-9_]*\}$`)
	ccPlaceRe    = regexp.MustCompile(`^\$\{[A-Z][A-Z0-9_]*(:-)?\}$`)
	fieldKinds   = []string{"bps", "count", "seconds", "time", "price-e8", "amount", "symbol", "name", "prob"}
	sharedPrefix = []string{"byo-", "news-", "watch-"}
	// Backticked snake_case words in the templates that are not frogfarm tools.
	nonToolWords = []string{"market_chart"}
	keyEnvNames  = []string{"OPERATOR_KEY_FILE", "REPORTER_KEY_FILE", "OPERATOR_KEYSTORE_FILE", "OPERATOR_PASSWORD_FILE", "REPORTER_KEYSTORE_FILE", "REPORTER_PASSWORD_FILE"}
)

func loadTemplateCatalog(t *testing.T) tmplCatalog {
	t.Helper()
	b, err := os.ReadFile(repoRoot + "/schemas/reports/catalog.json")
	if err != nil {
		t.Fatal(err)
	}
	var c tmplCatalog
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func templateFiles(t *testing.T) map[string]string {
	t.Helper()
	files := map[string]string{}
	err := filepath.WalkDir(templatesDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(templatesDir, p)
		files[filepath.ToSlash(rel)] = string(b)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"README.md", "opencode/opencode.json", "opencode/AGENTS.md", "claude-code/.mcp.json",
		"claude-code/CLAUDE.md", "strategies/news-dip-buyer.md", "strategies/trend-follower.md", "strategies/dca-volatility.md"} {
		if _, ok := files[want]; !ok {
			t.Fatalf("missing %s", want)
		}
	}
	return files
}

func TestBYOTemplatesConfigs(t *testing.T) {
	files := templateFiles(t)

	var oc struct {
		Schema     string            `json:"$schema"`
		Permission map[string]string `json:"permission"`
		MCP        map[string]struct {
			Type        string            `json:"type"`
			Command     []string          `json:"command"`
			Environment map[string]string `json:"environment"`
		} `json:"mcp"`
	}
	if err := json.Unmarshal([]byte(files["opencode/opencode.json"]), &oc); err != nil {
		t.Fatalf("opencode.json: %v", err)
	}
	ff, ok := oc.MCP["frogfarm"]
	if !ok || ff.Type != "local" || len(ff.Command) < 2 {
		t.Fatalf("opencode.json: mcp.frogfarm must be a local server with a command")
	}
	if oc.Schema != "https://opencode.ai/config.json" {
		t.Errorf("opencode.json: $schema %q", oc.Schema)
	}
	if oc.Permission["edit"] != "deny" {
		t.Errorf("opencode.json: the agent must not edit files, permission.edit is %q", oc.Permission["edit"])
	}
	if ff.Command[0] != "{env:FROGFARM_AGENT_BIN}" {
		t.Errorf("opencode.json: command[0] must be the {env:FROGFARM_AGENT_BIN} placeholder, got %q", ff.Command[0])
	}
	checkEnv(t, "opencode.json", ff.Environment, ocPlaceRe)
	runTemplateArgs(t, "opencode.json", ff.Command[1:], ocPlaceRe)

	var cc struct {
		MCPServers map[string]struct {
			Command string            `json:"command"`
			Args    []string          `json:"args"`
			Env     map[string]string `json:"env"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal([]byte(files["claude-code/.mcp.json"]), &cc); err != nil {
		t.Fatalf(".mcp.json: %v", err)
	}
	srv, ok := cc.MCPServers["frogfarm"]
	if !ok {
		t.Fatal(".mcp.json: mcpServers.frogfarm missing")
	}
	if srv.Command != "${FROGFARM_AGENT_BIN}" {
		t.Errorf(".mcp.json: command must be the ${FROGFARM_AGENT_BIN} placeholder, got %q", srv.Command)
	}
	checkEnv(t, ".mcp.json", srv.Env, ccPlaceRe)
	runTemplateArgs(t, ".mcp.json", srv.Args, ccPlaceRe)

	// No real addresses, keys or local paths anywhere in the templates.
	for name, s := range files {
		for _, bad := range []string{"/Users/", "/home/", "/private/", "BEGIN ", "PRIVATE KEY"} {
			if strings.Contains(s, bad) {
				t.Errorf("%s contains %q", name, bad)
			}
		}
		if m := addressRe.FindString(s); m != "" {
			t.Errorf("%s contains an address %s", name, m)
		}
		if m := hex64Re.FindString(s); m != "" {
			t.Errorf("%s contains a 64-hex value", name)
		}
	}
}

// checkEnv allows only the key file variables, each set to a host placeholder.
func checkEnv(t *testing.T, name string, env map[string]string, place *regexp.Regexp) {
	t.Helper()
	for k, v := range env {
		if !slices.Contains(keyEnvNames, k) {
			t.Errorf("%s: unexpected env %s", name, k)
		}
		if !place.MatchString(v) {
			t.Errorf("%s: env %s must be a placeholder, got %q", name, k, v)
		}
	}
}

// runTemplateArgs starts this binary's real entry point with the template's arguments, the vault placeholder
// replaced by a test vault and every key variable empty, against the offline test chain and indexer. It must list
// every tool and report practice mode.
func runTemplateArgs(t *testing.T, name string, args []string, place *regexp.Regexp) {
	t.Helper()
	if len(args) == 0 || args[0] != "mcp" {
		t.Fatalf("%s: the server must run the mcp command, got %q", name, args)
	}
	if !slices.Contains(args, "--practice") {
		t.Errorf("%s: the template must start in practice mode with --practice", name)
	}
	argv := make([]string, len(args))
	for i, a := range args {
		if strings.HasPrefix(a, "--live") || strings.HasPrefix(a, "--practice=") || strings.HasPrefix(a, "--rpc") {
			t.Errorf("%s: flag %s is not allowed in a template", name, a)
		}
		argv[i] = a
		if i > 0 && args[i-1] == "--vault" {
			if !place.MatchString(a) {
				t.Errorf("%s: --vault must be a placeholder, got %q", name, a)
			}
			argv[i] = vaultHex
		} else if place.MatchString(a) {
			t.Errorf("%s: unexpected placeholder %s", name, a)
		}
	}
	h := newHarness(t)
	in := strings.Join([]string{
		`{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"0"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"vault_status","arguments":{}}}`,
	}, "\n") + "\n"
	if code := h.run(in, argv...); code != exitOK {
		t.Fatalf("%s: exit %d: %s", name, code, h.stderr.String())
	}
	var tools []string
	practice := false
	for _, line := range strings.Split(strings.TrimSpace(h.stdout.String()), "\n") {
		var resp struct {
			ID     int `json:"id"`
			Result struct {
				Tools []struct {
					Name string `json:"name"`
				} `json:"tools"`
				Structured struct {
					PracticeMode bool `json:"practiceMode"`
				} `json:"structuredContent"`
			} `json:"result"`
		}
		if err := json.Unmarshal([]byte(line), &resp); err != nil {
			t.Fatalf("%s: bad line %q", name, line)
		}
		switch resp.ID {
		case 1:
			for _, tl := range resp.Result.Tools {
				tools = append(tools, tl.Name)
			}
		case 2:
			practice = resp.Result.Structured.PracticeMode
		}
	}
	if !slices.Equal(tools, agent.ToolNames) {
		t.Errorf("%s: tools %v, want %v", name, tools, agent.ToolNames)
	}
	if !practice {
		t.Errorf("%s: vault_status did not report practiceMode true", name)
	}
}

func TestBYOTemplatesPrompts(t *testing.T) {
	files := templateFiles(t)
	nd, err := os.ReadFile(skillDir + "/references/never-do.md")
	if err != nil {
		t.Fatal(err)
	}
	var neverDo []string
	for _, l := range strings.Split(string(nd), "\n") {
		if strings.HasPrefix(l, "- Never") {
			neverDo = append(neverDo, l)
		}
	}
	if len(neverDo) == 0 {
		t.Fatal("never-do.md has no list")
	}
	if _, err := os.Stat(skillDir + "/SKILL.md"); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"opencode/AGENTS.md", "claude-code/CLAUDE.md", "README.md"} {
		lines := strings.Split(files[name], "\n")
		for _, want := range neverDo {
			if !slices.Contains(lines, want) {
				t.Errorf("%s: never-do line missing or changed: %s", name, want)
			}
		}
		if !strings.Contains(files[name], "/agents/v1/0.1.0/SKILL.md") {
			t.Errorf("%s does not point at the hosted skill", name)
		}
	}
	for _, name := range []string{"opencode/AGENTS.md", "claude-code/CLAUDE.md"} {
		for _, tool := range []string{"vault_status", "grant_limits", "quote_within_grant", "simulate_trade", "execute_trade", "sign_report", "submit_report"} {
			if !strings.Contains(files[name], "`"+tool+"`") {
				t.Errorf("%s: the loop does not name %s", name, tool)
			}
		}
	}
	for name, s := range files {
		if !strings.HasPrefix(name, "strategies/") {
			continue
		}
		for _, sec := range []string{"## Signal", "## Rules", "## Hold when", "## Reason codes"} {
			if !strings.Contains(s, "\n"+sec+"\n") {
				t.Errorf("%s: missing section %q", name, sec)
			}
		}
		if !strategyRe.MatchString(s) {
			t.Errorf("%s: missing \"Name in reports\"", name)
		}
	}
}

func TestBYOTemplatesReasonCodes(t *testing.T) {
	files := templateFiles(t)
	cat := loadTemplateCatalog(t)
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, name := range names {
		if !strings.HasSuffix(name, ".md") {
			continue
		}
		s := files[name]
		checkBackticks(t, name, s, cat)
		checkTables(t, name, s, cat)
		checkJSONBlocks(t, name, s, cat)
	}
}

// checkBackticks: every backticked shared-looking code other than the file's strategy name is in the catalog, and
// every backticked tool name exists.
func checkBackticks(t *testing.T, name, s string, cat tmplCatalog) {
	t.Helper()
	strategy := ""
	if sm := strategyRe.FindStringSubmatch(s); sm != nil {
		strategy = sm[1]
	}
	for _, m := range backtickRe.FindAllStringSubmatch(s, -1) {
		tok := m[1]
		if tok == strategy {
			continue
		}
		for _, p := range sharedPrefix {
			if strings.HasPrefix(tok, p) && codeRe.MatchString(tok) {
				if _, ok := cat.Shared[tok]; !ok {
					t.Errorf("%s: `%s` is not a shared catalog code", name, tok)
				}
			}
		}
		tool := strings.TrimPrefix(strings.TrimPrefix(tok, "mcp__frogfarm__"), "frogfarm_")
		if toolishRe.MatchString(tool) && !slices.Contains(nonToolWords, tool) && !slices.Contains(agent.ToolNames, tool) {
			t.Errorf("%s: `%s` is not a frogfarm-agent tool", name, tok)
		}
	}
}

func cells(row string) []string {
	row = strings.TrimSpace(row)
	row = strings.TrimPrefix(strings.TrimSuffix(row, "|"), "|")
	out := strings.Split(row, "|")
	for i := range out {
		out[i] = strings.TrimSpace(out[i])
	}
	return out
}

// checkTables validates every markdown table with a Code column: each backticked code, its group, and the fields
// listed as key:kind or key:name=value, which must equal the catalog's for shared codes.
func checkTables(t *testing.T, name, s string, cat tmplCatalog) {
	t.Helper()
	lines := strings.Split(s, "\n")
	for i := 0; i+1 < len(lines); i++ {
		if !strings.HasPrefix(lines[i], "|") || !strings.HasPrefix(lines[i+1], "|---") {
			continue
		}
		head := cells(lines[i])
		codeCol, groupCol, fieldsCol := slices.Index(head, "Code"), slices.Index(head, "Group"), slices.Index(head, "Fields")
		if codeCol < 0 {
			continue
		}
		for j := i + 2; j < len(lines) && strings.HasPrefix(lines[j], "|"); j++ {
			row := cells(lines[j])
			if len(row) != len(head) {
				t.Errorf("%s:%d: row has %d cells, header %d", name, j+1, len(row), len(head))
				continue
			}
			codes := backtickRe.FindAllStringSubmatch(row[codeCol], -1)
			if len(codes) == 0 {
				continue
			}
			group := "reason"
			if groupCol >= 0 {
				group = row[groupCol]
			}
			var fields []tmplField
			hasFields := fieldsCol >= 0
			if hasFields {
				for _, f := range backtickRe.FindAllStringSubmatch(row[fieldsCol], -1) {
					fm := fieldSpecRe.FindStringSubmatch(f[1])
					if fm == nil {
						continue
					}
					fields = append(fields, tmplField{Key: fm[1], Kind: fm[2], Value: fm[3]})
				}
				if len(fields) == 0 && !strings.HasPrefix(row[fieldsCol], "none") {
					t.Errorf("%s:%d: Fields must list key:kind or say none", name, j+1)
				}
			}
			for _, c := range codes {
				where := name + ":" + strconv.Itoa(j+1) + " " + c[1]
				if msg := checkReason(cat, c[1], group, fields, hasFields); msg != "" {
					t.Errorf("%s: %s", where, msg)
				}
			}
		}
	}
}

type tmplField struct {
	Key      string `json:"key"`
	Kind     string `json:"kind"`
	Value    string `json:"value"`
	Decimals *int   `json:"decimals"`
	Symbol   string `json:"symbol"`
}

type tmplReason struct {
	Code   string      `json:"code"`
	Fields []tmplField `json:"fields"`
}

// checkReason returns "" when the code is allowed in group with these fields, else why not. Shared codes need
// exactly the catalog's fields, and a name field needs a value from the catalog's names. Custom codes start with x-.
func checkReason(cat tmplCatalog, code, group string, fields []tmplField, checkFields bool) string {
	if group != "reason" && group != "watch" {
		return "group must be reason or watch, got " + group
	}
	if !codeRe.MatchString(code) || len(code) > 48 {
		return "not a valid reason code"
	}
	seen := map[string]bool{}
	for _, f := range fields {
		if !fieldKeyRe.MatchString(f.Key) || seen[f.Key] {
			return "bad or repeated field key " + f.Key
		}
		seen[f.Key] = true
		if !slices.Contains(fieldKinds, f.Kind) {
			return "unknown field kind " + f.Kind
		}
		if f.Kind == "name" && cat.Names[f.Value] == "" {
			return "name field " + f.Key + " needs a value from the catalog names, got " + f.Value
		}
	}
	if strings.HasPrefix(code, "x-") {
		return ""
	}
	e, ok := cat.Shared[code]
	if !ok {
		return "not a shared catalog code"
	}
	if e.Group != group {
		return "catalog group is " + e.Group + ", used as " + group
	}
	if !checkFields {
		return ""
	}
	var want, got []string
	for _, f := range e.Fields {
		want = append(want, f.Key+":"+f.Kind)
	}
	for _, f := range fields {
		got = append(got, f.Key+":"+f.Kind)
	}
	sort.Strings(want)
	sort.Strings(got)
	if !slices.Equal(want, got) {
		return "fields " + strings.Join(got, ",") + ", catalog wants " + strings.Join(want, ",")
	}
	return ""
}

// checkJSONBlocks parses every json fence. A block with reasonCode is a full hold payload and must pass
// report.ValidatePayload. Every block's reasons and watch items must pass checkReason, its strategy name must not
// be a built-in Farmhand, and its provider must be external.
func checkJSONBlocks(t *testing.T, name, s string, cat tmplCatalog) {
	t.Helper()
	for _, m := range fenceRe.FindAllStringSubmatch(s, -1) {
		raw := []byte(m[1])
		var p struct {
			ReasonCode *string `json:"reasonCode"`
			Strategy   *struct {
				Name string `json:"name"`
			} `json:"strategy"`
			Provider *struct {
				Name string `json:"name"`
			} `json:"provider"`
			Reasons []tmplReason `json:"reasons"`
			Watch   []tmplReason `json:"watch"`
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		if err := dec.Decode(&p); err != nil {
			t.Errorf("%s: json block does not parse: %v", name, err)
			continue
		}
		if p.ReasonCode != nil {
			if err := report.ValidatePayload(report.KindHold, raw); err != nil {
				t.Errorf("%s: example hold is invalid: %v", name, err)
			}
		}
		if p.Strategy != nil {
			if _, builtIn := cat.Strategies[p.Strategy.Name]; builtIn {
				t.Errorf("%s: strategy name %s belongs to a Farmhand", name, p.Strategy.Name)
			}
			if sm := strategyRe.FindStringSubmatch(s); sm != nil && sm[1] != p.Strategy.Name {
				t.Errorf("%s: example strategy %s, file says %s", name, p.Strategy.Name, sm[1])
			}
		}
		if p.Provider == nil || p.Provider.Name != "external" {
			t.Errorf("%s: example payload provider must be external", name)
		}
		for group, rs := range map[string][]tmplReason{"reason": p.Reasons, "watch": p.Watch} {
			for _, r := range rs {
				for _, f := range r.Fields {
					if f.Kind == "amount" && (f.Decimals == nil || f.Symbol == "") {
						t.Errorf("%s: %s amount field %s needs decimals and symbol", name, r.Code, f.Key)
					}
				}
				if msg := checkReason(cat, r.Code, group, r.Fields, true); msg != "" {
					t.Errorf("%s: %s: %s", name, r.Code, msg)
				}
			}
		}
	}
}
