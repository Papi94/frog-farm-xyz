package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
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
	addressRe    = regexp.MustCompile(`(?i)(0x)?\b[0-9a-f]{40}\b`)
	hex64Re      = regexp.MustCompile(`(?i)[0-9a-f]{64}`)
	tokenRe      = regexp.MustCompile(`(?i)\b(sk-[a-z0-9_-]{20,}|xprv[a-z0-9]{20,}|gh[pousr]_[a-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9a-z_-]{30,})`)
	ocPlaceRe    = regexp.MustCompile(`^\{env:[A-Z][A-Z0-9_]*\}$`)
	ccPlaceRe    = regexp.MustCompile(`^\$\{[A-Z][A-Z0-9_]*(:-)?\}$`)
	fieldKinds   = []string{"bps", "count", "seconds", "time", "price-e8", "amount", "symbol", "name", "prob"}
	sharedPrefix = []string{"byo-", "news-", "watch-"}
	// Backticked snake_case words in the templates that are not frogfarm tools.
	nonToolWords = []string{"market_chart"}
	localFiles   = []string{"STRATEGY.md", "SHA256SUMS", "manifest.json", "published.sha256", "pinned.sha256"}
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
		if err != nil {
			return err
		}
		// skill/, STRATEGY.md and the README setup's downloads are the user's local files, ignored by git.
		if d.IsDir() && d.Name() == "skill" {
			return filepath.SkipDir
		}
		if d.IsDir() || slices.Contains(localFiles, d.Name()) {
			return nil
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
	for _, want := range []string{"README.md", "opencode/opencode.json", "opencode/AGENTS.md", "opencode/skill.sha256",
		"claude-code/.mcp.json", "claude-code/.claude/settings.json", "claude-code/CLAUDE.md", "claude-code/skill.sha256",
		"strategies/news-dip-buyer.md", "strategies/trend-follower.md", "strategies/dca-volatility.md"} {
		if _, ok := files[want]; !ok {
			t.Fatalf("missing %s", want)
		}
	}
	return files
}

