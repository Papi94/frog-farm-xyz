import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { decodeFunctionData, encodeFunctionResult, numberToHex, type Address, type Hex, type TransactionReceipt } from "viem";
import { describe, expect, it, vi } from "vitest";
import { aggregatorV3Abi, frogVaultAbi } from "@/abi";
import { baseConfig, hederaTestnetConfig, type ChainConfig } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import type { HireSnapshot } from "@/farmhands/settings/chainFacts";
import { prepareHireReview, unboundedPriceChecks, type HireReview, type HireScope } from "@/farmhands/settings/prepare";
import { captureHireSigningApproval, requireHireSigningReview } from "@/farmhands/settings/signing";
import { readFarmhandSettings, TRENCH_DIGGER_DEFAULT_EXIT } from "@/farmhands/settings/validation";
import { decodeSettingsTransaction } from "@/farmhands/settings/transaction";
import settingsVectors from "../../../../schemas/farmhands/vectors.json";
import unboundedMainnetFixture from "../../../../schemas/examples/farmhands/trench-digger.v2/rules/unbounded-price-mainnet.json";
import unboundedTestnetFixture from "../../../../schemas/examples/farmhands/trench-digger.v2/rules/unbounded-price-testnet.json";
import unboundedGuardedFixture from "../../../../schemas/examples/farmhands/trench-digger.v2/rules/unbounded-price-mainnet-guarded.json";
import type { VaultState } from "@/lib/chainReads";
import { formatTokenAmount } from "@/lib/format";
import {
  applyHirePreset,
  buildCanonicalSettings,
  buildHireContractHeadline,
  buildSignedHirePlan,
  createInitialHireDraft,
  deriveBasketAssetChecks,
  TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS,
  type HireSettingsDraft,
  type SignedHirePlan,
} from "@/lib/hireSettings";
import { ORACLE_CHECK_REQUIRED_TEXT } from "@/lib/priceCheck";
import { hireReadClient } from "@/farmhands/settings/chainFacts";
import { resolveDefaultHireFarmhand } from "@/screens/PermissionsScreen";
import { buildSetupPreview } from "@/lib/preview";
import { executeTx, type TxState } from "@/lib/tx";
import { buildSetupCalls, encodeMulticall } from "@/lib/vaultCalls";
import { routesByHash } from "@/lib/wizard";
import {
  buildConfirmedFromUnconfirmed,
  buildCustomBuiltReview,
  buildHostedBuiltReview,
  executeHireSign,
  type BuiltHireReview,
} from "@/screens/hireSignFlow";
import {
  applyBasketCoinToggle,
  basketAssetBadge,
  BasketPriceGuidance,
  extractSignedPlanView,
  PRICE_CHECK_OFF_DETAIL,
  formatDisplayTokenAmount,
  hireCheckStatusBadge,
  hireReviewChecksBadge,
  HireWorkspace,
  isMetaMaskCancelError,
  nextRadioIndex,
  parseSlippagePercentInput,
  selectHireComfort,
  syncPendingReviewFocus,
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
    // One pace, split into the Farmhand's own rule and the vault's signed limit, both from the signed plan.
    expect(text).toContain("Trench Digger's rule: at most 2 buys a day, 12 hours apart.");
    expect(text).toContain(
      `Your vault's hard limit: ${plan.grants[0].params.maxExecutionsPerWindow} buys in each ${plan.grants[0].params.windowSeconds / 3600}-hour window.`,
    );
    expect(text).toContain(`Vault limit ${plan.grants[0].params.maxExecutionsPerWindow} buys / ${plan.grants[0].params.windowSeconds / 3600}h`);
    expect(text).not.toContain("Waits 12h between buys");
    // The price check is stated as the pair total with the per-token detail.
    const stableSpread = plan.tokenSettings[0].config.maxSpreadBps;
    const assetSpread = plan.tokenSettings[1].config.maxSpreadBps;
    expect(text).toContain(
      `Price check: up to ${(stableSpread + assetSpread) / 100}% below Chainlink for the pair. That is ${stableSpread / 100}% per token.`,
    );
    expect(text).not.toMatch(/within \d+\.\d+% spread/);
    expect(text).not.toMatch(/HONEST RISK|Zero sell|sell permit\b/);
    // Above the raw calldata, one plain sentence decoded from the exact signed calls.
    expect(text).toContain(
      "One call to your own vault: enable the swap adapter, set 2 tokens and their price checks and create 1 permission with caps, budget, rate limit and end date. It also records the Farmhand settings. No token approval. No ownership change. No value sent.",
    );
    // Vault 6-hour hard ceiling lives in Read the fine print, not mixed into the plain Exact agreement box.
    const tdHoldAgreement = stripTags(
      html.match(/aria-label="Exact agreement"[\s\S]*?<div class="permit-simple-controls"/)![0],
    );
    expect(tdHoldAgreement).not.toContain("At most 8 trades every 6 hours");
    expect(text).toContain("Vault hard ceiling");
    expect(text).toContain("At most 8 trades every 6 hours, about $50.00 per trade at today's prices.");
    expect(text).toContain(plan.limits.statement);
    expect(text).toContain(plan.transaction.settingsHash);
    expect(text).toContain(view!.howItEndsLine);
    expect(text).toContain("Before your wallet opens");
    expect(text).toContain("Funds leaving your vault right now: none");
    expect(text).toContain("Major-news pause · On");
    expect(text).toContain("Pauses new buys around major news.");
    expect(text).not.toMatch(/News Gate/i);
    expect(html).not.toContain("Expiry · days from now");
    expect(html).toContain('aria-readonly="true"');
    expect(html).toContain('value="30 days"');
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
    expect(stopText).toContain("Trench Digger's rule: at most 2 buys a day, 12 hours apart.");
    // Exact unrounded USD figure, 8-decimal sell caps, and vault 6-hour ceiling stay in Read the fine print.
    const agreementMatch = stopHtml.match(/aria-label="Exact agreement"[\s\S]*?<div class="permit-simple-controls"/);
    expect(agreementMatch).not.toBeNull();
    const agreementText = stripTags(agreementMatch![0]);
    expect(agreementText).not.toContain("$550.00052");
    expect(agreementText).not.toContain("At most 16 trades every 6 hours");
    expect(agreementText).toContain(
      formatDisplayTokenAmount(sellGrant.params.maxAmountPerTrade, wbtc.decimals, wbtc.symbol),
    );
    expect(agreementText).toContain(
      formatDisplayTokenAmount(sellGrant.params.totalBudget, wbtc.decimals, wbtc.symbol),
    );
    expect(stopText).toContain("At most 16 trades every 6 hours, about $550.00 per trade at today's prices.");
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
      "Weathervane's rule: only trades when the 50-day trend crosses your 3% band.",
    );
    expect(holdText).toContain(
      "At most 16 trades every 6 hours, about $100.00 per trade at today's prices.",
    );
    expect(holdText).toContain("Default");
    expect(holdText).not.toContain("Recommended");
    expect(holdText).toContain(
      "If your loss stop trips, Weathervane stops trading. Your tWBTC stays in your vault.",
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
      "If your loss stop trips, Weathervane sells your tWBTC for tUSDC, then stops trading.",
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
    expect(text).toContain("Replaces Weathervane's 2 active permissions in the same transaction");
    expect(text).toContain("One Farmhand works per vault. Signing replaces Weathervane's 2 permissions");
    // The banner no longer repeats the card body.
    expect(text).toContain("Weathervane is working on this vault now.");
    expect(text).not.toContain("Signing below replaces");
    expect(text).toContain("One-signature replace");
    expect(text).toContain("Stop Weathervane");
  });

  it("shows Before your wallet opens fee and renders the MetaMask cancel line exactly once beside Sign", () => {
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

    expect(text).toContain("Before your wallet opens");
    expect(text).toContain("about 0.06 HBAR");
    expect(text).toContain("Funds leaving your vault right now: none");
    const cancelMatches = text.match(/You cancelled in your wallet\. Nothing was sent\./g) ?? [];
    expect(cancelMatches).toHaveLength(1);
    expect(text).not.toContain("User rejected the request.");
    // The Transaction review section itself is focusable so programmatic focus lands on it.
    expect(html).toMatch(/<section class="permit-review" tabindex="-1" aria-label="Transaction review">/);

    // Behavioural review scroll + focus transitions: never steals focus unprompted, focuses on reviewing and resolution.
    const scrollIntoView = vi.fn();
    const focus = vi.fn();
    const panel = { scrollIntoView, focus };

    // Idle prop update with pending=false must not scroll or steal focus.
    expect(
      syncPendingReviewFocus({ pending: false, reviewing: false, hasReview: true, hasError: false, panel }),
    ).toBe(false);
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();

    // User clicks Review -> reviewing starts: scrolls & focuses panel, keeps pending until review finishes.
    let pending = syncPendingReviewFocus({
      pending: true,
      reviewing: true,
      hasReview: false,
      hasError: false,
      panel,
    });
    expect(pending).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });

    // Review resolves -> scrolls & focuses panel again, then clears pending.
    pending = syncPendingReviewFocus({
      pending,
      reviewing: false,
      hasReview: true,
      hasError: false,
      panel,
    });
    expect(pending).toBe(false);
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(focus).toHaveBeenCalledTimes(2);

    // Error resolution also focuses the panel and clears pending.
    expect(
      syncPendingReviewFocus({ pending: true, reviewing: false, hasReview: false, hasError: true, panel }),
    ).toBe(false);
    expect(scrollIntoView).toHaveBeenCalledTimes(3);
    expect(focus).toHaveBeenCalledTimes(3);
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
    expect(blueChipText).toContain("Not built yet");
    expect(blueChipText).not.toContain("Review permissions");

    const customDraft = createInitialHireDraft({
      farmhand: "custom",
      stable,
      initialAssets: [wbtc],
    });
    const customHtml = renderToStaticMarkup(createElement(HireWorkspace, makeProps(customDraft)));
    const customText = stripTags(customHtml);
    expect(customText).toContain("Bring your own agent");
    expect(customText).toContain("Paste one prompt");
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

  it("renders per-asset exact limits for multi-asset Trench Digger plans without summing sell budgets across different tokens", () => {
    const tWethToken = {
      address: "0x2222222222222222222222222222222222222222" as Address,
      symbol: "tWETH",
      name: "Test Wrapped Ether",
      decimals: 18,
      kind: "test" as const,
      feed: {
        address: "0x3333333333333333333333333333333333333333" as Address,
        description: "Chainlink ETH / USD",
        decimals: 8,
        heartbeatSeconds: 86_400,
      },
    };
    const multiConfig: ChainConfig = {
      ...hederaTestnetConfig,
      tokens: [...hederaTestnetConfig.tokens, tWethToken],
    };
    const multiRegistry = getHireRegistry(multiConfig);
    const multiStable = multiRegistry.settlement!;
    const tWbtc = multiRegistry.assets.find((asset) => asset.symbol === "tWBTC")!;
    const tWeth = multiRegistry.assets.find((asset) => asset.symbol === "tWETH")!;
    expect(tWbtc.decimals).toBe(8);
    expect(tWeth.decimals).toBe(18);

    const multiDraft: HireSettingsDraft = {
      ...createInitialHireDraft({
        farmhand: "trench-digger",
        stable: multiStable,
        initialAssets: [tWbtc, tWeth],
      }),
      expiryDays: 60,
      exit: TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS,
    };
    const multiSnapshot: HireSnapshot = {
      blockNumber: 43_922_302n,
      nowSeconds: NOW_SECONDS,
      owner: OWNER,
      vault: VAULT,
      operator,
      firstGrantId: 1n,
      prices: new Map([
        [multiStable.address.toLowerCase(), { answer: 100_000_000n, decimals: 8, updatedAt: NOW_SECONDS - 60n }],
        [tWbtc.address.toLowerCase(), { answer: 5_297_610_000_000n, decimals: 8, updatedAt: NOW_SECONDS - 60n }],
        [tWeth.address.toLowerCase(), { answer: 250_000_000_000n, decimals: 8, updatedAt: NOW_SECONDS - 60n }],
      ]),
      stableBalance: 1_000_000_000n,
      operatorGasBalance: 10_000_000_000_000_000_000n,
      checks: [],
    };
    const multiPlan = buildSignedHirePlan({
      mode: "hire",
      draft: multiDraft,
      registry: multiRegistry,
      snapshot: multiSnapshot,
      liveGrantIds: [],
    });
    expect(multiPlan.grants).toHaveLength(4);

    const view = extractSignedPlanView(multiPlan, multiRegistry);
    expect(view).not.toBeNull();
    expect(view!.assets).toHaveLength(2);
    // Multi-asset sell totals must NEVER sum raw amounts across distinct token decimals.
    expect(view!.sellCapFormatted).toBeNull();
    expect(view!.sellBudgetFormatted).toBeNull();

    const btcBuy = multiPlan.grants.find((g) => g.side === "buy" && g.params.tokenOut.toLowerCase() === tWbtc.address.toLowerCase())!;
    const btcSell = multiPlan.grants.find((g) => g.side === "sell" && g.params.tokenIn.toLowerCase() === tWbtc.address.toLowerCase())!;
    const ethBuy = multiPlan.grants.find((g) => g.side === "buy" && g.params.tokenOut.toLowerCase() === tWeth.address.toLowerCase())!;
    const ethSell = multiPlan.grants.find((g) => g.side === "sell" && g.params.tokenIn.toLowerCase() === tWeth.address.toLowerCase())!;

    const html = renderToStaticMarkup(
      createElement(
        HireWorkspace,
        makeProps(multiDraft, {
          config: multiConfig,
          signedPlan: multiPlan,
        }),
      ),
    );
    const text = stripTags(html);

    expect(html).toContain('aria-label="Signed limits per asset"');
    expect(html).toContain('value="60 days"');
    expect(text).toContain("tWBTC and tWETH");
    expect(text).toContain(formatTokenAmount(btcBuy.params.maxAmountPerTrade, multiStable.decimals, multiStable.symbol));
    expect(text).toContain(formatTokenAmount(btcBuy.params.totalBudget, multiStable.decimals, multiStable.symbol));
    expect(text).toContain(formatTokenAmount(btcSell.params.maxAmountPerTrade, tWbtc.decimals, tWbtc.symbol));
    expect(text).toContain(formatTokenAmount(btcSell.params.totalBudget, tWbtc.decimals, tWbtc.symbol));
    expect(text).toContain(formatTokenAmount(ethBuy.params.maxAmountPerTrade, multiStable.decimals, multiStable.symbol));
    expect(text).toContain(formatTokenAmount(ethBuy.params.totalBudget, multiStable.decimals, multiStable.symbol));
    expect(text).toContain(formatTokenAmount(ethSell.params.maxAmountPerTrade, tWeth.decimals, tWeth.symbol));
    expect(text).toContain(formatTokenAmount(ethSell.params.totalBudget, tWeth.decimals, tWeth.symbol));
    // Confirm the bogus raw cross-token sum (tWBTC 8-dec + tWETH 18-dec formatted as 8-dec tWBTC) never appears.
    const bogusCrossSum = formatTokenAmount(
      btcSell.params.totalBudget + ethSell.params.totalBudget,
      tWbtc.decimals,
      tWbtc.symbol,
    );
    expect(text).not.toContain(bogusCrossSum);

    // Per-token spread: when tokenSettings carry distinct maxSpreadBps, the price check names each pair total and each token.
    const spreadPlan: SignedHirePlan = {
      ...multiPlan,
      tokenSettings: multiPlan.tokenSettings.map((setting) =>
        setting.token.toLowerCase() === tWeth.address.toLowerCase()
          ? { ...setting, config: { ...setting.config, maxSpreadBps: 125 } }
          : { ...setting, config: { ...setting.config, maxSpreadBps: 50 } },
      ),
    };
    const spreadView = extractSignedPlanView(spreadPlan, multiRegistry);
    expect(spreadView).not.toBeNull();
    expect(spreadView!.allSpreadsEqual).toBe(false);
    expect(spreadView!.spreadPctLabel).toBe("1.25%");
    const spreadText = stripTags(
      renderToStaticMarkup(
        createElement(
          HireWorkspace,
          makeProps(multiDraft, {
            config: multiConfig,
            signedPlan: spreadPlan,
          }),
        ),
      ),
    );
    expect(spreadText).toContain(
      "Price check: up to 1% below Chainlink for tUSDC and tWBTC, 1.75% below Chainlink for tUSDC and tWETH.",
    );
    expect(spreadText).toContain("Per token: 0.5% per token, 0.5% for tUSDC and 1.25% for tWETH.");
    expect(spreadView!.pairSpreads.map((pair) => pair.pairBps)).toEqual([100, 175]);

    // Check-off fixture: with tWETH's price check off, that pair shows the quote or TWAP path, never a Chainlink figure.
    const checkOffPlan: SignedHirePlan = {
      ...spreadPlan,
      tokenSettings: spreadPlan.tokenSettings.map((setting) =>
        setting.token.toLowerCase() === tWeth.address.toLowerCase()
          ? { ...setting, config: { ...setting.config, oracleCheckDisabled: true } }
          : setting,
      ),
    };
    const checkOffView = extractSignedPlanView(checkOffPlan, multiRegistry)!;
    expect(checkOffView.pairSpreads.map((pair) => pair.checkOff)).toEqual([false, true]);
    expect(checkOffView.spreadAgreementSentence).toContain("Price check: up to 1% below Chainlink for the pair. That is 0.5% per token.");
    expect(checkOffView.spreadAgreementSentence).toContain(`Price check: off for tUSDC and tWETH. ${PRICE_CHECK_OFF_DETAIL}`);
    expect(checkOffView.spreadAgreementSentence).not.toContain("1.75%");
  });

  it("restricts Weathervane to one market coin and matches real buildSignedHirePlan sell caps across 8-decimal and 18-decimal assets", () => {
    const tWethToken = {
      address: "0x2222222222222222222222222222222222222222" as Address,
      symbol: "tWETH",
      name: "Test Wrapped Ether",
      decimals: 18,
      kind: "test" as const,
      feed: {
        address: "0x3333333333333333333333333333333333333333" as Address,
        description: "Chainlink ETH / USD",
        decimals: 8,
        heartbeatSeconds: 86_400,
      },
    };
    const multiConfig: ChainConfig = {
      ...hederaTestnetConfig,
      tokens: [...hederaTestnetConfig.tokens, tWethToken],
    };
    const multiRegistry = getHireRegistry(multiConfig);
    const multiStable = multiRegistry.settlement!;
    const tWbtc = multiRegistry.assets.find((asset) => asset.symbol === "tWBTC")!;
    const tWeth = multiRegistry.assets.find((asset) => asset.symbol === "tWETH")!;

    // createInitialHireDraft keeps Weathervane strictly to one coin even when multiple assets exist on the chain.
    const seededWvDraft = createInitialHireDraft({
      farmhand: "weathervane",
      stable: multiStable,
      initialAssets: [tWbtc, tWeth],
    });
    expect(seededWvDraft.basket).toHaveLength(1);
    expect(seededWvDraft.basket[0].symbol).toBe("tWBTC");

    const baseSnapshot: HireSnapshot = {
      blockNumber: 43_922_302n,
      nowSeconds: NOW_SECONDS,
      owner: OWNER,
      vault: VAULT,
      operator,
      firstGrantId: 1n,
      prices: new Map([
        [multiStable.address.toLowerCase(), { answer: 100_000_000n, decimals: 8, updatedAt: NOW_SECONDS - 60n }],
        [tWbtc.address.toLowerCase(), { answer: 5_297_610_000_000n, decimals: 8, updatedAt: NOW_SECONDS - 60n }],
        [tWeth.address.toLowerCase(), { answer: 250_000_000_000n, decimals: 8, updatedAt: NOW_SECONDS - 60n }],
      ]),
      stableBalance: 1_000_000_000n,
      operatorGasBalance: 10_000_000_000_000_000_000n,
      checks: [],
    };

    // buildSignedHirePlan strictly rejects a 2-asset Weathervane draft (weathervane.v2 supports one asset).
    const invalidTwoAssetDraft: HireSettingsDraft = {
      ...seededWvDraft,
      basket: [
        seededWvDraft.basket[0],
        {
          address: tWeth.address,
          symbol: tWeth.symbol,
          decimals: tWeth.decimals,
          targetPct: 60,
          trimAbovePct: 75,
          buyCap: "100",
          buyBudget: "500",
          sellCap: "100",
          sellBudget: "500",
        },
      ],
    };
    expect(() =>
      buildSignedHirePlan({
        mode: "hire",
        draft: invalidTwoAssetDraft,
        registry: multiRegistry,
        snapshot: baseSnapshot,
        liveGrantIds: [],
      }),
    ).toThrow(/Choose exactly one asset for Weathervane/);

    // Real single-asset Weathervane plans built through buildSignedHirePlan for both 8-decimal tWBTC and 18-decimal tWETH.
    for (const coin of [tWbtc, tWeth]) {
      const draft: HireSettingsDraft = {
        ...createInitialHireDraft({
          farmhand: "weathervane",
          stable: multiStable,
          initialAssets: [coin],
        }),
        onPark: "exit-to-cash",
      };
      const plan = buildSignedHirePlan({
        mode: "hire",
        draft,
        registry: multiRegistry,
        snapshot: baseSnapshot,
        liveGrantIds: [],
      });
      expect(plan.grants).toHaveLength(2);
      const buyGrant = plan.grants.find((g) => g.side === "buy")!;
      const sellGrant = plan.grants.find((g) => g.side === "sell")!;
      const expectedBuyCap = formatTokenAmount(buyGrant.params.maxAmountPerTrade, multiStable.decimals, multiStable.symbol);
      const expectedBuyBudget = formatTokenAmount(buyGrant.params.totalBudget, multiStable.decimals, multiStable.symbol);
      const expectedSellCap = formatTokenAmount(sellGrant.params.maxAmountPerTrade, coin.decimals, coin.symbol);
      const expectedSellBudget = formatTokenAmount(sellGrant.params.totalBudget, coin.decimals, coin.symbol);
      const expectedDisplaySellCap = formatDisplayTokenAmount(
        sellGrant.params.maxAmountPerTrade,
        coin.decimals,
        coin.symbol,
      );
      const expectedDisplaySellBudget = formatDisplayTokenAmount(
        sellGrant.params.totalBudget,
        coin.decimals,
        coin.symbol,
      );

      const view = extractSignedPlanView(plan, multiRegistry);
      expect(view).not.toBeNull();
      expect(view!.assets).toHaveLength(1);
      expect(view!.sellCapFormatted).toBe(expectedSellCap);
      expect(view!.sellBudgetFormatted).toBe(expectedSellBudget);
      expect(view!.howItEndsLine).toContain(coin.symbol);

      const html = renderToStaticMarkup(
        createElement(
          HireWorkspace,
          makeProps(draft, {
            config: multiConfig,
            signedPlan: plan,
          }),
        ),
      );
      const text = stripTags(html);
      expect(text).toContain(`Stay in ${coin.symbol} during uptrends`);
      expect(text).toContain(`Holds 60% ${coin.symbol} when trend is up`);
      const endingGroup = stripTags(
        html.match(/aria-label="Weathervane loss-stop outcome"[\s\S]*?<\/fieldset>/)![0],
      );
      expect(endingGroup).toContain(coin.symbol);
      const agreement = stripTags(
        html.match(/aria-label="Exact agreement"[\s\S]*?<\/div>\s*<div class="permit-simple-controls"/)![0],
      );
      expect(agreement).toContain(`Up to ${expectedBuyCap} per buy`);
      expect(agreement).toContain(`${expectedBuyBudget} total buy budget`);
      expect(agreement).toContain(`Sell up to ${expectedDisplaySellCap} per trade, ${expectedDisplaySellBudget} total`);
      // Exact full-precision caps remain inside Read the fine print.
      expect(text).toContain(expectedSellCap);
      expect(text).toContain(expectedSellBudget);
    }

    // Exercise the actual coin-picker toggle path (applyBasketCoinToggle) for Weathervane single-select:
    // clicking a second market coin replaces the first instead of appending a second row, keeping the
    // story and exact agreement valid and signed through buildSignedHirePlan.
    const wvPickedSecond = applyBasketCoinToggle(seededWvDraft, tWeth);
    expect(wvPickedSecond.basket).toHaveLength(1);
    expect(wvPickedSecond.basket[0].symbol).toBe("tWETH");
    // Clicking the already-selected coin keeps it selected rather than leaving an empty basket.
    const wvClickedSame = applyBasketCoinToggle(wvPickedSecond, tWeth);
    expect(wvClickedSame.basket).toHaveLength(1);
    expect(wvClickedSame.basket[0].symbol).toBe("tWETH");

    const wvSwitchedPlan = buildSignedHirePlan({
      mode: "hire",
      draft: wvPickedSecond,
      registry: multiRegistry,
      snapshot: baseSnapshot,
      liveGrantIds: [],
    });
    const wvSwitchedHtml = renderToStaticMarkup(
      createElement(
        HireWorkspace,
        makeProps(wvPickedSecond, {
          config: multiConfig,
          signedPlan: wvSwitchedPlan,
        }),
      ),
    );
    const seedTray = wvSwitchedHtml.match(/<div class="hire-seed-tray"[^>]*aria-label="Available market coins"[\s\S]*?<\/div>/)![0];
    expect(seedTray).toContain('role="radiogroup"');
    expect(seedTray.match(/role="radio"/g)).toHaveLength(2);
    expect(seedTray.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(seedTray.match(/aria-checked="false"/g)).toHaveLength(1);
    // Roving tabindex: only the active radio is a Tab stop (0); unselected radios are -1.
    expect(seedTray.match(/tabindex="0"/gi)).toHaveLength(1);
    expect(seedTray.match(/tabindex="-1"/gi)).toHaveLength(1);
    expect(nextRadioIndex(0, 2, "ArrowRight")).toBe(1);
    expect(nextRadioIndex(1, 2, "ArrowRight")).toBe(0);
    expect(nextRadioIndex(0, 2, "ArrowLeft")).toBe(1);
    expect(nextRadioIndex(1, 2, "ArrowUp")).toBe(0);
    expect(nextRadioIndex(0, 2, "ArrowDown")).toBe(1);
    expect(nextRadioIndex(1, 2, "Home")).toBe(0);
    expect(nextRadioIndex(0, 2, "End")).toBe(1);
    expect(nextRadioIndex(0, 2, "Enter")).toBeNull();
    expect(stripTags(wvSwitchedHtml)).toContain("Stay in tWETH during uptrends");
    expect(stripTags(wvSwitchedHtml)).toContain("EXACT AGREEMENT");

    // Trench Digger's picker still supports multi-coin selection through the same toggle helper.
    const tdSingle = createInitialHireDraft({
      farmhand: "trench-digger",
      stable: multiStable,
      initialAssets: [tWbtc],
    });
    const tdAddedSecond = applyBasketCoinToggle(tdSingle, tWeth);
    expect(tdAddedSecond.basket.map((row) => row.symbol)).toEqual(["tWBTC", "tWETH"]);
  });

  it("keeps the selected How careful? card aligned with signed settings and clears selection after manual edits", () => {
    const tdBase = createInitialHireDraft({
      farmhand: "trench-digger",
      stable,
      initialAssets: [wbtc],
    });
    const tdDefaultPlan = buildSignedHirePlan({
      mode: "hire",
      draft: tdBase,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const tdDefaultHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(tdBase, { signedPlan: tdDefaultPlan })),
    );
    const defaultCarefulGroup = tdDefaultHtml.match(/aria-label="How careful should this plan be"[\s\S]*?<\/fieldset>/)![0];
    expect(defaultCarefulGroup.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(stripTags(defaultCarefulGroup)).not.toContain("Custom settings active:");

    // Selected Comfort card shows "Uses your <edited budget>", while unselected cards show their exact C1 preset budgets and trade sizes.
    const tdBudgetDraft: HireSettingsDraft = {
      ...tdBase,
      totalBudgetUsd: 200,
      basket: tdBase.basket.map((row) => ({ ...row, buyBudget: "200" })),
    };
    const tdBudgetPlan = buildSignedHirePlan({
      mode: "hire",
      draft: tdBudgetDraft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const tdBudgetHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(tdBudgetDraft, { signedPlan: tdBudgetPlan })),
    );
    const tdBudgetGroup = tdBudgetHtml.match(/aria-label="How careful should this plan be"[\s\S]*?<\/fieldset>/)![0];
    expect(tdBudgetGroup.match(/aria-pressed="true"/g)).toHaveLength(1);
    const tdBudgetButtons = tdBudgetGroup.match(/<button[\s\S]*?<\/button>/g) ?? [];
    expect(tdBudgetButtons).toHaveLength(3);
    const carefulCardText = stripTags(tdBudgetButtons[0]!);
    const standardCardText = stripTags(tdBudgetButtons[1]!);
    const busyCardText = stripTags(tdBudgetButtons[2]!);
    // Selected Standard card reflects the user's edited 200 tUSDC budget.
    expect(standardCardText).toContain("Uses your 200 tUSDC");
    // Unselected Careful and Busy cards advertise their real C1 preset numbers, never claiming "Uses your 200 tUSDC".
    expect(carefulCardText).toContain("25 tUSDC per dip");
    expect(carefulCardText).toContain("200 tUSDC budget");
    expect(carefulCardText).not.toContain("Uses your");
    expect(busyCardText).toContain("100 tUSDC per dip");
    expect(busyCardText).toContain("2000 tUSDC budget");
    expect(busyCardText).not.toContain("Uses your");
    // Switching Comfort presets applies the complete C1 preset (budget, expiry, and dip size together).
    const afterCareful = applyHirePreset(tdBudgetDraft, "careful");
    expect(afterCareful.totalBudgetUsd).toBe(200);
    expect(afterCareful.expiryDays).toBe(14);
    expect(afterCareful.buySize).toBe("25");
    const afterBusy = applyHirePreset(tdBudgetDraft, "busy");
    expect(afterBusy.totalBudgetUsd).toBe(2000);
    expect(afterBusy.expiryDays).toBe(60);
    expect(afterBusy.buySize).toBe("100");

    // Edit Trench Digger dip size manually: Standard must unselect and show Custom settings active.
    const tdSizeDraft: HireSettingsDraft = {
      ...tdBudgetDraft,
      buySize: "35",
    };
    const tdSizePlan = buildSignedHirePlan({
      mode: "hire",
      draft: tdSizeDraft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const tdSizeHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(tdSizeDraft, { signedPlan: tdSizePlan })),
    );
    const tdSizeGroup = tdSizeHtml.match(/aria-label="How careful should this plan be"[\s\S]*?<\/fieldset>/)![0];
    expect(tdSizeGroup.match(/aria-pressed="true"/g)).toBeNull();
    expect(stripTags(tdSizeGroup)).toContain("Custom settings active: 35 tUSDC per dip · 4 trades per 6h.");

    // Edit Trench Digger pace (maxTradesPerWindow / windowHours) in Adjust: Standard must unselect.
    const tdPaceDraft: HireSettingsDraft = {
      ...tdBase,
      maxTradesPerWindow: 6,
      windowHours: 12,
    };
    const tdPacePlan = buildSignedHirePlan({
      mode: "hire",
      draft: tdPaceDraft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const tdPaceHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(tdPaceDraft, { signedPlan: tdPacePlan })),
    );
    const tdPaceGroup = tdPaceHtml.match(/aria-label="How careful should this plan be"[\s\S]*?<\/fieldset>/)![0];
    expect(tdPaceGroup.match(/aria-pressed="true"/g)).toBeNull();
    expect(stripTags(tdPaceGroup)).toContain("6 trades per 12h.");

    // Edit Weathervane target share and loss stop in Adjust: Standard must unselect and show signed custom values.
    const wvBase = createInitialHireDraft({
      farmhand: "weathervane",
      stable,
      initialAssets: [wbtc],
    });
    const wvEditedDraft: HireSettingsDraft = {
      ...wvBase,
      riskOnSharePct: 55,
      lossParkPct: 10,
      basket: wvBase.basket.map((row) => ({ ...row, targetPct: 55 })),
    };
    const wvEditedPlan = buildSignedHirePlan({
      mode: "hire",
      draft: wvEditedDraft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const wvEditedHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(wvEditedDraft, { signedPlan: wvEditedPlan })),
    );
    const wvEditedGroup = wvEditedHtml.match(/aria-label="How careful should this plan be"[\s\S]*?<\/fieldset>/)![0];
    expect(wvEditedGroup.match(/aria-pressed="true"/g)).toBeNull();
    expect(stripTags(wvEditedGroup)).toContain("Custom settings active: 55% tWBTC target · 10% loss stop.");
  });

  it("covers N3 default Farmhand, N5 sell rounding, N6 headline, N7 inline deposit shortfall, and N8 shared read client", () => {
    // N3: defaults to the vault's active hosted Farmhand unless URL explicitly selects another.
    expect(
      resolveDefaultHireFarmhand({
        rawFarmhand: null,
        customOperator: false,
        hasKnownOperator: true,
        activeHostedFarmhand: "trench-digger",
      }),
    ).toBe("trench-digger");
    expect(
      resolveDefaultHireFarmhand({
        rawFarmhand: "weathervane",
        customOperator: false,
        hasKnownOperator: true,
        activeHostedFarmhand: "trench-digger",
      }),
    ).toBe("weathervane");
    expect(
      resolveDefaultHireFarmhand({
        rawFarmhand: null,
        customOperator: false,
        hasKnownOperator: true,
        activeHostedFarmhand: undefined,
      }),
    ).toBe("weathervane");

    // N5: rounds noisy 8-decimal sell caps sensibly while leaving short/whole amounts exact.
    expect(formatDisplayTokenAmount(438_345n, 8, "tWBTC")).toBe("about 0.0044 tWBTC");
    expect(formatDisplayTokenAmount(796_990n, 8, "tWBTC")).toBe("about 0.0080 tWBTC");
    expect(formatDisplayTokenAmount(50_000_000n, 6, "tUSDC")).toBe("50 tUSDC");
    expect(formatDisplayTokenAmount(100_000_000_000_000_000n, 18, "tWETH")).toBe("0.1 tWETH");

    // N6: Trench Digger contract headline reflects take-profit exit instead of hardcoded "never selling".
    const tdTpDraft: HireSettingsDraft = {
      ...createInitialHireDraft({ farmhand: "trench-digger", stable, initialAssets: [wbtc] }),
      totalBudgetUsd: 200,
      basket: createInitialHireDraft({ farmhand: "trench-digger", stable, initialAssets: [wbtc] }).basket.map(
        (row) => ({ ...row, buyBudget: "200" }),
      ),
      exit: TRENCH_DIGGER_TAKE_PROFIT_DEFAULTS,
    };
    const headline = buildHireContractHeadline(tdTpDraft);
    expect(headline).toContain("Take profit at +10% by selling 50%");
    expect(headline.toLowerCase()).not.toContain("never selling");

    // N7: Choosing 200 tUSDC with 55 tUSDC in vault renders inline "Deposit 145 tUSDC first" prefill link.
    const lowBalanceState = makeVaultState();
    lowBalanceState.tokens[0] = { ...lowBalanceState.tokens[0], balance: 55_000_000n, usdValue: 55 };
    const lowBalancePlan = buildSignedHirePlan({
      mode: "hire",
      draft: tdTpDraft,
      registry,
      snapshot: { ...makeSnapshot(), stableBalance: 55_000_000n },
      liveGrantIds: [],
    });
    const lowBalanceHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(tdTpDraft, { state: lowBalanceState, signedPlan: lowBalancePlan })),
    );
    expect(stripTags(lowBalanceHtml)).toContain("Deposit 145 tUSDC first");
    expect(lowBalanceHtml).toContain("tab=balances&amp;deposit=145&amp;depositToken=");

    // N8: hireReadClient reuses a single cached client per RPC URL.
    expect(hireReadClient(hederaTestnetConfig)).toBe(hireReadClient(hederaTestnetConfig));
  });
});

