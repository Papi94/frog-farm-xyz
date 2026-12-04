import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { hederaTestnetConfig } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import type { HireSnapshot } from "@/farmhands/settings/chainFacts";
import { TRENCH_DIGGER_DEFAULT_EXIT } from "@/farmhands/settings/validation";
import type { VaultState } from "@/lib/chainReads";
import { formatTokenAmount } from "@/lib/format";
import {
  buildSignedHirePlan,
  createInitialHireDraft,
  TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS,
  type HireSettingsDraft,
  type SignedHirePlan,
} from "@/lib/hireSettings";
import { buildSetupPreview } from "@/lib/preview";
import { routesByHash } from "@/lib/wizard";
import {
  extractSignedPlanView,
  HireWorkspace,
  isMetaMaskCancelError,
  type HireReviewSnapshot,
  type HireWorkspaceProps,
} from "./HireWorkspace";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const VAULT = "0xc27e111111111111111111111111111111111272" as Address;
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const NOW_SECONDS = 1_796_380_000n;

const registry = getHireRegistry(hederaTestnetConfig);
const stable = registry.settlement!;
const wbtc = registry.assets.find((asset) => asset.symbol === "tWBTC") ?? registry.assets[0];
const operator = hederaTestnetConfig.farmhandOperator!;

function makeSnapshot(): HireSnapshot {
  return {
    blockNumber: 43_922_302n,
    nowSeconds: NOW_SECONDS,
    owner: OWNER,
    vault: VAULT,
    operator,
    firstGrantId: 1n,
    prices: new Map([
      [stable.address.toLowerCase(), { answer: 100_000_000n, decimals: 8, updatedAt: NOW_SECONDS - 120n }],
      [wbtc.address.toLowerCase(), { answer: 5_297_610_000_000n, decimals: 8, updatedAt: NOW_SECONDS - 120n }],
    ]),
    stableBalance: 500_000_000n,
    operatorGasBalance: 10_000_000_000_000_000_000n,
    checks: [],
  };
}

function makeVaultState(): VaultState {
  return {
    address: VAULT,
    owner: OWNER,
    nextGrantId: 1n,
    grants: [],
    omittedGrants: 0n,
    tokens: [
      {
        address: stable.address,
        symbol: stable.symbol,
        decimals: stable.decimals,
        balance: 500_000_000n,
        config: {
          allowed: true,
          oracleCheckDisabled: false,
          feed: stable.feed.address,
          maxSpreadBps: 100,
          maxStaleness: 90_000,
        },
        usdValue: 500,
        unitUsd: 1,
      },
      {
        address: wbtc.address,
        symbol: wbtc.symbol,
        decimals: wbtc.decimals,
        balance: 0n,
        config: {
          allowed: true,
          oracleCheckDisabled: false,
          feed: wbtc.feed.address,
          maxSpreadBps: 100,
          maxStaleness: 90_000,
        },
        usdValue: 0,
        unitUsd: 52_976.1,
      },
    ],
    adapters: [],
    nowSeconds: NOW_SECONDS,
  };
}

function makeProps(
  draft: HireSettingsDraft,
  overrides: Partial<HireWorkspaceProps> = {},
): HireWorkspaceProps {
  return {
    config: hederaTestnetConfig,
    vaultName: "0xc27e…1272",
    state: makeVaultState(),
    account: OWNER,
    ownerActions: true,
    knownOperator: operator,
    customOperatorAddress: "",
    onCustomOperatorChange: () => {},
    draft,
    onDraftChange: () => {},
    currentSettingsState: { kind: "none" },
    review: null,
    reviewing: false,
    acknowledged: false,
    onAcknowledgedChange: () => {},
    onBuildReview: () => {},
    onSign: () => {},
    txState: { status: "idle" },
    txBusy: false,
    inFlightPhase: false,
    completion: null,
    checkingAgain: false,
    onCheckAgain: () => {},
    onReset: () => {},
    nextLinks: {
      primary: { label: "Open your vault", href: `/vault?vault=${VAULT}` },
      secondary: { label: "View activity", href: `/activity?vault=${VAULT}` },
    },
    ...overrides,
  };
}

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

