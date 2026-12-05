import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { AgentsSubnav, buildAgentsSubnavItems } from "@/components/AgentsSubnav";
import { buildPrimaryNavItems } from "@/components/AppShell";
import { ByoPanel, readManifestNetworks } from "@/components/byo";
import { TrustStrip } from "@/components/TrustStrip";
import { chainConfigs, getChainConfig } from "@/config/chains";
import { SCREENS } from "@/config/routes";
import {
  BYO_TEMPLATES_DIR_URL,
  BYO_TEMPLATES_README_PATH,
  BYO_TEMPLATES_README_URL,
  BYO_TRUST_PILLARS,
  DEFAULT_BYO_VAULT_PLACEHOLDER,
  HOSTED_AGENTS_PROMPT_PATH,
  HOSTED_MANIFEST_PATH,
  HOSTED_SKILL_PATH,
  HOSTED_SKILL_REPO_PATH,
  HOSTED_SKILL_SOURCE_URL,
  HOSTED_SKILL_URL,
  REPO_URL,
  STRATEGY_TEMPLATES,
  buildByoAgentPrompt,
  buildByoQuickSteps,
  buildHostTemplates,
  protectionsHref,
  repoBlobUrl,
  repoTreeUrl,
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

describe("BYO-first repositioning: Home hero, Nav, Templates, Farmhands, and Trust strip", () => {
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
    expect(text).toContain("Your money stays in your own on-chain vault. An agent trades it, only inside the limits you sign.");
    expect(text).toContain("Bring your own AI agent, or hire a Farmhand. A Farmhand is a ready-made agent we run for you.");
    expect(text).toContain("Agents can lose money. Your vault limits how much.");
    expect(text.match(/\bAI\b/g)).toHaveLength(1);
    // Disconnected: Connect wallet leads, and the two agent buttons follow as secondary. One gold button.
    expect(html).toMatch(/<button[^>]*game-btn-gold game-btn-hero[^>]*>.*?Connect wallet<\/button>/);
    expect(html.match(/game-btn-gold/g)).toHaveLength(1);
    // The gold action sits on its own row; the two other ways are paired on the row below.
    const actions = stripTags([...html.matchAll(/class="meadow-primary-actions"[^>]*>([\s\S]*?)<\/div>/g)].map((m) => m[1]).join(" "));
    expect(html).toContain("data-onboarding-secondary");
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

    // Connected with no vault: Create your vault is the one gold button; both agent paths stay as secondary.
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
    expect(connectedHtml).toMatch(/<button[^>]*game-btn-gold game-btn-hero[^>]*data-onboarding-action="create"[^>]*>.*?Create your vault<\/button>/);
    expect(connectedHtml.match(/game-btn-gold/g)).toHaveLength(1);
    expect(connectedHtml).toMatch(/game-btn-wood[^>]*>.*?Bring your own agent<\/a>/);
    expect(connectedHtml).toMatch(/game-btn-wood[^>]*>.*?Hire a Farmhand<\/a>/);
    expect(stripTags(connectedHtml)).not.toContain("Connect wallet");
    expect(stripTags(connectedHtml)).not.toContain("Create your first vault");
    expect(stripTags(connectedHtml)).toContain("Your vault holds the money. Create it first, then add an agent.");

    // 3-step visual starts with the vault
    expect(text).toMatch(/1 Create your vault.*2 Add an agent.*3 Sign its limits/);

    // Dedicated BYO character alongside ready-made Weathervane and Trench Digger
    expect(html).toContain("/art/custom-agent-farmhand.webp");
    expect(html).toContain("/art/farmhand-weathervane.webp");
    expect(html).toContain("/art/farmhand-trench-digger.webp");

    // 4 plain trust chips plus one link to Protections
    expect(text).toContain("Only you can withdraw");
    expect(text).toContain("Limits enforced on-chain");
    expect(text).toContain("Signed reports you can check");
    expect(text).toContain("Stop any agent anytime");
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

  it("renders Set up page (/agents/templates) with 3-step prompt, REPO_URL GitHub links, disclosure-gated manual setup, and compact strategies", () => {
    const html = renderToStaticMarkup(createElement(AgentTemplatesView, { config: hedera, vault: VAULT }));
    const text = stripTags(html);

    expect(text).toContain("Set up your agent");
    expect(text).toContain(
      `Read ${HOSTED_SKILL_URL} and set up a Frog Farm agent for my vault ${VAULT} on Hedera testnet.`,
    );
    expect(text).toContain("Manual setup, templates, and checksums");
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
    expect(text).toContain("Cadence and permissions");
    // Liability notice lives once at pairing, not duplicated on Set up
    expect(text).not.toContain("Frog Farm does not create, see, store, back up, or recover your agent's keys or wallets.");

    // Prompt prefill works for selected vault + network and falls back to placeholder without vault
    expect(buildByoAgentPrompt({ vault: VAULT, chainName: "Hedera testnet" })).toBe(
      `Read ${HOSTED_SKILL_URL} and set up a Frog Farm agent for my vault ${VAULT} on Hedera testnet.`,
    );
    expect(buildByoAgentPrompt({ vault: VAULT, chainName: "Base Sepolia" })).toBe(
      `Read ${HOSTED_SKILL_URL} and set up a Frog Farm agent for my vault ${VAULT} on Base Sepolia.`,
    );
    expect(buildByoAgentPrompt({ chainName: "Base Sepolia" })).toBe(
      `Read ${HOSTED_SKILL_URL} and set up a Frog Farm agent for my vault ${DEFAULT_BYO_VAULT_PLACEHOLDER} on Base Sepolia.`,
    );

    // Hosted skill links resolve to real files in apps/web/public/ and GitHub source link uses REPO_URL
    for (const hostedPath of [HOSTED_SKILL_PATH, HOSTED_AGENTS_PROMPT_PATH, HOSTED_MANIFEST_PATH]) {
      expect(html).toContain(`href="${hostedPath}"`);
      expect(
        existsSync(path.join(REPO_ROOT, "apps/web/public", hostedPath.replace(/^\/+/, ""))),
        `Expected hosted skill asset on disk: ${hostedPath}`,
      ).toBe(true);
    }
    expect(REPO_URL).toBe("https://github.com/Papi94/frog-farm-xyz");
    expect(HOSTED_SKILL_SOURCE_URL).toBe(`${REPO_URL}/blob/main/${HOSTED_SKILL_REPO_PATH}`);
    expect(html).toContain(`href="${HOSTED_SKILL_SOURCE_URL}"`);
    expect(html).toContain(`href="${BYO_TEMPLATES_DIR_URL}"`);
    expect(html).toContain(`href="${BYO_TEMPLATES_README_URL}"`);
    expect(html).toContain(`href="${repoTreeUrl("examples/byo-agents/claude-code")}"`);
    expect(html).toContain(`href="${repoTreeUrl("examples/byo-agents/opencode")}"`);
    expect(html).toContain(`href="${repoBlobUrl("examples/byo-agents/claude-code/.mcp.json")}"`);
    expect(html).toContain(`href="${repoBlobUrl("examples/byo-agents/opencode/opencode.json")}"`);
    for (const strategy of STRATEGY_TEMPLATES) {
      expect(strategy.githubUrl).toBe(repoBlobUrl(strategy.repoPath));
      expect(html).toContain(`href="${strategy.githubUrl}"`);
    }

    // All referenced examples/byo-agents files and hosted skill source exist on disk
    const hosts = buildHostTemplates(VAULT);
    const repoPaths = [
      HOSTED_SKILL_REPO_PATH,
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

    // Visible content before opening any <details> has <= 1 code block (the prompt) and stays under 350 words
    const visibleHtml = html.replace(/<details\b[\s\S]*?<\/details>/g, "");
    expect((visibleHtml.match(/<pre\b/g) ?? []).length).toBe(1);
    const visibleWords = stripTags(visibleHtml).split(/\s+/).filter(Boolean).length;
    expect(visibleWords).toBeLessThanOrEqual(350);

    // Zero secrets or host home paths
    expect(text).not.toMatch(/0x[a-fA-F0-9]{64}/);
    expect(text).not.toMatch(/\/Users\/|\/home\//);

    // Trust pillars keep honest optional price check description
    const limitsPillar = BYO_TRUST_PILLARS.find((p) => p.id === "limits")!;
    expect(limitsPillar.detail).toBe("Per trade, in total, how often, until when. Your vault checks every trade.");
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

    expect(wvText).toContain("Ready-made agents we run for you. You sign the limits. You can stop them anytime.");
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

  it("simplifies Agents tabs, renders one BYO card on /agents with honest unsigned manifest copy, and gates mainnets", () => {
    // 4 canonical tabs: Overview, Set up, Requests, Farmhands ("Pair an agent" removed from tabs)
    const tabItems = buildAgentsSubnavItems(VAULT);
    expect(tabItems.map((t) => t.label)).toEqual(["Overview", "Set up", "Requests", "Farmhands"]);
    expect(tabItems.map((t) => t.href)).toEqual([
      `/agents?vault=${VAULT}`,
      `/agents/templates?vault=${VAULT}`,
      `/inbox?vault=${VAULT}`,
      `/farmhands?vault=${VAULT}`,
    ]);
    const pairSubnavHtml = renderToStaticMarkup(createElement(AgentsSubnav, { active: "pair", vault: VAULT }));
    expect(stripTags(pairSubnavHtml)).toBe("Overview Set up Requests Farmhands");

    // Hedera testnet (296): ONE BYO card, live signed manifest copy, under 350 visible words, 1 visible code block
    const hubHederaHtml = renderToStaticMarkup(
      createElement(AgentsHubView, {
        config: hedera,
        vault: VAULT,
        vaultName: "Main vault",
        activePermissionCount: 1,
      }),
    );
    const hubHedera = stripTags(hubHederaHtml);
    expect((hubHederaHtml.match(/class="fh-showcase-card byo-panel/g) ?? []).length).toBe(1);
    expect(hubHederaHtml).not.toContain("ff-agents-quick-tile");
    expect(hubHederaHtml).not.toContain("ff-metric-grid--2");
    // The badge and the sentence beside it now agree: both testnets.
    expect(hubHedera).toContain("Live on 2 testnets");
    expect(hubHedera).toContain("Live on Hedera testnet and Base Sepolia. Your agent trades only inside the limits you sign.");
    expect(hubHedera).not.toContain("Live trading opens with the signed release.");
    expect(hubHedera).not.toContain("Frog Farm does not create, see, store, back up, or recover your agent's keys or wallets.");
    const hubVisibleHtml = hubHederaHtml.replace(/<details\b[\s\S]*?<\/details>/g, "");
    expect((hubVisibleHtml.match(/<pre\b/g) ?? []).length).toBe(1);
    expect(stripTags(hubVisibleHtml).split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(350);

    // Base Sepolia (84532): live signed manifest copy & Base Sepolia prefilled in prompt
    const hubSepolia = stripTags(
      renderToStaticMarkup(
        createElement(AgentsHubView, {
          config: baseSepolia,
          vault: VAULT,
          vaultName: "Sepolia vault",
        }),
      ),
    );
    expect(hubSepolia).toContain("Live on 2 testnets");
    expect(hubSepolia).not.toContain("Practice on Base Sepolia");
    expect(hubSepolia).toContain(
      `Read ${HOSTED_SKILL_URL} and set up a Frog Farm agent for my vault ${VAULT} on Base Sepolia.`,
    );

    const byoPanelSepolia = stripTags(
      renderToStaticMarkup(createElement(ByoPanel, { vault: VAULT, chainId: baseSepolia.id })),
    );
    expect(byoPanelSepolia).toContain("Live on 2 testnets");
    expect(byoPanelSepolia).not.toContain("Practice on Base Sepolia");

    // Unsigned vs signed manifest helpers flip cleanly between practice preview and live trading
    const unsignedNets = readManifestNetworks(false);
    expect(unsignedNets.find((n) => n.chainId === 296)?.note).toBe(
      "Pairing and practice live on testnet. Live trading opens with the signed release.",
    );
    const signedNets = readManifestNetworks(true);
    expect(signedNets.find((n) => n.chainId === 296)?.note).toBe(
      "Pairing, trading, and signed check-ins active on testnet.",
    );
    expect(buildByoQuickSteps(false)[2].title).toBe("Watch practice mode");
    expect(buildByoQuickSteps(true)[2].title).toBe("Practice, then go live");

    // Base mainnet (8453): Not deployed yet across Hub, Set up, HomeHeroStage, and ByoPanel
    const hubMainnet = stripTags(
      renderToStaticMarkup(createElement(AgentsHubView, { config: baseMainnet })),
    );
    expect(hubMainnet).toContain("Not deployed yet");

    const tplMainnet = stripTags(
      renderToStaticMarkup(createElement(AgentTemplatesView, { config: baseMainnet, vault: VAULT })),
    );
    expect(tplMainnet).toContain("Not deployed yet");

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

    // AgentsSubnav renders the 4 canonical tabs without Pair an agent (pairing stays on its own route)
    const subnavMainnet = renderToStaticMarkup(
      createElement(AgentsSubnav, { active: "hub", chainId: baseMainnet.id, chainName: baseMainnet.name }),
    );
    expect(stripTags(subnavMainnet)).toBe("Overview Set up Requests Farmhands");
    expect(subnavMainnet).not.toContain('href="/agents/pair');

    const subnavHedera = renderToStaticMarkup(
      createElement(AgentsSubnav, { active: "hub", vault: VAULT, chainId: hedera.id, chainName: hedera.name }),
    );
    expect(stripTags(subnavHedera)).toBe("Overview Set up Requests Farmhands");
    expect(subnavHedera).toContain(`href="/agents?vault=${VAULT}"`);
    expect(subnavHedera).toContain(`href="/agents/templates?vault=${VAULT}"`);
    expect(subnavHedera).toContain(`href="/inbox?vault=${VAULT}"`);
    expect(subnavHedera).toContain(`href="/farmhands?vault=${VAULT}"`);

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
    expect(stripTags(pairMainnetHtml)).toContain("Use Hedera testnet or Base Sepolia to pair and trade.");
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

    // Pairing screen shows liability notice as two concise lines plus "Read the full notice" disclosure
    const pairSrc = readFileSync(path.join(REPO_ROOT, "apps/web/src/screens/PairAgentScreen.tsx"), "utf8");
    expect(pairSrc).toContain("<summary>Read the full notice</summary>");
    expect(pairSrc).toContain("BYO_NO_LIABILITY_SUMMARY");
    expect(pairSrc).toContain("BYO_NO_LIABILITY_PARTS.custody");
    expect(pairSrc).toContain("BYO_NO_LIABILITY_PARTS.liability");
    expect(pairSrc).toContain("BYO_NO_LIABILITY_PARTS.action");

    // Docs page mirrors the 3 steps for the signed release, links to GitHub via REPO_URL, and verifies every linked path exists on disk
    const byoDocRaw = readFileSync(path.join(REPO_ROOT, "apps/web/content/docs/bring-your-own-agent.md"), "utf8");
    expect(byoDocRaw).toContain("Live on Hedera testnet and Base Sepolia.");
    expect(byoDocRaw).toContain("verifies the signed release");
    expect(byoDocRaw).not.toContain("Live trading opens with the signed release");
    expect(byoDocRaw).toContain(`${REPO_URL}/tree/main/examples/byo-agents`);
    expect(byoDocRaw).toContain(`${REPO_URL}/blob/main/examples/byo-agents/README.md`);
    expect(byoDocRaw).toContain(`${REPO_URL}/blob/main/${HOSTED_SKILL_REPO_PATH}`);
    for (const match of byoDocRaw.matchAll(/https:\/\/github\.com\/Papi94\/frog-farm-xyz\/(?:blob|tree)\/main\/([^\s)]+)/g)) {
      expect(existsSync(path.join(REPO_ROOT, match[1])), `Expected doc GitHub path on disk: ${match[1]}`).toBe(true);
    }
    const { blocks: byoDocBlocks } = parseMarkdown(byoDocRaw);
    expect(blocksToPlainText(byoDocBlocks).split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(350);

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
      "apps/web/src/config/repo.ts",
      "apps/web/src/lib/byoTemplates.ts",
      "apps/web/src/lib/farmhandRoster.ts",
      "apps/web/src/components/AgentsSubnav.tsx",
      "apps/web/src/components/byo/ByoPanel.tsx",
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
