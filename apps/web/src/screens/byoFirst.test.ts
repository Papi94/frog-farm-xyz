import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { buildPrimaryNavItems } from "@/components/AppShell";
import { ByoPanel } from "@/components/byo/ByoPanel";
import { TrustStrip } from "@/components/TrustStrip";
import { chainConfigs, getChainConfig } from "@/config/chains";
import { SCREENS } from "@/config/routes";
import {
  BYO_REPO_NOTE,
  BYO_TEMPLATES_README_PATH,
  HOSTED_AGENTS_PROMPT_PATH,
  HOSTED_MANIFEST_PATH,
  HOSTED_SKILL_PATH,
  STRATEGY_TEMPLATES,
  protectionsHref,
} from "@/lib/byoTemplates";
import { STRATEGY_ROSTER } from "@/lib/farmhandRoster";
import { AgentsHubView } from "./AgentsHubScreen";
import { AgentTemplatesView, copyToClipboard } from "./AgentTemplatesScreen";
import { FarmhandsBody, resolveSelectedFarmhand } from "./FarmhandsScreen";
import { HomeHeroStage } from "./FarmMapScreen";
import { Landing } from "./Landing";
import { resolveVaultTab } from "./VaultScreen";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const VAULT = "0xeA9B64646F18E6fe5970A294Cd92A988E452Fa57" as Address;
const hedera = getChainConfig(296)!;
const baseSepolia = getChainConfig(84532)!;
const baseMainnet = getChainConfig(8453)!;
const liveChains = chainConfigs.filter((c) => Boolean(c.factory));
const noop = () => {};

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