function buildReviewFromPlan(plan: SignedHirePlan, estimatedFee = "0.06 HBAR"): HireReviewSnapshot {
  const preview = buildSetupPreview(
    {
      adapter: registry.adapter!.address,
      adapterEnabled: true,
      tokens: plan.tokenSettings,
      grants: plan.grants.map((g) => g.params),
    },
    {
      chainId: hederaTestnetConfig.id,
      chainName: hederaTestnetConfig.name,
      vault: VAULT,
      nowSeconds: NOW_SECONDS,
      tokenMeta: (addr) =>
        addr.toLowerCase() === stable.address.toLowerCase()
          ? { symbol: stable.symbol, decimals: stable.decimals }
          : { symbol: wbtc.symbol, decimals: wbtc.decimals },
      feedLabel: () => "Chainlink USD",
      adapterLabel: () => registry.adapter!.label,
      routesByHash: routesByHash(plan.grants),
      firstGrantId: plan.firstGrantId,
      existingGrants: [],
    },
  );
  return {
    key: "test",
    errors: [],
    warnings: [],
    preview,
    simulation: { ok: true },
    checks: plan.checks,
    limitsStatement: plan.limits.statement,
    plan,
    transaction: plan.transaction,
    canSign: true,
    estimatedFee,
  };
}

