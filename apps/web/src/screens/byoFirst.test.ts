import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { AgentsSubnav } from "@/components/AgentsSubnav";
import { buildPrimaryNavItems } from "@/components/AppShell";
import { ByoPanel } from "@/components/byo/ByoPanel";
import { TrustStrip } from "@/components/TrustStrip";
import { chainConfigs, getChainConfig } from "@/config/chains";
import { SCREENS } from "@/config/routes";
import {
  BYO_REPO_NOTE,
  BYO_TEMPLATES_README_PATH,
  BYO_TRUST_PILLARS,
  HOSTED_AGENTS_PROMPT_PATH,
  HOSTED_MANIFEST_PATH,
  HOSTED_SKILL_PATH,
  STRATEGY_TEMPLATES,
  buildHostTemplates,
  protectionsHref,
} from "@/lib/byoTemplates";
import { blocksToPlainText, parseMarkdown } from "@/docs/markdown";
import { STRATEGY_ROSTER, farmhandAvailabilityStatus } from "@/lib/farmhandRoster";
import { AgentsHubView } from "./AgentsHubScreen";
import { AgentTemplatesView, copyToClipboard } from "./AgentTemplatesScreen";
import { FarmhandsBody, resolveSelectedFarmhand } from "./FarmhandsScreen";
import { HomeHeroStage } from "./FarmMapScreen";
import { Landing } from "./Landing";
import { PairAgentView } from "./PairAgentScreen";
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
  it("leads the Home hero with the promise, one AI line, the risk line, two buttons, 3-step visual, BYO character, and Trust strip", () => {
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

    expect(html).toContain("<h1 id=\"farm-home-title\">Let an agent trade for you. It can never run off with your money.</h1>");
    expect(text).toContain("Your money stays in a vault only you can withdraw from.");
    expect(text).toContain("Bring your own AI agent, or hire a Farmhand. Farmhands are ready-made, automated trading agents we run for you.");
    expect(text).toContain("Agents can lose money. Your vault limits how much.");
    expect(text.match(/\bAI\b/g)).toHaveLength(1);
    // Disconnected: Connect wallet leads, and the two agent buttons follow as secondary.
    expect(html).toMatch(/<button[^>]*game-btn-gold game-btn-hero[^>]*>.*?Connect wallet<\/button>/);
    const actions = stripTags(html.match(/class="meadow-primary-actions">([\s\S]*?)<\/div>/)![1]);
    expect(actions).toContain("Bring your own agent");
    expect(actions).toContain("Hire a Farmhand");
    expect(actions.match(/Bring your own agent|Hire a Farmhand/g)).toHaveLength(2);
    expect(text).not.toContain("Try a ready-made agent");
    expect(text).not.toContain("Browse starter templates");
    expect(html).toContain(`/agents/pair?vault=${VAULT}`);
    expect(html).toContain(`/farmhands?vault=${VAULT}`);
    expect(html).toContain(`/agents/templates?vault=${VAULT}`);
    expect(html).not.toContain('data-faucet-mode="drip"');
    expect(html).not.toContain('data-faucet-mode="contract"');
    expect(text).toContain("Start with a template or a Farmhand");
    // Trench Digger leads the Farmhand cards; Weathervane stays visible and links to its own page.
    expect(text.indexOf("Trench Digger")).toBeLessThan(text.indexOf("Weathervane"));
    expect(html).toContain(`/farmhands?vault=${VAULT}&amp;farmhand=weathervane`);
    expect(text).not.toMatch(/Ready-made agent|TEMPLATES & READY-MADE/);

    // Connected: Bring your own agent is the primary button, Hire a Farmhand the secondary.
    const connectedHtml = renderToStaticMarkup(
      createElement(HomeHeroStage, {
        account: VAULT,
        config: hedera,
        liveChains,
        vault: VAULT,
        onConnect: noop,
        onPlant: noop,
        onSwitchLive: noop,
      }),
    );
    expect(connectedHtml).toMatch(/game-btn-gold game-btn-hero[^>]*>.*?Bring your own agent<\/a>/);
    expect(connectedHtml).toMatch(/game-btn-wood[^>]*>.*?Hire a Farmhand<\/a>/);
    expect(stripTags(connectedHtml)).not.toContain("Connect wallet");
    expect(stripTags(connectedHtml)).toContain("Create your first vault");

    // 3-step visual
    expect(text).toContain("Pair your agent");
    expect(text).toContain("Set its limits");
    expect(text).toContain("Watch it trade");

    // Dedicated BYO character alongside ready-made Weathervane and Trench Digger
    expect(html).toContain("/art/custom-agent-farmhand.webp");
    expect(html).toContain("/art/farmhand-weathervane.webp");
    expect(html).toContain("/art/farmhand-trench-digger.webp");

    // 4 plain trust chips plus one link to Protections
    expect(text).toContain("Your keys, your vault");
    expect(text).toContain("Limits enforced on-chain");
    expect(text).toContain("Every action signed");
    expect(text).toContain("Revoke anytime");
    expect(html).toContain(`/vault?vault=${VAULT}&amp;tab=protections`);
    expect(text).toContain("How your vault protects you");
    expect(html.match(/tab=protections/g)).toHaveLength(1);
  });

  it("orders primary navigation as a story, names the hire form Hire, and activates Agents on all agent routes", () => {
    const deployedItems = buildPrimaryNavItems("/agents/templates", true, VAULT);
    expect(deployedItems.map((item) => item.label)).toEqual(["Home", "Vault", "Agents", "Hire", "Docs"]);
    const agents = deployedItems.find((item) => item.label === "Agents");
    expect(agents?.href).toBe(`/agents?vault=${VAULT}`);
    expect(agents?.active).toBe(true);
    expect(deployedItems.find((item) => item.label === "Hire")?.href).toBe(`/permissions?vault=${VAULT}`);
    expect(deployedItems.some((item) => item.label === "Permissions")).toBe(false);

    const undeployedItems = buildPrimaryNavItems("/agents/pair", false);
    expect(undeployedItems.map((item) => item.label)).toEqual(["Home", "Agents", "Docs"]);
    expect(undeployedItems.find((item) => item.label === "Agents")?.href).toBe("/agents");
    expect(undeployedItems.find((item) => item.label === "Agents")?.active).toBe(true);

    for (const activeRoute of ["/agents", "/agents/pair", "/agents/templates", "/inbox", "/farmhands", "/configure"]) {
      const items = buildPrimaryNavItems(activeRoute, true, VAULT);
      expect(items.find((item) => item.label === "Agents")?.active, `Expected Agents nav active on ${activeRoute}`).toBe(true);
    }

    const deployItems = buildPrimaryNavItems("/deploy", true, VAULT);
    expect(deployItems.find((item) => item.label === "Vault")?.active).toBe(true);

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

    // All referenced examples/byo-agents files exist on disk (from #77 merged on main) and match UI claims
    const hosts = buildHostTemplates(VAULT);
    const repoPaths = [
      BYO_TEMPLATES_README_PATH,
      ...hosts.flatMap((host) => [host.repoDir, ...host.files.map((file) => file.path)]),
      ...STRATEGY_TEMPLATES.map((strategy) => strategy.repoPath),
    ];
    for (const rel of repoPaths) {
      expect(existsSync(path.join(REPO_ROOT, rel)), `Expected template path on disk: ${rel}`).toBe(true);
    }

    // Verify OpenCode & Claude Code template configs match the UI claims (--practice, env placeholders, deny edit, 11 tools, --standalone)
    const opencodeCfg = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "examples/byo-agents/opencode/opencode.json"), "utf8"),
    ) as {
      permissions: Array<{ action: string; effect: string }>;
      mcp: { frogfarm: { command: string[]; environment: Record<string, string> } };
    };
    expect(opencodeCfg.mcp.frogfarm.command).toContain("{env:FROGFARM_AGENT_BIN}");
    expect(opencodeCfg.mcp.frogfarm.command).toContain("{env:FROGFARM_VAULT}");
    expect(opencodeCfg.mcp.frogfarm.command).toContain("--practice");
    expect(opencodeCfg.mcp.frogfarm.command).toContain("--testnet-only");
    expect(opencodeCfg.mcp.frogfarm.environment.OPERATOR_KEY_FILE).toBe("{env:FROGFARM_OPERATOR_KEY_FILE}");
    expect(opencodeCfg.permissions.some((p) => p.action === "edit" && p.effect === "deny")).toBe(true);
    expect(opencodeCfg.permissions.some((p) => p.action === "websearch" && p.effect === "allow")).toBe(true);

    const claudeMcp = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "examples/byo-agents/claude-code/.mcp.json"), "utf8"),
    ) as { mcpServers: { frogfarm: { command: string; args: string[]; env: Record<string, string> } } };
    expect(claudeMcp.mcpServers.frogfarm.command).toBe("${FROGFARM_AGENT_BIN}");
    expect(claudeMcp.mcpServers.frogfarm.args).toContain("--practice");
    expect(claudeMcp.mcpServers.frogfarm.args).toContain("${FROGFARM_VAULT}");
    expect(claudeMcp.mcpServers.frogfarm.env.OPERATOR_KEY_FILE).toContain("FROGFARM_OPERATOR_KEY_FILE");

    const claudeSettings = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "examples/byo-agents/claude-code/.claude/settings.json"), "utf8"),
    ) as { permissions: { allow: string[]; deny: string[] } };
    expect(claudeSettings.permissions.allow).toContain("mcp__frogfarm");
    expect(claudeSettings.permissions.allow).toContain("WebSearch");
    expect(claudeSettings.permissions.deny).toContain("Edit");

    const templatesReadme = readFileSync(path.join(REPO_ROOT, BYO_TEMPLATES_README_PATH), "utf8");
    expect(templatesReadme).toContain("opencode --standalone");
    expect(templatesReadme).toContain("opencode run --standalone");
    expect(templatesReadme).toContain("11 tools");

    // Polite live status region for copy feedback
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');

    // Zero secrets or host home paths
    expect(text).not.toMatch(/0x[a-fA-F0-9]{64}/);
    expect(text).not.toMatch(/\/Users\/|\/home\//);

    // Trust strip links to Protections and describes optional price check honestly
    expect(html).toContain(`/vault?vault=${VAULT}&amp;tab=protections`);
    const limitsPillar = BYO_TRUST_PILLARS.find((p) => p.id === "limits")!;
    expect(limitsPillar.detail).toBe("Price check on by default.");
    expect(limitsPillar.detail).not.toContain("hold in the contract");
  });

  it("titles the page Farmhands, defines them once as ready-made agents, and shows each Farmhand once", () => {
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

    expect(wvText).toContain("Farmhands are ready-made, automated trading agents we run for you.");
    expect(wvText).toContain("Choose a Farmhand");
    expect(wvText).not.toContain("Choose a ready-made agent");
    expect(wvText).toContain("How it works");
    expect(wvText).toContain("Want to run this yourself? Get the starter template.");
    expect(wvText).not.toContain("Copy as template");
    expect(wvText).not.toMatch(/HONEST RISK|Compare ready-made agents|double-check|signal score/i);
    expect(wvHtml).toContain(`/configure?vault=${VAULT}`);
    expect(wvHtml).toContain(`/agents/templates?vault=${VAULT}#trend-follower`);
    expect(wvHtml).toContain(`/vault?vault=${VAULT}&amp;tab=protections`);
    // How Weathervane decides lives on /configure only, and the compare grid is gone.
    expect(wvHtml).not.toContain("fh-rules-strip");
    expect(wvHtml).not.toContain("fh-compare-grid");

    // The selector rail excludes the BYO custom profile
    const railMatch = wvHtml.match(/class="fh-selector-rail"[^>]*>([\s\S]*?)<\/div>\s*<span class="sr-only"/);
    expect(railMatch).not.toBeNull();
    expect(railMatch![1]).toContain("Weathervane");
    expect(railMatch![1]).toContain("Trench Digger");
    expect(railMatch![1]).toContain("Blue Chip");
    expect(railMatch![1].indexOf("Trench Digger")).toBeLessThan(railMatch![1].indexOf("Weathervane"));
    expect(railMatch![1]).not.toContain("Bring your own agent");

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
    expect(tdText).toContain("Want to run this yourself? Get the starter template.");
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

    // Base Sepolia (84532): live in manifest across Hub AND ByoPanel (never hardcoded Hedera testnet)
    const hubSepolia = stripTags(
      renderToStaticMarkup(
        createElement(AgentsHubView, {
          config: baseSepolia,
          vault: VAULT,
          vaultName: "Sepolia vault",
        }),
      ),
    );
    expect(hubSepolia).toContain("Connect your agent");
    expect(hubSepolia).toContain("Live on Base Sepolia");
    expect(hubSepolia).toContain("Every host starter begins in practice mode");
    expect(hubSepolia).not.toContain("Every template starts in practice mode");

    const byoPanelSepolia = stripTags(
      renderToStaticMarkup(createElement(ByoPanel, { vault: VAULT, chainId: baseSepolia.id })),
    );
    expect(byoPanelSepolia).toContain("Live on Base Sepolia");
    expect(byoPanelSepolia).not.toContain("Ready on Hedera testnet");
    expect(byoPanelSepolia).not.toContain("Live on Hedera");

    const tplSepolia = stripTags(
      renderToStaticMarkup(createElement(AgentTemplatesView, { config: baseSepolia, vault: VAULT })),
    );
    expect(tplSepolia).toContain("Every host starter begins in practice mode");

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

    // Unavailable Pair tile on Hub uses a real disabled button with aria-describedby (never <div aria-disabled>)
    const hubMainnetHtml = renderToStaticMarkup(createElement(AgentsHubView, { config: baseMainnet }));
    expect(hubMainnetHtml).toContain("<button");
    expect(hubMainnetHtml).toContain('aria-describedby="pair-unavailable-note"');
    expect(hubMainnetHtml).not.toContain('<div class="ff-agents-quick-tile" aria-disabled="true"');

    // AgentsSubnav gates Pair on Base mainnet and enables it on Hedera testnet / Base Sepolia
    const subnavMainnet = renderToStaticMarkup(
      createElement(AgentsSubnav, { active: "hub", chainId: baseMainnet.id, chainName: baseMainnet.name }),
    );
    expect(subnavMainnet).toContain('class="ff-agents-subnav-link is-disabled"');
    expect(subnavMainnet).not.toContain('href="/agents/pair');

    const subnavHedera = renderToStaticMarkup(
      createElement(AgentsSubnav, { active: "hub", vault: VAULT, chainId: hedera.id, chainName: hedera.name }),
    );
    expect(subnavHedera).toContain(`href="/agents/pair?vault=${VAULT}"`);

    // PairAgentView renders not-deployed gate on Base mainnet for BOTH empty and non-empty reviews
    const pairMainnetHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: baseMainnet,
        canSign: false,
        fragmentInput: "",
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "empty" },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "0.01",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    expect(pairMainnetHtml).toContain('data-byo-state="not-deployed"');
    expect(stripTags(pairMainnetHtml)).toContain("Not deployed yet on Base.");
    expect(stripTags(pairMainnetHtml)).toContain("Switch to Hedera testnet or Base Sepolia to pair and trade.");
    expect(stripTags(pairMainnetHtml)).not.toContain("Base Sepolia for pairing and simulation");

    const pairMainnetNonEmptyHtml = renderToStaticMarkup(
      createElement(PairAgentView, {
        config: baseMainnet,
        canSign: true,
        fragmentInput: "#pasted-fragment",
        onFragmentSubmit: noop,
        loading: false,
        review: { kind: "blocked", code: "chain-mismatch", targetChainId: 296 },
        txState: { status: "idle" },
        txCancelled: false,
        onApplyTightening: noop,
        onSign: noop,
        gasAmount: "0.01",
        onGasAmountChange: noop,
        gasTxState: { status: "idle" },
        gasTxCancelled: false,
        onSendGas: noop,
      }),
    );
    expect(pairMainnetNonEmptyHtml).toContain('data-byo-state="not-deployed"');
    expect(stripTags(pairMainnetNonEmptyHtml)).toContain("Not deployed yet on Base.");
    expect(pairMainnetNonEmptyHtml).not.toContain("Sign with owner wallet");

    // HireWorkspace custom farmhand badge uses farmhandAvailabilityStatus (never hardcoded "Your own agent")
    const customProfile = STRATEGY_ROSTER.find((item) => item.id === "custom")!;
    expect(farmhandAvailabilityStatus(customProfile, undefined, baseMainnet.name, baseMainnet.id).badgeLabel).toBe(
      "Not deployed yet",
    );
    expect(farmhandAvailabilityStatus(customProfile, undefined, baseSepolia.name, baseSepolia.id).badgeLabel).toBe(
      "Your own agent",
    );
    expect(farmhandAvailabilityStatus(customProfile, undefined, hedera.name, hedera.id).badgeLabel).toBe(
      "Your own agent",
    );
    const hireWorkspaceSrc = readFileSync(path.join(REPO_ROOT, "apps/web/src/components/HireWorkspace.tsx"), "utf8");
    expect(hireWorkspaceSrc).not.toMatch(/item\.id === "custom"\s*\?\s*"Your own agent"/);

    // No leftover "hire or copy" phrasing in metadata, routes, or docs
    const layoutSrc = readFileSync(path.join(REPO_ROOT, "apps/web/src/app/layout.tsx"), "utf8");
    expect(layoutSrc.toLowerCase()).not.toContain("hire or copy");
    const routesSrc = readFileSync(path.join(REPO_ROOT, "apps/web/src/config/routes.ts"), "utf8");
    expect(routesSrc.toLowerCase()).not.toContain("copy as templates");
    const agentsDoc = readFileSync(path.join(REPO_ROOT, "apps/web/content/docs/the-agents.md"), "utf8");
    expect(agentsDoc).toContain("Every host starter begins in practice mode");
    expect(agentsDoc).toContain("Live on Hedera testnet and Base Sepolia");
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
    // Trench Digger is suggested first because Weathervane waits in cash at today's test prices.
    expect(resolveSelectedFarmhand(null).id).toBe("trench-digger");
    expect(resolveSelectedFarmhand("unknown").id).toBe("trench-digger");
    expect(resolveSelectedFarmhand("weathervane").id).toBe("weathervane");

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

  it("enforces copy rules and the one-AI cap across all BYO-first TS/TSX modules and docs", () => {
    const proseRules: Array<[string, RegExp]> = [
      ["parentheses", /[()]/],
      ["em or en dash", /[—–]/],
      ["safety claim", /\bsafe(?:ly)?\b/i],
      ["recommendation", /\brecommended\b/i],
      ["APY", /\bAPY\b/i],
      ["hype", /\b(?:guaranteed|risk[-\s]+free|AI-powered)\b/i],
    ];
    const codeAttribute =
      /^(?:className|style|id|key|ref|href|src|srcSet|media|d|transform|patternTransform|viewBox|clipPath|fill|stroke|htmlFor|role|data-.+|aria-(?:controls|describedby|labelledby))$/;
    const failures: string[] = [];
    let aiCount = 0;
    const files = [
      "apps/web/src/lib/byoTemplates.ts",
      "apps/web/src/lib/farmhandRoster.ts",
      "apps/web/src/components/AgentsSubnav.tsx",
      "apps/web/src/components/TrustStrip.tsx",
      "apps/web/src/screens/AgentsHubScreen.tsx",
      "apps/web/src/screens/AgentTemplatesScreen.tsx",
      "apps/web/src/screens/FarmhandsScreen.tsx",
      "apps/web/src/screens/FarmMapScreen.tsx",
      "apps/web/src/screens/Landing.tsx",
      "apps/web/src/screens/PairAgentScreen.tsx",
    ];
    for (const rel of files) {
      const source = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const parsed = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, kind);
      const checkText = (text: string) => {
        const norm = text.replace(/\s+/g, " ").trim();
        if (!norm) return;
        for (const [rule, pattern] of proseRules) {
          if (pattern.test(norm)) failures.push(`${rel} [${rule}] ${norm}`);
        }
        aiCount += norm.match(/\bAI\b/g)?.length ?? 0;
      };
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
        if (ts.isJsxAttribute(node) && codeAttribute.test(node.name.getText(parsed))) return;
        if (ts.isTemplateExpression(node)) {
          checkText([node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("…"));
        } else if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
          const parent = node.parent;
          const isCodeId =
            ("name" in parent && parent.name === node) ||
            (ts.isCaseClause(parent) && parent.expression === node) ||
            (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
            (ts.isBinaryExpression(parent) && /^(?:===?|!==?)$/.test(parent.operatorToken.getText(parsed)));
          if (!isCodeId) checkText(node.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(parsed);
    }
    const agentsDocRaw = readFileSync(path.join(REPO_ROOT, "apps/web/content/docs/the-agents.md"), "utf8");
    const { frontmatter, blocks } = parseMarkdown(agentsDocRaw);
    const agentsDocPlain = [
      frontmatter.title ?? "",
      frontmatter.eyebrow ?? "",
      frontmatter.summary ?? "",
      blocksToPlainText(blocks),
    ].join("\n");
    for (const [rule, pattern] of proseRules) {
      if (pattern.test(agentsDocPlain)) failures.push(`the-agents.md [${rule}]`);
    }
    aiCount += agentsDocPlain.match(/\bAI\b/g)?.length ?? 0;
    expect(failures, failures.join("\n")).toEqual([]);
    expect(aiCount).toBeLessThanOrEqual(1);
  });

  it("keeps apps/web/src/styles/byo-home.css strictly token-only with zero hardcoded colors", () => {
    const css = readFileSync(path.join(REPO_ROOT, "apps/web/src/styles/byo-home.css"), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(stripped).not.toMatch(/\brgba?\s*\(/i);
    expect(stripped).not.toMatch(/\bhsla?\s*\(/i);
  });
});