describe("BYO-first repositioning: Home hero, Nav, Templates, Ready-made agents, and Trust strip", () => {
  it("leads the Home hero with Bring your own agent, one natural AI line, CTAs, 3-step visual, BYO character, and Trust strip", () => {
    const html = renderToStaticMarkup(
      createElement(HomeHeroStage, {
        config: hedera,
        liveChains,
        vault: VAULT,
        onConnect: noop,
        onPlant: noop,
        onSwitchLive: noop,
      }),
    );
    const text = stripTags(html);

    expect(text).toContain("Bring your own agent");
    expect(text).toMatch(/Run any AI or custom trading agent/);
    expect(text).toContain("Connect your agent");
    expect(text).toContain("Try a ready-made agent");
    expect(html).toContain(`/agents/pair?vault=${VAULT}`);
    expect(html).toContain(`/farmhands?vault=${VAULT}`);
    expect(html).toContain(`/agents/templates?vault=${VAULT}`);

    // 3-step visual
    expect(text).toContain("Pair your agent");
    expect(text).toContain("Set its limits");
    expect(text).toContain("Watch it trade");

    // Dedicated BYO character alongside ready-made Weathervane and Trench Digger
    expect(html).toContain("/art/custom-agent-farmhand.webp");
    expect(html).toContain("/art/farmhand-weathervane.webp");
    expect(html).toContain("/art/farmhand-trench-digger.webp");

    // 4-item trust strip linking directly to Protections
    expect(text).toContain("Your keys, your vault");
    expect(text).toContain("Limits enforced on-chain");
    expect(text).toContain("Every action signed");
    expect(text).toContain("Revoke anytime");
    expect(html).toContain(`/vault?vault=${VAULT}&amp;tab=protections`);
  });

  it("puts Agents first in primary navigation across every network state and activates on all agent routes", () => {
    const deployedItems = buildPrimaryNavItems("/agents/templates", true, VAULT);
    expect(deployedItems[0]?.label).toBe("Agents");
    expect(deployedItems[0]?.href).toBe(`/agents?vault=${VAULT}`);
    expect(deployedItems[0]?.active).toBe(true);

    const undeployedItems = buildPrimaryNavItems("/agents/pair", false);
    expect(undeployedItems[0]?.label).toBe("Agents");
    expect(undeployedItems[0]?.href).toBe("/agents");
    expect(undeployedItems[0]?.active).toBe(true);

    for (const activeRoute of ["/agents", "/agents/pair", "/agents/templates", "/inbox", "/farmhands", "/configure"]) {
      const items = buildPrimaryNavItems(activeRoute, true, VAULT);
      expect(items[0]?.active, `Expected Agents nav active on ${activeRoute}`).toBe(true);
    }

    const screenPaths = SCREENS.map((s) => s.path);
    expect(screenPaths[0]).toBe("/agents");
    expect(screenPaths).toContain("/agents/pair");
    expect(screenPaths).toContain("/agents/templates");
    expect(screenPaths).toContain("/inbox");
  });

  it("renders AgentTemplatesView with hosted skill links on disk, copyable repo paths, no GitHub main 404 URLs, and zero secrets", () => {
    const html = renderToStaticMarkup(createElement(AgentTemplatesView, { config: hedera, vault: VAULT }));
    const text = stripTags(html);

    expect(text).toContain("Template agents");
    expect(text).toContain("OpenCode starter");
    expect(text).toContain("Claude Code starter");
    expect(text).toContain("opencode --standalone");
    expect(text).toContain("opencode run --standalone");
    expect(text).toContain('claude -p "Run one tick."');
    expect(text).toContain("News-aware dip buyer");
    expect(text).toContain("Trend follower");
    expect(text).toContain("A simplified 50-day trend rule, not Weathervane.");
    expect(text).toContain("News Gate");
    expect(text).toContain("park and resume");
    expect(text).toContain("fill-cost alert");
    expect(text).toContain("decision-model veto");
    expect(text).toContain("See what Weathervane adds");
    expect(text).not.toContain("The exact 50-day average rule");
    expect(text).toContain("DCA with volatility sizing");

    // Hosted skill links resolve to real files in apps/web/public/
    for (const hostedPath of [HOSTED_SKILL_PATH, HOSTED_AGENTS_PROMPT_PATH, HOSTED_MANIFEST_PATH]) {
      expect(html).toContain(`href="${hostedPath}"`);
      expect(
        existsSync(path.join(REPO_ROOT, "apps/web/public", hostedPath.replace(/^\/+/, ""))),
        `Expected hosted skill asset on disk: ${hostedPath}`,
      ).toBe(true);
    }

    // No broken GitHub main blob links (PR #77 not on main & repo private); repo paths appear as copyable text with note
    expect(html).not.toContain("github.com/Papi94/frog-farm-xyz/blob/main");
    expect(text).toContain(BYO_REPO_NOTE);
    expect(text).toContain(BYO_TEMPLATES_README_PATH);
    expect(text).toContain("examples/byo-agents/opencode/opencode.json");
    expect(text).toContain("examples/byo-agents/opencode/AGENTS.md");
    expect(text).toContain("examples/byo-agents/claude-code/.mcp.json");
    expect(text).toContain("examples/byo-agents/claude-code/.claude/settings.json");
    expect(text).toContain("examples/byo-agents/claude-code/CLAUDE.md");
    for (const strategy of STRATEGY_TEMPLATES) {
      expect(text).toContain(strategy.repoPath);
    }

    // Zero secrets or host home paths
    expect(text).not.toMatch(/0x[a-fA-F0-9]{64}/);
    expect(text).not.toMatch(/\/Users\/|\/home\//);

    // Trust strip links to Protections
    expect(html).toContain(`/vault?vault=${VAULT}&amp;tab=protections`);
  });

  it("frames built-in Farmhands as Ready-made agents, labels starter templates honestly, and keeps custom out of ready-made compare", () => {
    const wvHtml = renderToStaticMarkup(
      createElement(FarmhandsBody, {
        config: hedera,
        list: [{ vault: VAULT }],
        vault: VAULT,
        vaultName: "Main vault",
        panel: { kind: "no-vault" },
        selected: STRATEGY_ROSTER[0],
        onSelect: noop,
        onVaultChange: noop,
        stateFetching: false,
        activityFetching: false,
        onRetryState: noop,
        onRetryActivity: noop,
      }),
    );
    const wvText = stripTags(wvHtml);

    expect(wvText).toContain("Ready-made agents");
    expect(wvText).toContain("Choose a ready-made agent");
    expect(wvText).toContain("How it works");
    expect(wvText).toContain("Simplified starter, not Weathervane");
    expect(wvText).not.toContain("Copy as template");
    expect(wvHtml).toContain(`/configure?vault=${VAULT}`);
    expect(wvHtml).toContain("/docs/the-agents");
    expect(wvHtml).toContain(`/agents/templates?vault=${VAULT}#trend-follower`);
    expect(wvHtml).toContain(`/vault?vault=${VAULT}&amp;tab=protections`);

    // Compare ready-made agents grid excludes the BYO custom profile
    const compareMatch = wvHtml.match(/class="fh-compare-grid">([\s\S]*?)<\/div>\s*<\/section>/);
    expect(compareMatch).not.toBeNull();
    expect(compareMatch![1]).toContain("Weathervane");
    expect(compareMatch![1]).toContain("Trench Digger");
    expect(compareMatch![1]).toContain("Blue Chip");
    expect(compareMatch![1]).not.toContain("Bring your own agent");

    // Trench Digger labels its template as an example news-dip starter
    const tdHtml = renderToStaticMarkup(
      createElement(FarmhandsBody, {
        config: hedera,
        list: [{ vault: VAULT }],
        vault: VAULT,
        vaultName: "Main vault",
        panel: { kind: "no-vault" },
        selected: STRATEGY_ROSTER[1],
        onSelect: noop,
        onVaultChange: noop,
        stateFetching: false,
        activityFetching: false,
        onRetryState: noop,
        onRetryActivity: noop,
      }),
    );
    const tdText = stripTags(tdHtml);
    expect(tdText).toContain("Example news-dip starter");
    expect(tdText).not.toContain("Copy as template");
  });

  it("gates BYO Connect/Pair CTAs and status labels to manifest-supported chains and shows Not deployed yet on mainnets", () => {
    // Hedera testnet (296): live
    const hubHedera = stripTags(
      renderToStaticMarkup(
        createElement(AgentsHubView, {
          config: hedera,
          vault: VAULT,
          vaultName: "Main vault",
          activePermissionCount: 1,
        }),
      ),
    );
    expect(hubHedera).toContain("Connect your agent");
    expect(hubHedera).toContain("Live on Hedera testnet");
    expect(hubHedera).toContain("Simplified starter, not Weathervane");
    expect(hubHedera).toContain("Example news-dip starter");
    expect(hubHedera).not.toContain("Copy as template");

    // Base Sepolia (84532): pairing and simulation
    const hubSepolia = stripTags(
      renderToStaticMarkup(
        createElement(AgentsHubView, {
          config: baseSepolia,
          vault: VAULT,
          vaultName: "Sepolia vault",
        }),
      ),
    );
    expect(hubSepolia).toContain("Pair for simulation");
    expect(hubSepolia).toContain("Pairing and simulation");

    // Base mainnet (8453): Not deployed yet across Hub, Templates, HomeHeroStage, Farmhands, and ByoPanel
    const hubMainnet = stripTags(
      renderToStaticMarkup(createElement(AgentsHubView, { config: baseMainnet })),
    );
    expect(hubMainnet).toContain("Not deployed yet");
    expect(hubMainnet).not.toContain("Connect your agent");

    const tplMainnet = stripTags(
      renderToStaticMarkup(createElement(AgentTemplatesView, { config: baseMainnet })),
    );
    expect(tplMainnet).toContain("Not deployed yet");
    expect(tplMainnet).not.toContain("Pair your agent");

    const heroMainnet = stripTags(
      renderToStaticMarkup(
        createElement(HomeHeroStage, {
          config: baseMainnet,
          liveChains,
          onConnect: noop,
          onPlant: noop,
          onSwitchLive: noop,
        }),
      ),
    );
    expect(heroMainnet).toContain("Not deployed yet");
    expect(heroMainnet).not.toContain("Connect your agent");

    const byoPanelMainnet = stripTags(
      renderToStaticMarkup(createElement(ByoPanel, { chainId: baseMainnet.id })),
    );
    expect(byoPanelMainnet).toContain("Not deployed yet");
    expect(byoPanelMainnet).not.toContain("Pair your agent");
  });

  it("only reports clipboard copy success when writeText exists and resolves", async () => {
    expect(await copyToClipboard("hello", undefined)).toBe(false);
    expect(
      await copyToClipboard("hello", {
        writeText: vi.fn().mockRejectedValue(new Error("denied")),
      }),
    ).toBe(false);
    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(await copyToClipboard("hello", { writeText })).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("parses ?farmhand= and ?tab=protections query routes and keeps Landing free of broken links", () => {
    expect(resolveSelectedFarmhand("trench-digger").id).toBe("trench-digger");
    expect(resolveSelectedFarmhand("weathervane").id).toBe("weathervane");
    expect(resolveSelectedFarmhand(null).id).toBe("weathervane");
    expect(resolveSelectedFarmhand("unknown").id).toBe("weathervane");

    expect(resolveVaultTab("protections")).toBe("protections");
    expect(resolveVaultTab("balances")).toBe("balances");
    expect(resolveVaultTab("farmhand")).toBe("overview");
    expect(resolveVaultTab(null)).toBe("overview");

    expect(protectionsHref(undefined)).toBe("/vault?tab=protections");
    const stripNoVault = renderToStaticMarkup(createElement(TrustStrip, { compact: true }));
    expect(stripNoVault).toContain("/vault?tab=protections");

    const landingHtml = renderToStaticMarkup(createElement(Landing));
    expect(landingHtml).not.toContain("github.com/Papi94/frog-farm-xyz/blob/main");
    expect(landingHtml).toContain("/farmhands?farmhand=weathervane");
    expect(landingHtml).toContain("/farmhands?farmhand=trench-digger");
  });

  it("enforces copy rules across TypeScript copy modules (byoTemplates.ts and farmhandRoster.ts)", () => {
    const proseRules: Array<[string, RegExp]> = [
      ["parentheses", /[()]/],
      ["em or en dash", /[—–]/],
      ["safety claim", /\bsafe(?:ly)?\b/i],
      ["recommendation", /\brecommended\b/i],
      ["APY", /\bAPY\b/i],
      ["hype", /\b(?:guaranteed|risk[-\s]+free|AI-powered)\b/i],
    ];
    const failures: string[] = [];
    for (const rel of ["apps/web/src/lib/byoTemplates.ts", "apps/web/src/lib/farmhandRoster.ts"]) {
      const source = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const parsed = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
        if (ts.isStringLiteralLike(node)) {
          const parent = node.parent;
          const isCodeId =
            ("name" in parent && parent.name === node) ||
            (ts.isCaseClause(parent) && parent.expression === node) ||
            (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
            (ts.isBinaryExpression(parent) && /^(?:===?|!==?)$/.test(parent.operatorToken.getText(parsed)));
          if (!isCodeId) {
            const text = node.text.replace(/\s+/g, " ").trim();
            for (const [rule, pattern] of proseRules) {
              if (pattern.test(text)) failures.push(`${rel} [${rule}] ${text}`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(parsed);
    }
    expect(failures, failures.join("\n")).toEqual([]);
  });

  it("keeps apps/web/src/styles/byo-home.css strictly token-only with zero hardcoded colors", () => {
    const css = readFileSync(path.join(REPO_ROOT, "apps/web/src/styles/byo-home.css"), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(stripped).not.toMatch(/\brgba?\s*\(/i);
    expect(stripped).not.toMatch(/\bhsla?\s*\(/i);
  });
});