func TestBYOTemplatesConfigs(t *testing.T) {
	files := templateFiles(t)

	var oc struct {
		Schema      string          `json:"$schema"`
		Permissions json.RawMessage `json:"permissions"`
		MCP         map[string]struct {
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
	var top map[string]json.RawMessage
	_ = json.Unmarshal([]byte(files["opencode/opencode.json"]), &top)
	keys := make([]string, 0, len(top))
	for k := range top {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if want := []string{"$schema", "instructions", "mcp", "permissions"}; !slices.Equal(keys, want) {
		t.Errorf("opencode.json: top-level keys %v, want exactly %v", keys, want)
	}
	if !sameJSON(oc.Permissions, openCodePermissions) {
		t.Errorf("opencode.json: permissions must be exactly %s, got %s", openCodePermissions, oc.Permissions)
	}
	if len(oc.MCP) != 1 {
		t.Errorf("opencode.json: only the frogfarm MCP server is allowed")
	}
	if !sameJSON([]byte(files["claude-code/.claude/settings.json"]), claudeSettings) {
		t.Errorf(".claude/settings.json must be exactly %s", claudeSettings)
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
	if !ok || len(cc.MCPServers) != 1 {
		t.Fatal(".mcp.json: mcpServers must hold only frogfarm")
	}
	if srv.Command != "${FROGFARM_AGENT_BIN}" {
		t.Errorf(".mcp.json: command must be the ${FROGFARM_AGENT_BIN} placeholder, got %q", srv.Command)
	}
	checkEnv(t, ".mcp.json", srv.Env, ccPlaceRe)
	runTemplateArgs(t, ".mcp.json", srv.Args, ccPlaceRe)

	checkSkillPins(t, files)

	// No real addresses, key material or local paths anywhere in the templates. skill.sha256 holds only the pinned
	// hashes, which checkSkillPins matches exactly. Gitleaks, through scripts/scan-secrets and the hooks, is the
	// authoritative scan for keys and seed phrases; these are narrow key-shaped backstops that ordinary prose cannot
	// trip.
	for name, s := range files {
		for _, bad := range []string{"/Users/", "/home/", "/private/", "/root/", "-----BEGIN ", " PRIVATE KEY-----"} {
			if strings.Contains(s, bad) {
				t.Errorf("%s contains %q", name, bad)
			}
		}
		if m := tokenRe.FindString(s); m != "" {
			t.Errorf("%s contains an API key or extended key", name)
		}
		if strings.HasSuffix(name, "skill.sha256") {
			continue
		}
		if m := addressRe.FindString(s); m != "" {
			t.Errorf("%s contains an address or 40-hex value %s", name, m)
		}
		if m := hex64Re.FindString(s); m != "" {
			t.Errorf("%s contains a 64-hex value", name)
		}
	}
}

func count(args []string, a string) int {
	n := 0
	for _, x := range args {
		if x == a {
			n++
		}
	}
	return n
}

// The exact host permission rules. OpenCode applies the last matching rule, so the hash check's allow follows the
// shell ask. Any change to these, including a new key, must change the test and the README together.
var (
	openCodePermissions = []byte(`[
		{"action":"edit","resource":"*","effect":"deny"},
		{"action":"shell","resource":"*","effect":"ask"},
		{"action":"shell","resource":"shasum -a 256 -c skill.sha256","effect":"allow"},
		{"action":"shell","resource":"sha256sum -c skill.sha256","effect":"allow"},
		{"action":"external_directory","resource":"*","effect":"deny"},
		{"action":"webfetch","resource":"*","effect":"allow"},
		{"action":"websearch","resource":"*","effect":"allow"}]`)
	// Claude Code puts a broad ask before any allow, so "ask": ["Bash"] would also catch the hash check. defaultMode
	// "default" makes every other Bash command ask, and overrides a user-level mode such as auto.
	claudeSettings = []byte(`{
		"permissions": {
			"defaultMode": "default",
			"allow": ["mcp__frogfarm", "WebSearch", "WebFetch", "Bash(shasum -a 256 -c skill.sha256)",
				"Bash(sha256sum -c skill.sha256)"],
			"deny": ["Edit", "Write", "NotebookEdit", "Read(~/.ssh/**)", "Read(~/.claude.json)",
				"Read(~/.config/opencode/**)", "Read(**/*.key)"]
		},
		"enabledMcpjsonServers": ["frogfarm"]}`)
)

func sameJSON(a, b []byte) bool {
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		return false
	}
	return reflect.DeepEqual(x, y)
}

// checkSkillPins: each host's skill.sha256 lists every file of the 0.1.0 skill under skill/, with the hash of the
// repository's file, which is also the hash in SHA256SUMS and in the manifest's skill.files.
func checkSkillPins(t *testing.T, files map[string]string) {
	t.Helper()
	b, err := os.ReadFile(repoRoot + "/apps/web/public/agents/v1/manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Skill struct {
			BasePath string            `json:"basePath"`
			Files    map[string]string `json:"files"`
		} `json:"skill"`
	}
	if err := json.Unmarshal(b, &m); err != nil || m.Skill.BasePath != "/agents/v1/0.1.0" || len(m.Skill.Files) == 0 {
		t.Fatalf("manifest skill: %v %q", err, m.Skill.BasePath)
	}
	sums, err := os.ReadFile(skillDir + "/SHA256SUMS")
	if err != nil {
		t.Fatal(err)
	}
	var want []string
	for _, l := range strings.Split(strings.TrimSpace(string(sums)), "\n") {
		want = append(want, strings.Replace(l, "  ", "  skill/", 1))
	}
	for _, host := range []string{"opencode", "claude-code"} {
		name := host + "/skill.sha256"
		got := strings.Split(strings.TrimSpace(files[name]), "\n")
		if !slices.Equal(got, want) {
			t.Errorf("%s differs from SHA256SUMS; update it from apps/web/public/agents/v1/0.1.0/SHA256SUMS", name)
		}
		seen := map[string]bool{}
		for _, l := range got {
			hash, path, ok := strings.Cut(l, "  skill/")
			if !ok {
				t.Errorf("%s: bad line %q", name, l)
				continue
			}
			seen[path] = true
			fb, err := os.ReadFile(skillDir + "/" + path)
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			sum := sha256.Sum256(fb)
			if hex.EncodeToString(sum[:]) != hash {
				t.Errorf("%s: %s does not match the repository's file", name, path)
			}
			if m.Skill.Files[path] != hash {
				t.Errorf("%s: %s does not match the manifest", name, path)
			}
		}
		if len(seen) != len(m.Skill.Files) {
			t.Errorf("%s pins %d files, the manifest lists %d", name, len(seen), len(m.Skill.Files))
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
	if count(args, "--testnet-only") != 1 {
		t.Errorf("%s: the template must pass --testnet-only exactly once", name)
	}
	if count(args, "--practice") != 1 || count(args, "--vault") != 1 || count(args, "mcp") != 1 {
		t.Errorf("%s: --practice, --vault and mcp must each appear exactly once", name)
	}
	if i := slices.Index(args, "--chain"); i < 0 || i+1 >= len(args) || args[i+1] != "296" || count(args, "--chain") != 1 {
		t.Errorf("%s: the template must pass --chain 296 exactly once", name)
	}
	argv := make([]string, len(args))
	for i, a := range args {
		if strings.HasPrefix(a, "--live") || strings.HasPrefix(a, "--practice=") || strings.HasPrefix(a, "--testnet-only=") ||
			strings.HasPrefix(a, "--chain=") || strings.HasPrefix(a, "--rpc") || strings.HasPrefix(a, "--app-url") || strings.HasPrefix(a, "--state-dir") {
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
	// The README's setup accepts shasum or sha256sum, checks the published hash list and manifest against the pins
	// before downloading, and warns against the flags that switch the host permissions off. "install shasum first"
	// alone would send Linux users after a tool they do not need.
	if strings.Contains(files["README.md"], "for c in curl jq shasum") {
		t.Error("README.md: the prerequisite check must accept sha256sum as well as shasum")
	}
	for _, want := range []string{`for c in curl jq; do command -v "$c" >/dev/null || echo "install $c first"; done`,
		`command -v shasum >/dev/null || command -v sha256sum >/dev/null || echo "install shasum or sha256sum first"`,
		`sha256check() { if command -v shasum >/dev/null; then shasum -a 256 -c "$1"; else sha256sum -c "$1"; fi; }`,
		"\nsha256check skill.sha256\n", `curl -fsS -o SHA256SUMS "$base/SHA256SUMS"`, "| diff - skill.sha256",
		`curl -fsS -o manifest.json "$origin/agents/v1/manifest.json"`, "diff published.sha256 pinned.sha256",
		"Never add `--auto`", "`--dangerously-skip-permissions`"} {
		if !strings.Contains(files["README.md"], want) {
			t.Errorf("README.md: missing %q", want)
		}
	}
	for _, name := range []string{"opencode/AGENTS.md", "claude-code/CLAUDE.md"} {
		// The local rules are authoritative and the skill is read only from a copy matching the pinned hashes.
		for _, want := range []string{"## This file is authoritative", "run exactly `shasum -a 256 -c skill.sha256`",
			"run exactly `sha256sum -c skill.sha256` instead",
			"stop, tell the user which files differ, and ask what to do", "Never fetch the skill or its references from the web"} {
			if !strings.Contains(files[name], want) {
				t.Errorf("%s: missing %q", name, want)
			}
		}
		for _, bad := range []string{"follow the skill", "source of truth", "with `webfetch` at the start", "with WebFetch at the start"} {
			if strings.Contains(files[name], bad) {
				t.Errorf("%s: must not make the hosted skill authoritative: %q", name, bad)
			}
		}
		checkBlockerTable(t, name, files[name])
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

var blockerRe = regexp.MustCompile(`^[a-z]+(-[a-z]+)+$`)

// checkBlockerTable: the "Tool says" column names only blockers the tools return, and maps every one of them.
func checkBlockerTable(t *testing.T, name, s string) {
	t.Helper()
	all := []string{agent.BlockGrantRevoked, agent.BlockGrantExpired, agent.BlockAdapterDisabled, agent.BlockAdapterNotPinned,
		agent.BlockTokenNotPinned, agent.BlockOracleUnchecked, agent.BlockBudgetUsed, agent.BlockWindowFull,
		agent.BlockNoVaultBalance, agent.BlockAboveCap, agent.BlockAboveBudget, agent.BlockAboveBalance,
		agent.BlockRouteNotPinned, agent.BlockRouteNotAllowed, agent.BlockPriceUnavailable, agent.BlockQuoteUnavailable,
		agent.BlockBelowFloor, agent.BlockInventoryShort}
	seen := map[string]bool{}
	lines := strings.Split(s, "\n")
	for i := 0; i+1 < len(lines); i++ {
		if !strings.HasPrefix(lines[i], "|") || cells(lines[i])[0] != "Tool says" {
			continue
		}
		for j := i + 2; j < len(lines) && strings.HasPrefix(lines[j], "|"); j++ {
			for _, m := range backtickRe.FindAllStringSubmatch(cells(lines[j])[0], -1) {
				if !blockerRe.MatchString(m[1]) {
					continue
				}
				if !slices.Contains(all, m[1]) {
					t.Errorf("%s: %s is not a blocker the tools return", name, m[1])
				}
				seen[m[1]] = true
			}
		}
	}
	for _, b := range all {
		if !seen[b] {
			t.Errorf("%s: blocker %s has no hold code in the table", name, b)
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