describe("HireWorkspace U1 goal-first plan parity", () => {
  it("renders Trench Digger Hold (Default) with every number strictly matching buildSignedHirePlan", () => {
    const draft = createInitialHireDraft({
      farmhand: "trench-digger",
      stable,
      initialAssets: [wbtc],
    });
    expect(draft.exit).toEqual(TRENCH_DIGGER_DEFAULT_EXIT);

    const plan = buildSignedHirePlan({
      mode: "hire",
      draft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    expect(plan.grants).toHaveLength(1);
    expect(plan.grants[0].side).toBe("buy");

    const view = extractSignedPlanView(plan, registry);
    expect(view).not.toBeNull();

    const html = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(draft, { signedPlan: plan })),
    );
    const text = stripTags(html);

    const expectedBuyCap = formatTokenAmount(
      plan.grants[0].params.maxAmountPerTrade,
      stable.decimals,
      stable.symbol,
    );
    const expectedBuyBudget = formatTokenAmount(
      plan.grants[0].params.totalBudget,
      stable.decimals,
      stable.symbol,
    );

    expect(text).toContain("Vault 0xc27e…1272");
    expect(text).not.toMatch(/main meadow/i);
    expect(text).toContain("What happens to my money");
    expect(text).toContain("How much should Trench Digger manage?");
    expect(text).toContain("How careful?");
    expect(text).toContain("How should it end?");
    expect(text).toContain("How long?");
    expect(html.match(/aria-label="Plan length"/g)).toHaveLength(1);
    const carefulGroup = html.match(/aria-label="How careful should this plan be"[\s\S]*?<\/fieldset>/);
    expect(carefulGroup).not.toBeNull();
    expect(stripTags(carefulGroup![0])).not.toMatch(/\b(?:14|30|60) days\b/);
    expect(text).toContain("Default");
    expect(text).not.toContain("Recommended");
    expect(text).toContain("1 buy-only permission");
    expect(text).toContain(expectedBuyCap);
    expect(text).toContain(expectedBuyBudget);
    expect(text).toContain("Your vault's hard limit: at most 8 trades every 6 hours, about $50.00 per trade at today's prices.");
    expect(text).toContain("Trench Digger's own rule: at most 2 buys a day.");
    expect(text).toContain(plan.limits.statement);
    expect(text).toContain(plan.transaction.settingsHash);
    expect(text).toContain(view!.howItEndsLine);
    expect(text).toContain("Before MetaMask opens");
    expect(text).toContain("Funds leaving your vault right now: none");
  });

  it("renders Trench Digger Take profit (+10%, 50%, stop and +20%, 25%, repeat) matching exact signed grants and catalog endings", () => {
    const base = createInitialHireDraft({
      farmhand: "trench-digger",
      stable,
      initialAssets: [wbtc],
    });

    const tpStopDraft: HireSettingsDraft = {
      ...base,
      exit: TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS,
    };
    const tpStopPlan = buildSignedHirePlan({
      mode: "hire",
      draft: tpStopDraft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    expect(tpStopPlan.grants).toHaveLength(2);
    const buyGrant = tpStopPlan.grants.find((g) => g.side === "buy")!;
    const sellGrant = tpStopPlan.grants.find((g) => g.side === "sell")!;

    const stopHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(tpStopDraft, { signedPlan: tpStopPlan })),
    );
    const stopText = stripTags(stopHtml);

    expect(stopText).toContain("Sells 50% of its tWBTC once it is up 10% on cost, then stops buying tWBTC.");
    expect(stopText).toContain("2 permissions");
    expect(stopText).toContain(
      "Your vault's hard limit: at most 16 trades every 6 hours, about $550.00 per trade at today's prices. Trench Digger's own rule: at most 2 buys a day.",
    );
    // Exact unrounded USD figure stays only in Read the fine print, never in the plain agreement box.
    const agreementMatch = stopHtml.match(/aria-label="Exact agreement"[\s\S]*?<\/div>/);
    expect(agreementMatch).not.toBeNull();
    expect(stripTags(agreementMatch![0])).not.toContain("$550.00052");
    expect(stopText).toContain(tpStopPlan.limits.statement);
    expect(stopText).toContain(
      formatTokenAmount(buyGrant.params.maxAmountPerTrade, stable.decimals, stable.symbol),
    );
    expect(stopText).toContain(
      formatTokenAmount(buyGrant.params.totalBudget, stable.decimals, stable.symbol),
    );
    expect(stopText).toContain(
      formatTokenAmount(sellGrant.params.maxAmountPerTrade, wbtc.decimals, wbtc.symbol),
    );
    expect(stopText).toContain(
      formatTokenAmount(sellGrant.params.totalBudget, wbtc.decimals, wbtc.symbol),
    );
    expect(stopText).toContain(tpStopPlan.limits.statement);
    expect(stopText).toContain(tpStopPlan.transaction.settingsHash);

    const tpRepeatDraft: HireSettingsDraft = {
      ...base,
      exit: { mode: "takeProfit", upPct: 20, sellSharePct: 25, after: "repeat" },
    };
    const tpRepeatPlan = buildSignedHirePlan({
      mode: "hire",
      draft: tpRepeatDraft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const repeatText = stripTags(
      renderToStaticMarkup(
        createElement(HireWorkspace, makeProps(tpRepeatDraft, { signedPlan: tpRepeatPlan })),
      ),
    );
    expect(repeatText).toContain(
      "Sells 25% of its tWBTC once it is up 20% on cost, then keeps buying dips with the budget left.",
    );
    expect(repeatText).toContain(tpRepeatPlan.transaction.settingsHash);
  });

  it("renders Weathervane Hold (Default) and Exit-to-cash matching buildSignedHirePlan and catalog plan-exit codes", () => {
    const holdDraft = createInitialHireDraft({
      farmhand: "weathervane",
      stable,
      initialAssets: [wbtc],
    });
    expect(holdDraft.onPark).toBe("hold");

    const holdPlan = buildSignedHirePlan({
      mode: "hire",
      draft: holdDraft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const buyGrant = holdPlan.grants.find((g) => g.side === "buy")!;
    const sellGrant = holdPlan.grants.find((g) => g.side === "sell")!;

    const holdHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(holdDraft, { signedPlan: holdPlan })),
    );
    const holdText = stripTags(holdHtml);
    expect(holdText).toContain("How much should Weathervane manage?");
    expect(holdText).toContain("How long?");
    expect(holdHtml.match(/aria-label="Plan length"/g)).toHaveLength(1);
    const wvCarefulGroup = holdHtml.match(/aria-label="How careful should this plan be"[\s\S]*?<\/fieldset>/);
    expect(wvCarefulGroup).not.toBeNull();
    expect(stripTags(wvCarefulGroup![0])).not.toMatch(/\b(?:14|30|60) days\b/);
    expect(holdText).toContain(
      "Your vault's hard limit: at most 16 trades every 6 hours, about $100.00 per trade at today's prices. Weathervane's own rule: only trades when the 50-day trend crosses your 3% band.",
    );
    expect(holdText).toContain("Default");
    expect(holdText).not.toContain("Recommended");
    expect(holdText).toContain(
      "If Weathervane parks at your loss stop, it stops trading and your tWBTC stays in your vault.",
    );
    expect(holdText).toContain(
      formatTokenAmount(buyGrant.params.maxAmountPerTrade, stable.decimals, stable.symbol),
    );
    expect(holdText).toContain(
      formatTokenAmount(buyGrant.params.totalBudget, stable.decimals, stable.symbol),
    );
    expect(holdText).toContain(
      formatTokenAmount(sellGrant.params.maxAmountPerTrade, wbtc.decimals, wbtc.symbol),
    );
    expect(holdText).toContain(holdPlan.limits.statement);
    expect(holdText).toContain(holdPlan.transaction.settingsHash);

    const cashDraft: HireSettingsDraft = { ...holdDraft, onPark: "exit-to-cash" };
    const cashPlan = buildSignedHirePlan({
      mode: "hire",
      draft: cashDraft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const cashText = stripTags(
      renderToStaticMarkup(
        createElement(HireWorkspace, makeProps(cashDraft, { signedPlan: cashPlan })),
      ),
    );
    expect(cashText).toContain(
      "If Weathervane parks at your loss stop, it sells your tWBTC for tUSDC, then stops trading.",
    );
    expect(cashText).toContain(cashPlan.transaction.settingsHash);
  });

  it("renders D5 Replace headline, single-tx revoke note, and Stop fallback when a hosted Farmhand is active", () => {
    const draft = createInitialHireDraft({
      farmhand: "trench-digger",
      stable,
      initialAssets: [wbtc],
    });
    const plan = buildSignedHirePlan({
      mode: "hire",
      draft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [2n, 5n],
      replaceGrantIds: [2n, 5n],
    });

    const text = stripTags(
      renderToStaticMarkup(
        createElement(
          HireWorkspace,
          makeProps(draft, {
            signedPlan: plan,
            activeHostedFarmhand: {
              farmhand: "weathervane",
              name: "Weathervane",
              grantCount: 2,
              grantIds: [2n, 5n],
              onStop: () => {},
            },
          }),
        ),
      ),
    );

    expect(text).toContain("Replace Weathervane with Trench Digger");
    expect(text).toContain("Replaces 2 active permissions in the same transaction");
    expect(text).toContain("One-signature replace");
    expect(text).toContain("Stop Weathervane");
  });

  it("shows Before MetaMask opens fee and renders the MetaMask cancel line exactly once beside Sign", () => {
    expect(isMetaMaskCancelError("User rejected the request.")).toBe(true);
    expect(isMetaMaskCancelError("Execution reverted")).toBe(false);

    const draft = createInitialHireDraft({
      farmhand: "trench-digger",
      stable,
      initialAssets: [wbtc],
    });
    const plan = buildSignedHirePlan({
      mode: "hire",
      draft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const review = buildReviewFromPlan(plan, "0.06 HBAR");

    const html = renderToStaticMarkup(
      createElement(
        HireWorkspace,
        makeProps(draft, {
          signedPlan: plan,
          review,
          acknowledged: true,
          txState: { status: "failed", error: "User rejected the request." },
        }),
      ),
    );
    const text = stripTags(html);

    expect(text).toContain("Before MetaMask opens");
    expect(text).toContain("about 0.06 HBAR");
    expect(text).toContain("Funds leaving your vault right now: none");
    const cancelMatches = text.match(/You cancelled in MetaMask\. Nothing was sent\./g) ?? [];
    expect(cancelMatches).toHaveLength(1);
    expect(text).not.toContain("User rejected the request.");
  });

  it("renders Blue Chip read-only preview with Back to plans on chain, BYO slot, and confirmed HireWakeupScene without Hire another Farmhand", () => {
    const blueChipDraft = createInitialHireDraft({
      farmhand: "blue-chip",
      stable,
      initialAssets: [wbtc],
    });
    const blueChipText = stripTags(
      renderToStaticMarkup(createElement(HireWorkspace, makeProps(blueChipDraft))),
    );
    expect(blueChipText).toContain("Back to plans on Hedera testnet");
    expect(blueChipText).toContain("Base mainnet later");
    expect(blueChipText).not.toContain("Review permissions");

    const customDraft = createInitialHireDraft({
      farmhand: "custom",
      stable,
      initialAssets: [wbtc],
    });
    const customHtml = renderToStaticMarkup(createElement(HireWorkspace, makeProps(customDraft)));
    const customText = stripTags(customHtml);
    expect(customText).toContain("Bring your own agent");
    expect(customText).toContain("Pair your agent");
    expect(customText).toContain("Your own agent · Not run by Frog Farm");

    const tdDraft = createInitialHireDraft({
      farmhand: "trench-digger",
      stable,
      initialAssets: [wbtc],
    });
    const doneHtml = renderToStaticMarkup(
      createElement(
        HireWorkspace,
        makeProps(tdDraft, {
          completion: {
            kind: "confirmed",
            hash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex,
            grants: [],
            operatorName: "Trench Digger",
            farmhandSlug: "trench-digger",
            isKnownFarmhand: true,
            settingsHash: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Hex,
            settingsBound: true,
            assetCount: 1,
          },
        }),
      ),
    );
    const doneText = stripTags(doneHtml);
    expect(doneText).toContain("Open your vault");
    expect(doneText).not.toMatch(/hire another farmhand/i);
  });
});

describe("U1 signing guard, Q1 copy rules, and token-only CSS", () => {
  const U1_FILES = [
    "apps/web/src/components/HireWorkspace.tsx",
    "apps/web/src/screens/PermissionsScreen.tsx",
    "apps/web/src/screens/FarmhandsScreen.tsx",
  ] as const;

  it("keeps every hosted hire routed through prepareSignedHire and requireHireSigningReview", () => {
    const permissionsSrc = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/screens/PermissionsScreen.tsx"),
      "utf8",
    );
    const hooksSrc = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/farmhands/settings/hooks.ts"),
      "utf8",
    );
    const farmhandsSrc = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/screens/FarmhandsScreen.tsx"),
      "utf8",
    );
    expect(permissionsSrc).toContain("hire.prepareSignedHire(");
    expect(permissionsSrc).toContain("hire.sign(");
    expect(permissionsSrc).not.toContain("hire.prepareHire(");
    expect(hooksSrc).toContain("requireHireSigningReview(");
    expect(farmhandsSrc).toContain('@/components/byo/ByoPanel');
  });

  it("satisfies every Q1 copy rule across HireWorkspace, PermissionsScreen, and FarmhandsScreen", () => {
    const proseRules: ReadonlyArray<readonly [string, RegExp]> = [
      ["parentheses", /[()]/],
      ["em or en dash", /[—–]/],
      ["safety claim", /\bsafe(?:ly)?\b/i],
      ["recommendation", /\brecommended\b/i],
      ["APY", /\bAPY\b/i],
      ["hype", /\b(?:guaranteed|risk[-\s]+free|AI-powered)\b/i],
      ["AI mention", /\bAI\b/],
      ["hire another farmhand", /\bhire another farmhand\b/i],
    ];
    const codeAttribute =
      /^(?:className|style|id|key|ref|href|src|srcSet|media|d|transform|patternTransform|viewBox|clipPath|fill|stroke|htmlFor|role|data-.+|aria-(?:controls|describedby|labelledby)|list|inputMode|type|name|target|rel)$/;

    const failures: string[] = [];

    for (const relPath of U1_FILES) {
      const fullPath = path.join(REPO_ROOT, relPath);
      const source = readFileSync(fullPath, "utf8");
      const parsed = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
        if (ts.isJsxAttribute(node)) {
          const attrName = node.name.getText(parsed);
          if (codeAttribute.test(attrName)) return;
        }
        if (ts.isTemplateExpression(node)) {
          const text = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("…").trim();
          for (const [label, pattern] of proseRules) {
            if (pattern.test(text)) failures.push(`${relPath} [${label}] ${text}`);
          }
        } else if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
          const parent = node.parent;
          const isCodeId =
            ("name" in parent && parent.name === node) ||
            (ts.isCaseClause(parent) && parent.expression === node) ||
            (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
            (ts.isBinaryExpression(parent) && /^(?:===?|!==?)$/.test(parent.operatorToken.getText(parsed)));
          if (!isCodeId) {
            const text = node.text.replace(/\s+/g, " ").trim();
            if (text) {
              for (const [label, pattern] of proseRules) {
                if (pattern.test(text)) failures.push(`${relPath} [${label}] ${text}`);
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };

      visit(parsed);
    }

    expect(failures, failures.join("\n")).toEqual([]);
  });

  it("keeps the added U1 goal-first hire CSS section in game.css strictly token-only", () => {
    const css = readFileSync(path.join(REPO_ROOT, "apps/web/src/styles/game.css"), "utf8");
    const startMarker = "Goal-First Hire Story, Plain Questions & Ending Picker (U1)";
    const endMarker = "Reduced Motion & Accessibility Safety";
    const start = css.indexOf(startMarker);
    const end = css.indexOf(endMarker, start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = css.slice(start, end);

    expect(section).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(section).not.toMatch(/\brgba?\s*\(/i);
    expect(section).not.toMatch(/\bbox-shadow\s*:/i);
  });
});