describe("PermissionsScreen hireSignFlow controller (hosted calls, custom guard, cancel retention)", () => {
  const scope: HireScope = {
    config: hederaTestnetConfig,
    vault: VAULT,
    account: OWNER,
    ownerActions: true,
  };
  const txHash = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as Hex;
  const fakeReceipt = { status: "success", logs: [] } as unknown as TransactionReceipt;

  it("populates currentReview.calls for hosted reviews and executes hosted sign() through requireHireSigningReview", async () => {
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
    const hireReview: HireReview = {
      chainId: hederaTestnetConfig.id,
      account: OWNER,
      mode: "hire",
      settings: plan.settings,
      permit: plan,
      plan,
      transaction: plan.transaction,
      simulation: "passed",
      checks: [],
      canSign: true,
    };
    const approval = captureHireSigningApproval(hireReview);
    const built = buildHostedBuiltReview({
      key: "hosted-key",
      hireReview,
      ownerActions: true,
    });

    // Item 4: hosted review MUST populate calls from hireReview.transaction.calls so sign() never early-returns.
    expect(built.calls).toBeDefined();
    expect(built.calls!.length).toBeGreaterThan(0);
    expect(built.calls).toEqual(plan.transaction.calls);

    let reviewState: BuiltHireReview | null = built;
    let reviewError: string | undefined;
    let acknowledged = true;
    let walletCancelled = false;
    const resetTx = vi.fn();
    const signReview = vi.fn(async (rev: HireReview) => {
      const verified = requireHireSigningReview(scope, approval, rev);
      expect(verified.data).toBe(plan.transaction.data);
      return { kind: "confirmed" as const, hash: txHash, receipt: fakeReceipt };
    });

    const result = await executeHireSign({
      currentReview: reviewState,
      guard: { blocked: false },
      canAtomicReplace: false,
      signReview,
      setReview: (next) => { reviewState = next; },
      setReviewError: (msg) => { reviewError = msg; },
      setAcknowledged: (v) => { acknowledged = v; },
      setWalletCancelled: (v) => { walletCancelled = v; },
      resetTx,
    });

    expect(signReview).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("submitted");
    expect(reviewState).toBeNull();
    expect(acknowledged).toBe(false);
    expect(walletCancelled).toBe(false);
    expect(reviewError).toBeUndefined();

    // Missing calls must skip before signing.
    const noCallsSign = vi.fn();
    const skipped = await executeHireSign({
      currentReview: { ...built, calls: undefined },
      guard: { blocked: false },
      canAtomicReplace: false,
      signReview: noCallsSign,
      setReview: () => {},
      setReviewError: () => {},
      setAcknowledged: () => {},
      setWalletCancelled: () => {},
      resetTx,
    });
    expect(skipped.status).toBe("skipped");
    expect(noCallsSign).not.toHaveBeenCalled();
  });

  it("routes custom/BYO sign() through requireHireSigningReview and rejects tampered reviews", async () => {
    const calls = buildSetupCalls({
      adapter: registry.adapter!.address,
      adapterEnabled: true,
      tokens: [],
      grants: [],
    });
    const inner = calls.map((c) => c.data);
    const customHireReview: HireReview = {
      chainId: hederaTestnetConfig.id,
      account: OWNER,
      mode: "custom",
      customTransaction: {
        vault: VAULT,
        calls,
        inner,
        data: encodeMulticall(inner),
      },
      simulation: "passed",
      checks: [],
      canSign: true,
    };
    const approval = captureHireSigningApproval(customHireReview);
    const built = buildCustomBuiltReview({
      key: "custom-key",
      errors: [],
      warnings: [],
      hireReview: customHireReview,
      ownerActions: true,
    });

    expect(built.calls).toEqual(calls);
    const signReview = vi.fn(async (rev: HireReview) => {
      const verified = requireHireSigningReview(scope, approval, rev);
      expect(verified.dataSuffix).toBeUndefined();
      expect(verified.inner).toEqual(inner);
      return { kind: "confirmed" as const, hash: txHash, receipt: fakeReceipt };
    });

    const ok = await executeHireSign({
      currentReview: built,
      guard: { blocked: false },
      canAtomicReplace: false,
      signReview,
      setReview: () => {},
      setReviewError: () => {},
      setAcknowledged: () => {},
      setWalletCancelled: () => {},
      resetTx: () => {},
    });
    expect(ok.status).toBe("submitted");
    expect(signReview).toHaveBeenCalledTimes(1);
  });

  it("retains review on MetaMask rejection (returned or thrown) and clears cancel state on non-cancel errors", async () => {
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
    const hireReview: HireReview = {
      chainId: hederaTestnetConfig.id,
      account: OWNER,
      mode: "hire",
      settings: plan.settings,
      permit: plan,
      plan,
      transaction: plan.transaction,
      simulation: "passed",
      checks: [],
      canSign: true,
    };
    const built = buildHostedBuiltReview({
      key: "cancel-key",
      hireReview,
      ownerActions: true,
      preview: buildReviewFromPlan(plan).preview,
    });

    // Case A: signReview throws MetaMask rejection => review stays intact, walletCancelled = true, no reviewError.
    let reviewState: BuiltHireReview | null = built;
    let reviewError: string | undefined;
    let acknowledged = true;
    let walletCancelled = false;
    const resetTx = vi.fn();

    const thrownCancel = await executeHireSign({
      currentReview: reviewState,
      guard: { blocked: false },
      canAtomicReplace: false,
      signReview: async () => {
        throw new Error("User rejected the request.");
      },
      setReview: (next) => { reviewState = next; },
      setReviewError: (msg) => { reviewError = msg; },
      setAcknowledged: (v) => { acknowledged = v; },
      setWalletCancelled: (v) => { walletCancelled = v; },
      resetTx,
    });

    expect(thrownCancel.status).toBe("cancelled");
    expect(reviewState).toBe(built);
    expect(acknowledged).toBe(true);
    expect(walletCancelled).toBe(true);
    expect(reviewError).toBeUndefined();

    const renderedAfterCancel = stripTags(
      renderToStaticMarkup(
        createElement(
          HireWorkspace,
          makeProps(draft, {
            signedPlan: plan,
            review: reviewState,
            acknowledged,
            walletCancelled,
            txState: { status: "idle" },
          }),
        ),
      ),
    );
    expect(renderedAfterCancel.match(/You cancelled in your wallet\. Nothing was sent\./g)).toHaveLength(1);

    // Case B: real useTx (executeTx) catch path returns { kind: "not-sent" } with failed txState -> cancel line renders ONCE.
    let capturedTxState: TxState = { status: "idle" };
    const txGuard = { current: false };
    walletCancelled = false;
    const notSent = await executeHireSign({
      currentReview: reviewState,
      guard: { blocked: false },
      canAtomicReplace: false,
      signReview: async () =>
        executeTx({
          guard: txGuard,
          send: async () => {
            throw new Error("User rejected the request.");
          },
          wait: async () => fakeReceipt,
          setState: (next) => {
            capturedTxState = next;
          },
        }),
      setReview: (next) => { reviewState = next; },
      setReviewError: (msg) => { reviewError = msg; },
      setAcknowledged: (v) => { acknowledged = v; },
      setWalletCancelled: (v) => { walletCancelled = v; },
      resetTx,
    });
    expect(notSent.status).toBe("not-sent");
    expect(reviewState).toBe(built);
    expect(acknowledged).toBe(true);
    expect(walletCancelled).toBe(false);
    expect(capturedTxState).toEqual({ status: "failed", error: "User rejected the request." });
    const renderedAfterReturnedNotSent = stripTags(
      renderToStaticMarkup(
        createElement(
          HireWorkspace,
          makeProps(draft, {
            signedPlan: plan,
            review: reviewState,
            acknowledged,
            walletCancelled,
            txState: capturedTxState,
          }),
        ),
      ),
    );
    expect(renderedAfterReturnedNotSent.match(/You cancelled in your wallet\. Nothing was sent\./g)).toHaveLength(1);

    // Case C: non-cancel error clears review, acknowledged, walletCancelled, and resets tx state.
    const nonCancel = await executeHireSign({
      currentReview: reviewState,
      guard: { blocked: false },
      canAtomicReplace: false,
      signReview: async () => {
        throw new Error("The transaction preview changed. Build a fresh review.");
      },
      setReview: (next) => { reviewState = next; },
      setReviewError: (msg) => { reviewError = msg; },
      setAcknowledged: (v) => { acknowledged = v; },
      setWalletCancelled: (v) => { walletCancelled = v; },
      resetTx,
    });
    expect(nonCancel.status).toBe("error");
    expect(reviewState).toBeNull();
    expect(acknowledged).toBe(false);
    expect(walletCancelled).toBe(false);
    expect(reviewError).toBe("The transaction preview changed. Build a fresh review.");
    expect(resetTx).toHaveBeenCalledTimes(1);
  });
});

