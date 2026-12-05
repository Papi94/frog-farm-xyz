import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { AgentsSubnav, buildAgentsSubnavItems } from "@/components/AgentsSubnav";
import { ByoPanel, readManifestNetworks } from "@/components/byo";
import { TrustStrip } from "@/components/TrustStrip";
import { chainConfigs, getChainConfig } from "@/config/chains";
import { HOSTED_SKILL_REPO_PATH, HOSTED_SKILL_URL, REPO_URL, buildByoQuickSteps, protectionsHref } from "@/lib/byoTemplates";
import { blocksToPlainText, parseMarkdown } from "@/docs/markdown";
import { STRATEGY_ROSTER, farmhandAvailabilityStatus } from "@/lib/farmhandRoster";
import { AgentsHubView } from "./AgentsHubScreen";
import { AgentTemplatesView, copyToClipboard } from "./AgentTemplatesScreen";
import { resolveSelectedFarmhand } from "./FarmhandsScreen";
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
});
