import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { buildPrimaryNavItems } from "@/components/AppShell";
import { TrustStrip } from "@/components/TrustStrip";
import { chainConfigs, getChainConfig } from "@/config/chains";
import { SCREENS } from "@/config/routes";
import {
  BYO_TEMPLATES_README_PATH,
  HOSTED_SKILL_PATH,
  STRATEGY_TEMPLATES,
  protectionsHref,
  repoBlobUrl,
} from "@/lib/byoTemplates";
import { STRATEGY_ROSTER } from "@/lib/farmhandRoster";
import { AgentsHubView } from "./AgentsHubScreen";
import { AgentTemplatesView } from "./AgentTemplatesScreen";
import { FarmhandsBody } from "./FarmhandsScreen";
import { HomeHeroStage } from "./FarmMapScreen";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const VAULT = "0xeA9B64646F18E6fe5970A294Cd92A988E452Fa57" as Address;
const hedera = getChainConfig(296)!;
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

  it("renders AgentTemplatesView with OpenCode (--standalone), Claude Code, 3 strategies, repo paths, hosted skill, and zero secrets", () => {
    const html = renderToStaticMarkup(createElement(AgentTemplatesView, { vault: VAULT }));
    const text = stripTags(html);

    expect(text).toContain("Template agents");
    expect(text).toContain("OpenCode starter");
    expect(text).toContain("Claude Code starter");
    expect(text).toContain("opencode --standalone");
    expect(text).toContain("opencode run --standalone");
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

    // Hosted skill and PR #77 repository links
    expect(html).toContain(HOSTED_SKILL_PATH);
    expect(html).toContain(repoBlobUrl(BYO_TEMPLATES_README_PATH));
    expect(html).toContain(repoBlobUrl("examples/byo-agents/opencode/opencode.json"));
    expect(html).toContain(repoBlobUrl("examples/byo-agents/opencode/AGENTS.md"));
    expect(html).toContain(repoBlobUrl("examples/byo-agents/claude-code/.mcp.json"));
    expect(html).toContain(repoBlobUrl("examples/byo-agents/claude-code/CLAUDE.md"));
    for (const strategy of STRATEGY_TEMPLATES) {
      expect(html).toContain(repoBlobUrl(strategy.repoPath));
    }

    // Zero secrets or host home paths
    expect(text).not.toMatch(/0x[a-fA-F0-9]{64}/);
    expect(text).not.toMatch(/\/Users\/|\/home\//);

    // Trust strip links to Protections
    expect(html).toContain(`/vault?vault=${VAULT}&amp;tab=protections`);
  });

  it("frames built-in Farmhands as Ready-made agents with How it works links to their rules", () => {
    const html = renderToStaticMarkup(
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
    const text = stripTags(html);

    expect(text).toContain("Ready-made agents");
    expect(text).toContain("Choose a ready-made agent");
    expect(text).toContain("How it works");
    expect(html).toContain(`/configure?vault=${VAULT}`);
    expect(html).toContain("/docs/the-agents");
    expect(html).toContain(`/agents/templates?vault=${VAULT}#trend-follower`);
    expect(html).toContain(`/vault?vault=${VAULT}&amp;tab=protections`);
  });

  it("renders AgentsHubView and TrustStrip with vault-carried Protections links", () => {
    const hubHtml = renderToStaticMarkup(
      createElement(AgentsHubView, {
        config: hedera,
        vault: VAULT,
        vaultName: "Main vault",
        activePermissionCount: 1,
      }),
    );
    const hubText = stripTags(hubHtml);

    expect(hubText).toContain("Agents");
    expect(hubText).toContain("Pair your agent");
    expect(hubText).toContain("Starter templates");
    expect(hubText).toContain("Ready-made agents");
    expect(hubText).toContain("Your keys, your vault");
    expect(hubText).toContain("Limits enforced on-chain");
    expect(hubText).toContain("Every action signed");
    expect(hubText).toContain("Revoke anytime");
    expect(hubHtml).toContain(`/vault?vault=${VAULT}&amp;tab=protections`);

    // Fallback without vault still points to Protections
    expect(protectionsHref(undefined)).toBe("/vault?tab=protections");
    const stripNoVault = renderToStaticMarkup(createElement(TrustStrip, { compact: true }));
    expect(stripNoVault).toContain("/vault?tab=protections");
  });

  it("keeps apps/web/src/styles/byo-home.css strictly token-only with zero hardcoded colors", () => {
    const css = readFileSync(path.join(REPO_ROOT, "apps/web/src/styles/byo-home.css"), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(stripped).not.toMatch(/\brgba?\s*\(/i);
    expect(stripped).not.toMatch(/\bhsla?\s*\(/i);
  });
});