describe("U1 signing guard, Q1 copy rules, and token-only CSS", () => {
  const U1_FILES = [
    "apps/web/src/components/HireWorkspace.tsx",
    "apps/web/src/screens/PermissionsScreen.tsx",
    "apps/web/src/screens/FarmhandsScreen.tsx",
  ] as const;

  it("routes EVERY hire path (hosted and custom/BYO) through prepareSignedHire / prepareCustomHire and requireHireSigningReview with zero direct writeContract bypass", () => {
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
    expect(permissionsSrc).toContain("hire.prepareCustomHire(");
    expect(permissionsSrc).toContain("executeHireSign(");
    expect(permissionsSrc).toContain("signReview: hire.sign");
    expect(permissionsSrc).not.toContain("hire.prepareHire(");
    expect(permissionsSrc).not.toContain("writeContract");
    expect(permissionsSrc).not.toContain("tx.run(");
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

  it("renders Slippage limit input, shows neutral Price check off with slippage line, and links to Protections", () => {
    const draft = createInitialHireDraft({
      farmhand: "trench-digger",
      stable,
      initialAssets: [wbtc],
    });
    const withSlippage: HireSettingsDraft = { ...draft, maxSlippageBps: 125 };
    const baseVaultState = makeVaultState();
    const offState: VaultState = {
      ...baseVaultState,
      tokens: baseVaultState.tokens.map((token) =>
        token.address.toLowerCase() === wbtc.address.toLowerCase()
          ? { ...token, config: { ...token.config, oracleCheckDisabled: true } }
          : token,
      ),
    };
    const html = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(withSlippage, { state: offState })),
    );
    const text = stripTags(html);

    expect(text).toContain("Slippage limit · % optional");
    expect(text).toContain("Price check off");
    expect(text).toContain("Price check off for tWBTC; using your slippage limit of 1.25%.");
    expect(text).toContain("1.25% · custom");
    expect(html).toContain("&amp;tab=protections");
    expect(text).not.toContain("will not trade");

    const invalidSlippageHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps({ ...draft, maxSlippageBps: 501 })),
    );
    expect(stripTags(invalidSlippageHtml)).toContain("0.01% to 5%");
    expect(stripTags(invalidSlippageHtml)).toContain("Use the default of 0.5%");

    // Non-numeric text never yields NaN, and Sign is disabled for both 501 and NaN drafts even with a valid review.
    expect(parseSlippagePercentInput("")).toEqual({ kind: "empty" });
    expect(parseSlippagePercentInput("0.5")).toEqual({ kind: "valid", bps: 50 });
    expect(parseSlippagePercentInput("5.01")).toEqual({ kind: "valid", bps: 501 });
    expect(parseSlippagePercentInput("abc")).toEqual({ kind: "invalid" });
    expect(parseSlippagePercentInput("-1")).toEqual({ kind: "invalid" });
    expect(parseSlippagePercentInput("0.123")).toEqual({ kind: "invalid" });

    const nanBundle = buildCanonicalSettings({ ...draft, maxSlippageBps: Number.NaN }, hederaTestnetConfig.id);
    expect(nanBundle).toBeDefined();
    expect(nanBundle!.canonicalJson).not.toContain("maxSlippageBps");

    const validPlan = buildSignedHirePlan({
      mode: "hire",
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
      draft,
    });
    const validReview = buildReviewFromPlan(validPlan);

    const readySignHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(draft, { review: validReview, acknowledged: true })),
    );
    expect(readySignHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>[^<]*(?:<svg[\s\S]*?<\/svg>)?\s*Approve Trench Digger plan in your wallet/);

    for (const badSlippage of [501, Number.NaN]) {
      const blockedSignHtml = renderToStaticMarkup(
        createElement(
          HireWorkspace,
          makeProps({ ...draft, maxSlippageBps: badSlippage }, { review: validReview, acknowledged: true }),
        ),
      );
      expect(blockedSignHtml).toMatch(
        /<button[^>]*disabled=""[^>]*>[\s\S]*?Approve Trench Digger plan in your wallet<\/button>/,
      );
    }

    // Guarded adapter caveat renders beside the Slippage limit row only when hasGuardedAdapter is true.
    expect(text).not.toContain("swaps through the guarded adapter use its vault slippage limit");
    const guardedHtml = renderToStaticMarkup(
      createElement(
        HireWorkspace,
        makeProps(withSlippage, { hasGuardedAdapter: true, guardedAdapterSlippageBps: 25 }),
      ),
    );
    expect(stripTags(guardedHtml)).toContain(
      "1.25% · custom · swaps through the guarded adapter use its vault slippage limit of 0.25% on-chain instead",
    );
  });

  it("enforces mainnet blocking (Sign disabled), testnet warning (Sign enabled), guarded-neutral, and oracle-check-required end to end", () => {
    const adapterAddress = registry.adapter!.address;
    const vaultWithPriceCheckOff: VaultState = {
      ...makeVaultState(),
      tokens: makeVaultState().tokens.map((t) =>
        t.address.toLowerCase() === wbtc.address.toLowerCase()
          ? { ...t, config: { ...t.config, oracleCheckDisabled: true } }
          : t,
      ),
    };
    const draft = createInitialHireDraft({ farmhand: "trench-digger", stable, initialAssets: [wbtc] });
    const plan = buildSignedHirePlan({
      mode: "hire",
      draft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const preview = buildReviewFromPlan(plan).preview;
    const scope: HireScope = {
      config: hederaTestnetConfig,
      vault: VAULT,
      account: OWNER,
      ownerActions: true,
    };

    // 1. Real deriveBasketAssetChecks + basketAssetBadge + BasketPriceGuidance across all 4 check-off modes
    const mainnetPlainConfig: ChainConfig = {
      ...hederaTestnetConfig,
      id: baseConfig.id,
      testnet: false,
      guardedAdapters: [],
    };
    const mainnetChecks = deriveBasketAssetChecks({
      config: mainnetPlainConfig,
      state: vaultWithPriceCheckOff,
      basket: draft.basket,
      maxSlippageBps: 75,
    });
    expect(mainnetChecks[0]).toMatchObject({
      priceCheck: "off",
      priceBound: "unbounded",
      unboundedPrice: "error",
    });
    expect(basketAssetBadge(mainnetChecks[0], false)).toEqual({
      label: "No on-chain price bound",
      kind: "danger",
    });
    const mainnetGuidance = renderToStaticMarkup(
      createElement(BasketPriceGuidance, { assetChecks: mainnetChecks, testnet: false }),
    );
    expect(mainnetGuidance).toContain("notice-danger");
    expect(stripTags(mainnetGuidance)).toContain(`No on-chain price bound for ${wbtc.symbol}.`);
    expect(stripTags(mainnetGuidance)).toContain("Blocked on mainnet");

    const testnetChecks = deriveBasketAssetChecks({
      config: { ...hederaTestnetConfig, guardedAdapters: [] },
      state: vaultWithPriceCheckOff,
      basket: draft.basket,
      maxSlippageBps: 75,
    });
    expect(testnetChecks[0]).toMatchObject({
      priceCheck: "off",
      priceBound: "unbounded",
      unboundedPrice: "warning",
    });
    expect(basketAssetBadge(testnetChecks[0], true)).toEqual({
      label: "No on-chain price bound",
      kind: "warning",
    });
    const testnetGuidance = renderToStaticMarkup(
      createElement(BasketPriceGuidance, { assetChecks: testnetChecks, testnet: true }),
    );
    expect(testnetGuidance).toContain("notice-warning");
    expect(stripTags(testnetGuidance)).toContain("Testnet only");

    // Oracle-optional guarded adapter (oracleRequired: false) stays neutral without unbounded warning
    const optionalGuardConfig: ChainConfig = {
      ...mainnetPlainConfig,
      adapters: [
        {
          ...registry.adapter!,
          address: adapterAddress,
          label: "GuardedUniswapV3Adapter",
          kind: "uniswap-v3",
        },
      ],
      guardedAdapters: [{ address: adapterAddress, oracleRequired: false }],
    };
    const guardedAssetChecks = deriveBasketAssetChecks({
      config: optionalGuardConfig,
      state: vaultWithPriceCheckOff,
      basket: draft.basket,
      maxSlippageBps: 75,
    });
    expect(guardedAssetChecks[0]).toMatchObject({
      priceCheck: "off",
      priceBound: "guard-twap",
    });
    expect(guardedAssetChecks[0].unboundedPrice).toBeUndefined();
    expect(guardedAssetChecks[0].oracleCheckRequired).toBeUndefined();
    expect(basketAssetBadge(guardedAssetChecks[0], false)).toEqual({
      label: "Price check off",
      kind: "neutral",
    });
    const guardedGuidance = renderToStaticMarkup(
      createElement(BasketPriceGuidance, { assetChecks: guardedAssetChecks, testnet: false }),
    );
    expect(guardedGuidance).not.toContain("notice-danger");
    expect(guardedGuidance).not.toContain("notice-warning");
    expect(stripTags(guardedGuidance)).toContain(`Price check off for ${wbtc.symbol}`);

    // Production guarded adapter (oracleRequired: true) renders danger oracleCheckRequired badge + detail
    const productionGuardConfig: ChainConfig = {
      ...hederaTestnetConfig,
      guardedAdapters: [{ address: adapterAddress, oracleRequired: true }],
    };
    const oracleRequiredAssetChecks = deriveBasketAssetChecks({
      config: productionGuardConfig,
      state: vaultWithPriceCheckOff,
      basket: draft.basket,
      maxSlippageBps: 75,
    });
    expect(oracleRequiredAssetChecks[0]).toMatchObject({
      priceCheck: "off",
      oracleCheckRequired: true,
    });
    expect(basketAssetBadge(oracleRequiredAssetChecks[0], true)).toEqual({
      label: "Price check required",
      kind: "danger",
    });
    const oracleRequiredGuidance = renderToStaticMarkup(
      createElement(BasketPriceGuidance, { assetChecks: oracleRequiredAssetChecks, testnet: true }),
    );
    expect(oracleRequiredGuidance).toContain("notice-danger");
    expect(stripTags(oracleRequiredGuidance)).toContain(ORACLE_CHECK_REQUIRED_TEXT);

    // 2. Real unboundedPriceChecks + live prepareHireReview wiring + workspace Sign button + requireHireSigningReview
    const parsedMainnet = readFarmhandSettings(unboundedMainnetFixture.settings, {
      chainId: unboundedMainnetFixture.permit.chainId,
      stableDecimals: unboundedMainnetFixture.permit.stableDecimals,
    });
    expect(parsedMainnet.ok).toBe(true);
    if (!parsedMainnet.ok) throw new Error("expected valid mainnet fixture settings");

    const blockingChecks = unboundedPriceChecks(
      baseConfig,
      parsedMainnet.settings,
      unboundedMainnetFixture.permit,
    );
    expect(blockingChecks).toHaveLength(1);
    expect(blockingChecks[0]).toMatchObject({ code: "unbounded-price", severity: "blocking" });
    expect(hireReviewChecksBadge(blockingChecks)).toEqual({ label: "Blocked", kind: "danger" });
    expect(hireCheckStatusBadge(blockingChecks[0])).toEqual({
      label: "No on-chain price bound",
      kind: "danger",
    });

    // Mainnet blocking check disables Sign in HireWorkspace and throws in requireHireSigningReview
    const mainnetHireReview: HireReview = {
      chainId: hederaTestnetConfig.id,
      account: OWNER,
      mode: "hire",
      settings: plan.settings,
      permit: plan,
      plan,
      transaction: plan.transaction,
      simulation: "not-run",
      checks: blockingChecks,
      canSign: blockingChecks.every((c) => c.severity !== "blocking"),
    };
    expect(mainnetHireReview.canSign).toBe(false);
    const mainnetBuilt = buildHostedBuiltReview({
      key: "mainnet-unbounded",
      hireReview: mainnetHireReview,
      ownerActions: true,
      preview,
    });
    const mainnetWorkspaceHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(draft, { review: mainnetBuilt, acknowledged: true })),
    );
    expect(mainnetWorkspaceHtml).toContain('data-check-code="unbounded-price"');
    expect(mainnetWorkspaceHtml).toContain('data-check-severity="blocking"');
    expect(stripTags(mainnetWorkspaceHtml)).toContain("Blocked on mainnet");
    expect(mainnetWorkspaceHtml).toMatch(
      /<button[^>]*disabled=""[^>]*>[\s\S]*?Approve Trench Digger plan in your wallet<\/button>/,
    );
    expect(() =>
      requireHireSigningReview(scope, captureHireSigningApproval(mainnetHireReview), mainnetHireReview),
    ).toThrow();

    // Testnet real fixture produces warning only and KEEPS Sign enabled in HireWorkspace + requireHireSigningReview
    const parsedTestnet = readFarmhandSettings(unboundedTestnetFixture.settings, {
      chainId: unboundedTestnetFixture.permit.chainId,
      stableDecimals: unboundedTestnetFixture.permit.stableDecimals,
    });
    expect(parsedTestnet.ok).toBe(true);
    if (!parsedTestnet.ok) throw new Error("expected valid testnet fixture settings");

    const testnetUnbounded = unboundedPriceChecks(
      hederaTestnetConfig,
      parsedTestnet.settings,
      unboundedTestnetFixture.permit,
    );
    expect(testnetUnbounded).toHaveLength(1);
    expect(testnetUnbounded[0]).toMatchObject({ code: "unbounded-price", severity: "warning" });
    const warningChecks = [
      ...testnetUnbounded,
      {
        code: "simulation-passed" as const,
        severity: "ok" as const,
        text: "The exact transaction simulated successfully.",
      },
    ];
    expect(hireReviewChecksBadge(warningChecks)).toEqual({ label: "Warning", kind: "warning" });
    expect(hireCheckStatusBadge(warningChecks[0])).toEqual({ label: "Warning", kind: "warning" });

    const testnetHireReview: HireReview = {
      chainId: hederaTestnetConfig.id,
      account: OWNER,
      mode: "hire",
      settings: plan.settings,
      permit: plan,
      plan,
      transaction: plan.transaction,
      simulation: "passed",
      checks: warningChecks,
      canSign: warningChecks.every((c) => c.severity !== "blocking"),
    };
    expect(testnetHireReview.canSign).toBe(true);
    const testnetBuilt = buildHostedBuiltReview({
      key: "testnet-unbounded",
      hireReview: testnetHireReview,
      ownerActions: true,
      preview,
    });
    const testnetWorkspaceHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(draft, { review: testnetBuilt, acknowledged: true })),
    );
    expect(testnetWorkspaceHtml).toContain('data-check-code="unbounded-price"');
    expect(testnetWorkspaceHtml).toContain('data-check-severity="warning"');
    expect(testnetWorkspaceHtml).toContain("badge-warning");
    expect(stripTags(testnetWorkspaceHtml)).toContain("Testnet only");
    expect(testnetWorkspaceHtml).toMatch(
      /<button type="button" class="game-btn game-btn-gold">[\s\S]*?Approve Trench Digger plan in your wallet<\/button>/,
    );
    expect(() =>
      requireHireSigningReview(scope, captureHireSigningApproval(testnetHireReview), testnetHireReview),
    ).not.toThrow();

    // 3. Real guarded mainnet fixture: oracleRequired: false -> zero checks (neutral); oracleRequired: true -> blocking oracle-check-required + Sign disabled
    const parsedGuarded = readFarmhandSettings(unboundedGuardedFixture.settings, {
      chainId: unboundedGuardedFixture.permit.chainId,
      stableDecimals: unboundedGuardedFixture.permit.stableDecimals,
    });
    expect(parsedGuarded.ok).toBe(true);
    if (!parsedGuarded.ok) throw new Error("expected valid guarded fixture settings");
    const fixtureGuardAddr = unboundedGuardedFixture.permit.guardedAdapters[0] as Address;

    const guardedNeutralChecks = unboundedPriceChecks(
      { ...baseConfig, guardedAdapters: [{ address: fixtureGuardAddr, oracleRequired: false }] },
      parsedGuarded.settings,
      unboundedGuardedFixture.permit,
    );
    expect(guardedNeutralChecks).toEqual([]);

    const oracleRequiredChecks = unboundedPriceChecks(
      { ...baseConfig, guardedAdapters: [{ address: fixtureGuardAddr, oracleRequired: true }] },
      parsedGuarded.settings,
      unboundedGuardedFixture.permit,
    );
    expect(oracleRequiredChecks).toHaveLength(1);
    expect(oracleRequiredChecks[0]).toEqual({
      code: "oracle-check-required",
      severity: "blocking",
      path: "/assets/0",
      text: ORACLE_CHECK_REQUIRED_TEXT,
    });
    expect(hireReviewChecksBadge(oracleRequiredChecks)).toEqual({ label: "Blocked", kind: "danger" });
    expect(hireCheckStatusBadge(oracleRequiredChecks[0])).toEqual({
      label: "Price check required",
      kind: "danger",
    });
    const oracleRequiredReview: HireReview = {
      chainId: hederaTestnetConfig.id,
      account: OWNER,
      mode: "hire",
      settings: plan.settings,
      permit: plan,
      plan,
      transaction: plan.transaction,
      simulation: "not-run",
      checks: oracleRequiredChecks,
      canSign: false,
    };
    const oracleRequiredBuilt = buildHostedBuiltReview({
      key: "oracle-required",
      hireReview: oracleRequiredReview,
      ownerActions: true,
      preview,
    });
    const oracleRequiredHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(draft, { review: oracleRequiredBuilt, acknowledged: true })),
    );
    expect(oracleRequiredHtml).toContain('data-check-code="oracle-check-required"');
    expect(oracleRequiredHtml).toContain('data-check-severity="blocking"');
    expect(stripTags(oracleRequiredHtml)).toContain("Price check required");
    expect(oracleRequiredHtml).toMatch(
      /<button[^>]*disabled=""[^>]*>[\s\S]*?Approve Trench Digger plan in your wallet<\/button>/,
    );
  });

  it("populates review.checks via live prepareHireReview and disables Sign on mainnet unbounded/production-guard while keeping testnet Sign enabled", async () => {
    const adapter = registry.adapter!.address;
    const draft = createInitialHireDraft({ farmhand: "trench-digger", stable, initialAssets: [wbtc] });
    const plan = buildSignedHirePlan({
      mode: "hire",
      draft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    const preview = buildReviewFromPlan(plan).preview;

    const runLiveReview = async (
      liveConfig: ChainConfig,
      fixture: typeof unboundedMainnetFixture | typeof unboundedTestnetFixture,
      grantAdapter: Address,
    ): Promise<HireReview> => {
      const now = BigInt(fixture.permit.now);
      const nextGrantId = BigInt(fixture.permit.grants.length + 1);
      const feedByAddr = new Map(
        fixture.permit.tokens.map((t) => [t.feed.toLowerCase(), t]),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: URL | string, init: RequestInit) => {
          const { id, method, params } = JSON.parse(String(init.body)) as {
            id: number;
            method: string;
            params: unknown[];
          };
          const respond = (result: unknown) =>
            new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
              headers: { "content-type": "application/json" },
            });
          if (method === "eth_getBlockByNumber") {
            return respond({ number: "0x64", timestamp: numberToHex(now), transactions: [] });
          }
          const call = params[0] as { to: Address; data: Hex };
          if (call.to.toLowerCase() === VAULT.toLowerCase()) {
            const decoded = decodeFunctionData({ abi: frogVaultAbi, data: call.data });
            if (decoded.functionName === "nextGrantId") {
              return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "nextGrantId", result: nextGrantId }));
            }
            if (decoded.functionName === "grantInvalidated" || decoded.functionName === "requireOracle") {
              return respond("0x");
            }
            if (decoded.functionName === "getGrant") {
              const grant = fixture.permit.grants.find(({ grantId }) => BigInt(grantId) === decoded.args[0])!;
              return respond(
                encodeFunctionResult({
                  abi: frogVaultAbi,
                  functionName: "getGrant",
                  result: {
                    operator,
                    adapter: grantAdapter,
                    tokenIn: grant.in as Address,
                    tokenOut: grant.out as Address,
                    maxAmountPerTrade: BigInt(grant.maxAmountPerTrade),
                    totalBudget: BigInt(grant.totalBudget),
                    spent: 0n,
                    expiry: BigInt(grant.expiry),
                    revoked: grant.revoked,
                    maxExecutionsPerWindow: grant.maxExecutionsPerWindow,
                    windowSeconds: grant.windowSeconds,
                    windowStart: 0n,
                    executionsInWindow: 0,
                  },
                }),
              );
            }
            if (decoded.functionName === "getToken") {
              const token = fixture.permit.tokens.find(({ address }) => address.toLowerCase() === decoded.args[0].toLowerCase())!;
              return respond(
                encodeFunctionResult({
                  abi: frogVaultAbi,
                  functionName: "getToken",
                  result: {
                    allowed: token.allowed,
                    oracleCheckDisabled: token.oracleCheckDisabled,
                    feed: token.feed as Address,
                    maxSpreadBps: token.maxSpreadBps,
                    maxStaleness: token.maxStaleness,
                  },
                }),
              );
            }
            if (decoded.functionName === "isAdapterEnabled") {
              return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "isAdapterEnabled", result: true }));
            }
            if (decoded.functionName === "multicall") {
              return respond(encodeFunctionResult({ abi: frogVaultAbi, functionName: "multicall", result: [] }));
            }
          }
          const token = feedByAddr.get(call.to.toLowerCase());
          if (token) {
            return respond(
              encodeFunctionResult({
                abi: aggregatorV3Abi,
                functionName: "latestRoundData",
                result: [1n, BigInt(token.feedAnswer), BigInt(token.feedUpdatedAt), BigInt(token.feedUpdatedAt), 1n],
              }),
            );
          }
          throw new Error(`Unexpected RPC call: ${method} to ${call.to}`);
        }),
      );
      try {
        return await prepareHireReview(
          { config: liveConfig, vault: VAULT, account: OWNER, ownerActions: true },
          { mode: "settings-only", settings: fixture.settings },
        );
      } finally {
        vi.unstubAllGlobals();
      }
    };

    // Mainnet plain adapter with tracked unbounded-price-mainnet.json -> prepareHireReview blocks + Sign disabled in HireWorkspace
    const mainnetPlainConfig: ChainConfig = {
      ...hederaTestnetConfig,
      id: baseConfig.id,
      testnet: false,
      adapters: [{ ...registry.adapter!, address: adapter, label: "UniswapV3Adapter", kind: "uniswap-v3" }],
      guardedAdapters: [],
      tokens: hederaTestnetConfig.tokens.map((t) =>
        t.address.toLowerCase() === stable.address.toLowerCase()
          ? { ...t, address: unboundedMainnetFixture.settings.stable as Address }
          : t.address.toLowerCase() === wbtc.address.toLowerCase()
            ? { ...t, address: unboundedMainnetFixture.settings.assets[0] as Address }
            : t,
      ),
      stockTrader: {
        ...hederaTestnetConfig.stockTrader!,
        stableToken: unboundedMainnetFixture.settings.stable as Address,
      },
    };
    const liveMainnetReview = await runLiveReview(mainnetPlainConfig, unboundedMainnetFixture, adapter);
    expect(liveMainnetReview.canSign).toBe(false);
    expect(liveMainnetReview.checks).toEqual([
      expect.objectContaining({ code: "unbounded-price", severity: "blocking", path: "/assets/0" }),
    ]);
    const liveMainnetHtml = renderToStaticMarkup(
      createElement(
        HireWorkspace,
        makeProps(draft, {
          review: buildHostedBuiltReview({
            key: "live-mainnet-unbounded",
            hireReview: liveMainnetReview,
            ownerActions: true,
            preview,
          }),
          acknowledged: true,
        }),
      ),
    );
    expect(liveMainnetHtml).toContain('data-check-code="unbounded-price"');
    expect(liveMainnetHtml).toContain('data-check-severity="blocking"');
    expect(liveMainnetHtml).toMatch(
      /<button[^>]*disabled=""[^>]*>[\s\S]*?Approve Trench Digger plan in your wallet<\/button>/,
    );

    // Production guard (oracleRequired: true) -> prepareHireReview emits blocking oracle-check-required + Sign disabled
    const liveProdGuardReview = await runLiveReview(
      { ...mainnetPlainConfig, guardedAdapters: [{ address: adapter, oracleRequired: true }] },
      unboundedMainnetFixture,
      adapter,
    );
    expect(liveProdGuardReview.canSign).toBe(false);
    expect(liveProdGuardReview.checks).toEqual([
      expect.objectContaining({ code: "oracle-check-required", severity: "blocking", path: "/assets/0" }),
    ]);
    const liveProdGuardHtml = renderToStaticMarkup(
      createElement(
        HireWorkspace,
        makeProps(draft, {
          review: buildHostedBuiltReview({
            key: "live-prod-guard",
            hireReview: liveProdGuardReview,
            ownerActions: true,
            preview,
          }),
          acknowledged: true,
        }),
      ),
    );
    expect(liveProdGuardHtml).toContain('data-check-code="oracle-check-required"');
    expect(liveProdGuardHtml).toMatch(
      /<button[^>]*disabled=""[^>]*>[\s\S]*?Approve Trench Digger plan in your wallet<\/button>/,
    );

    // Testnet plain adapter with tracked unbounded-price-testnet.json -> prepareHireReview emits warning + Sign ENABLED
    const testnetPlainConfig: ChainConfig = {
      ...hederaTestnetConfig,
      guardedAdapters: [],
      tokens: hederaTestnetConfig.tokens.map((t) =>
        t.address.toLowerCase() === stable.address.toLowerCase()
          ? { ...t, address: unboundedTestnetFixture.settings.stable as Address }
          : t.address.toLowerCase() === wbtc.address.toLowerCase()
            ? { ...t, address: unboundedTestnetFixture.settings.assets[0] as Address }
            : t,
      ),
      stockTrader: {
        ...hederaTestnetConfig.stockTrader!,
        stableToken: unboundedTestnetFixture.settings.stable as Address,
      },
    };
    const liveTestnetReview = await runLiveReview(testnetPlainConfig, unboundedTestnetFixture, adapter);
    expect(liveTestnetReview.canSign).toBe(true);
    expect(liveTestnetReview.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "unbounded-price", severity: "warning", path: "/assets/0" }),
        expect.objectContaining({ code: "simulation-passed", severity: "ok" }),
      ]),
    );
    const liveTestnetHtml = renderToStaticMarkup(
      createElement(
        HireWorkspace,
        makeProps(draft, {
          review: buildHostedBuiltReview({
            key: "live-testnet-unbounded",
            hireReview: liveTestnetReview,
            ownerActions: true,
            preview,
          }),
          acknowledged: true,
        }),
      ),
    );
    expect(liveTestnetHtml).toContain('data-check-code="unbounded-price"');
    expect(liveTestnetHtml).toContain('data-check-severity="warning"');
    expect(liveTestnetHtml).toMatch(
      /<button type="button" class="game-btn game-btn-gold">[\s\S]*?Approve Trench Digger plan in your wallet<\/button>/,
    );
  });

  it("preserves the user's chosen plan length when switching How careful? cards and keeps the signed expiry intact", () => {
    for (const farmhand of ["weathervane", "trench-digger"] as const) {
      let draft: HireSettingsDraft = {
        ...createInitialHireDraft({ farmhand, stable, initialAssets: [wbtc] }),
        expiryDays: 60,
      };
      const apply = (updater: (prev: HireSettingsDraft) => HireSettingsDraft) => {
        draft = updater(draft);
      };
      for (const tier of ["standard", "careful", "busy"] as const) {
        selectHireComfort(apply, tier);
        expect(draft.comfort).toBe(tier);
        expect(draft.expiryDays).toBe(60);
        const plan = buildSignedHirePlan({
          mode: "hire",
          draft,
          registry,
          snapshot: makeSnapshot(),
          liveGrantIds: [],
        });
        expect(plan.grants[0].params.expiry).toBe(NOW_SECONDS + 60n * 86_400n);
      }
    }
  });

  it("sets hireConfirmedAtMs on unconfirmed-then-confirmed hosted hires for C3 first-check polling, and leaves BYO undefined", () => {
    const hash = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex;
    const settingsHash = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Hex;
    const landedGrant = {
      id: 7n,
      operator: hederaTestnetConfig.farmhandOperator!,
      adapter: registry.adapter!.address,
      tokenIn: stable.address,
      tokenOut: wbtc.address,
      maxAmountPerTrade: 50_000_000n,
      totalBudget: 500_000_000n,
      spent: 0n,
      expiry: NOW_SECONDS + 30n * 86_400n,
      revoked: false,
      maxExecutionsPerWindow: 4,
      windowSeconds: 21_600,
      windowStart: 0n,
      executionsInWindow: 0,
      remaining: 4n,
      windowResetsAt: 0n,
    };

    const hostedConfirmed = buildConfirmedFromUnconfirmed({
      completion: {
        kind: "unconfirmed",
        hash,
        expectedFirstId: 7n,
        operatorName: "Trench Digger",
        isKnownFarmhand: true,
        error: "Timed out waiting for receipt",
      },
      landed: [landedGrant],
      farmhand: "trench-digger",
      settingsSchemaId: "trench-digger.v2",
      settingsHash,
      assetCount: 1,
      nowMs: 1_796_380_123_000,
    });
    expect(hostedConfirmed.kind).toBe("confirmed");
    expect(hostedConfirmed.hireConfirmedAtMs).toBe(1_796_380_123_000);
    expect(hostedConfirmed.farmhandSlug).toBe("trench-digger");

    const customConfirmed = buildConfirmedFromUnconfirmed({
      completion: {
        kind: "unconfirmed",
        hash,
        expectedFirstId: 7n,
        operatorName: "Your agent",
        isKnownFarmhand: false,
        error: "Timed out waiting for receipt",
      },
      landed: [landedGrant],
      farmhand: "custom",
      assetCount: 1,
      nowMs: 1_796_380_123_000,
    });
    expect(customConfirmed.kind).toBe("confirmed");
    expect(customConfirmed.hireConfirmedAtMs).toBeUndefined();
    expect(customConfirmed.farmhandSlug).toBeUndefined();
  });

  it("emits weathervane.v3 with final-day exit toggle off by default and on when enabled, updating agreement and fine print", () => {
    const offDraft = createInitialHireDraft({
      farmhand: "weathervane",
      stable,
      initialAssets: [wbtc],
    });
    expect(offDraft.exitBeforeExpiry).toBe(false);

    const offPlan = buildSignedHirePlan({
      mode: "hire",
      draft: offDraft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    expect(offPlan.settings.farmhand).toBe("weathervane");
    expect(offPlan.settings.schemaVersion).toBe("3");
    expect("exitBeforeExpiry" in offPlan.settings).toBe(false);
    expect(readFarmhandSettings(offPlan.settings, { chainId: 296, stableDecimals: 6 })).toMatchObject({ ok: true });
    expect(decodeSettingsTransaction(offPlan.transaction.data).value).toEqual(offPlan.settings);
    const goDefaultVec = settingsVectors.settings.find((v) => v.name === "weathervane.v3/hedera-btc-defaults")!;
    expect(offPlan.transaction.settingsHash).toBe(goDefaultVec.settingsHash);

    const offView = extractSignedPlanView(offPlan, registry)!;
    expect(offView.exitBeforeExpiry).toBe(false);
    expect(offView.finalDayExitLine).toBeNull();

    const offHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(offDraft, { signedPlan: offPlan })),
    );
    const offText = stripTags(offHtml);
    expect(offText).toContain("Sell back to cash before the plan ends");
    expect(offText).toContain("PUBLIC ON-CHAIN SETTINGS · weathervane.v3");
    expect(offText).toContain("Off · ordinary trend trading");
    expect(offText).toContain("Hold up to 60% tWBTC when the 50-day trend is up");
    expect(offText).not.toContain("24 hours before the plan ends.");
    expect(offText).not.toContain('"exitBeforeExpiry"');
    // Checkbox for the final-day exit toggle must be unchecked by default.
    const offToggleMatch = offHtml.match(/<input type="checkbox"[^>]*\/><span><strong>Sell back to cash before the plan ends<\/strong>/);
    expect(offToggleMatch).not.toBeNull();
    expect(offToggleMatch![0]).not.toContain("checked");

    // Enable the final-day exit toggle: emits weathervane.v3 with exitBeforeExpiry: true.
    const onDraft: HireSettingsDraft = { ...offDraft, exitBeforeExpiry: true };
    const onPlan = buildSignedHirePlan({
      mode: "hire",
      draft: onDraft,
      registry,
      snapshot: makeSnapshot(),
      liveGrantIds: [],
    });
    expect(onPlan.settings.farmhand).toBe("weathervane");
    expect(onPlan.settings.schemaVersion).toBe("3");
    expect(onPlan.settings).toMatchObject({ schemaVersion: "3", exitBeforeExpiry: true });
    expect(readFarmhandSettings(onPlan.settings, { chainId: 296, stableDecimals: 6 })).toMatchObject({ ok: true });
    expect(decodeSettingsTransaction(onPlan.transaction.data).value).toEqual(onPlan.settings);
    const goExitVec = settingsVectors.settings.find((v) => v.name === "weathervane.v3/exit-before-expiry")!;
    expect(onPlan.transaction.settingsHash).toBe(goExitVec.settingsHash);
    expect(onPlan.transaction.settingsHash).not.toBe(offPlan.transaction.settingsHash);

    const onView = extractSignedPlanView(onPlan, registry)!;
    expect(onView.exitBeforeExpiry).toBe(true);
    expect(onView.finalDayExitLine).toBe("Sells back to tUSDC 24 hours before the plan ends.");

    const onHtml = renderToStaticMarkup(
      createElement(
        HireWorkspace,
        makeProps(onDraft, {
          signedPlan: onPlan,
          review: buildReviewFromPlan(onPlan),
        }),
      ),
    );
    const onText = stripTags(onHtml);
    const onToggleMatch = onHtml.match(/<input type="checkbox"[^>]*\/><span><strong>Sell back to cash before the plan ends<\/strong>/);
    expect(onToggleMatch).not.toBeNull();
    expect(onToggleMatch![0]).toContain("checked");
    expect(onText).toContain("30 days · 12% loss stop · Final-day exit");
    expect(onText).toContain(
      "Hold up to 60% tWBTC when the 50-day trend is up, and 100% tUSDC cash when it breaks. If your loss stop trips, Weathervane stops trading. Your tWBTC stays in your vault. Sells back to tUSDC 24 hours before the plan ends.",
    );
    expect(onText).toContain("Final day rule");
    expect(onText).toContain("24h before end");
    expect(onText).toContain("Sell back to tUSDC 24 hours before the plan ends · exitBeforeExpiry: true");
    expect(onText).toContain('"exitBeforeExpiry":true');
    expect(onText).toContain('"schemaVersion":"3"');
    expect(onText).toContain(goExitVec.settingsHash);

    // Existing weathervane.v2 signed plans remain supported in HireWorkspace.
    if (offPlan.settings.farmhand !== "weathervane" || offPlan.settings.schemaVersion !== "3") {
      throw new Error("Expected weathervane.v3 signed settings");
    }
    const { exitBeforeExpiry: _omitExit, ...wvBaseSettings } = offPlan.settings;
    void _omitExit;
    const legacyV2Plan: SignedHirePlan = {
      ...offPlan,
      settings: { ...wvBaseSettings, schemaVersion: "2" },
    };
    const legacyHtml = renderToStaticMarkup(
      createElement(HireWorkspace, makeProps(offDraft, { signedPlan: legacyV2Plan })),
    );
    const legacyText = stripTags(legacyHtml);
    expect(legacyText).toContain("PUBLIC ON-CHAIN SETTINGS · weathervane.v2");
    expect(legacyText).toContain("Hold up to 60% tWBTC when the 50-day trend is up");
    expect(legacyText).not.toContain("24 hours before the plan ends.");
  });
});
