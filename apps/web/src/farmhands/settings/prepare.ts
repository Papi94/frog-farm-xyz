import { protectionReviewAllowsSigning, reviewTokenProtection, TOKEN_PROTECTION_REVIEW_TEXT, type TokenProtectionReview } from "@/lib/vaultSafety";
import type { Address, Hex } from "viem";
import type { ChainConfig } from "@/config/chains";
import { findHireAsset, getHireRegistry, sameToken } from "@/config/hireRegistry";
import { errorMessage } from "@/lib/errors";
import { buildCanonicalSettings, buildSignedHirePlan, type HireSettingsDraft, type HostedHireAdvanced, type SignedHirePlan } from "@/lib/hireSettings";
import { describeRevert } from "@/lib/revert";
import { withRouteDeadline } from "@/lib/routeAvailability";
import type { VaultCall } from "@/lib/vaultCalls";
import { HireSpreadConfirmationError, type BasketPermit, type BasketPermitOptions } from "./basket";
import { checkHireRoutes, hireReadClient, HIRE_READ_TIMEOUT_MS, readActiveHirePermit, readHireSnapshot, readLiveHireGrantIds, type HireCheck } from "./chainFacts";
import {
  ORACLE_CHECK_REQUIRED_TEXT, oracleOptionalGuards, oracleRequiredGuards, unboundedPriceSeverity, unboundedPriceText,
} from "@/lib/priceCheck";
import {
  hireCadenceIssue, readFarmhandSettings, settingsBasket, settingsForNewHire, unboundedPriceAssetPaths, oracleRequiredAssetPaths, type FarmhandSettings,
  type SettingsPermitContext,
} from "./validation";
import { buildSettingsOnlyTransaction, simulateSettingsTransaction, type SettingsTransaction } from "./transaction";

export type HireScope = { config: ChainConfig; vault: Address; account?: Address; ownerActions: boolean };
export type HirePreparationCheck = HireCheck | {
  code: "farmhand-unavailable" | "schema-invalid" | "settings-invalid" | "simulation-failed" | "simulation-passed" | "scope-unavailable"
    | "token-not-allowed" | "oracle-check-disabled" | "spread-above-default" | "staleness-above-default" | "feed-stale"
    | "feed-answer-invalid" | "adapter-disabled" | "replace-unavailable" | "unbounded-price" | "oracle-check-required"
    | "grants-will-be-invalidated" | "grant-invalidation-review-unavailable";
  severity: HireCheck["severity"];
  path?: string;
  text: string;
};
export type CustomHireTransaction = {
  vault: Address;
  calls: VaultCall[];
  inner: Hex[];
  data: Hex;
};
export type HireReview = {
  chainId: number;
  account?: Address;
  mode: "hire" | "settings-only" | "custom";
  /** The exact settings encoded in the reviewed transaction (hosted modes only). */
  settings?: FarmhandSettings;
  permit?: BasketPermit;
  plan?: SignedHirePlan;
  transaction?: SettingsTransaction;
  /** Exact simulated multicall bytes for custom / BYO hires without hosted FFS1 settings. */
  customTransaction?: CustomHireTransaction;
  simulation: "not-run" | "passed" | "failed";
  checks: HirePreparationCheck[];
  canSign: boolean;
  protectionReview?: TokenProtectionReview;
  protectionAcknowledgment?: string;
};

type Request = ({ mode: "hire"; operator?: Address; replaceGrantIds?: readonly bigint[]; protectionAcknowledgment?: string } &
    ({ settings: unknown; options: BasketPermitOptions } | { draft: HireSettingsDraft; advanced?: HostedHireAdvanced }))
  | { mode: "settings-only"; settings: unknown; operator?: Address };

/**
 * Price-bound checks for a permit context's price-check-off grants, by adapter:
 * - a production-profile guarded adapter refuses the swap: oracle-check-required, blocking on every chain;
 * - a plain adapter has no on-chain price bound: unbounded-price, blocking on mainnet and a plain warning on testnets;
 * - an oracle-optional guarded adapter bounds the price on-chain: nothing reported.
 * Empty without permit tokens.
 */
export function unboundedPriceChecks(config: ChainConfig, settings: FarmhandSettings, permit: SettingsPermitContext): HirePreparationCheck[] {
  const severity = unboundedPriceSeverity(config.id) === "error" ? "blocking" : "warning";
  const required = oracleRequiredAssetPaths(settings, permit, oracleRequiredGuards(config));
  return [
    ...required.map((path): HirePreparationCheck => ({ code: "oracle-check-required", severity: "blocking", path, text: ORACLE_CHECK_REQUIRED_TEXT })),
    ...unboundedPriceAssetPaths(settings, { ...permit, guardedAdapters: oracleOptionalGuards(config) })
      .filter((path) => !required.includes(path))
      .map((path): HirePreparationCheck => ({ code: "unbounded-price", severity, path, text: unboundedPriceText(config.id) })),
  ];
}

export function tokenProtectionCheck(review: TokenProtectionReview, acknowledgment?: string): HirePreparationCheck | undefined {
  if (review.code === "no-impact") return undefined;
  return { code: review.code, severity: protectionReviewAllowsSigning(review, acknowledgment) ? "warning" : "blocking",
    text: review.code === "grants-will-be-invalidated"
      ? `${TOKEN_PROTECTION_REVIEW_TEXT[review.code]} ${review.grantIds.map((id) => `#${id}`).join(", ")}`
      : TOKEN_PROTECTION_REVIEW_TEXT[review.code] };
}

export async function prepareHireReview(scope: HireScope, request: Request): Promise<HireReview> {
  const { config, vault, account, ownerActions } = scope;
  const identity = { chainId: config.id, account, mode: request.mode };
  function stop(checks: HirePreparationCheck[]): HireReview {
    return { ...identity, checks, simulation: "not-run", canSign: false };
  }
  if (!config.factory || !ownerActions || !account) {
    return stop([{ code: "scope-unavailable", severity: "blocking", text: "Connect the vault owner on the selected network." }]);
  }

  const registry = getHireRegistry(config);
  const raw = "draft" in request ? buildCanonicalSettings(request.draft, config.id)?.payload : request.settings;
  const parsed = readFarmhandSettings(raw, { chainId: config.id, stableDecimals: registry.settlement?.decimals });
  if (!parsed.ok) return stop(parsed.issues.map(({ code, path, message }) => ({
    code: code === "schema-invalid" ? code : "settings-invalid", severity: "blocking", path, text: `${path === "$" ? "Settings" : path.slice(1)}. ${message}`,
  })));

  const settings = request.mode === "hire" ? settingsForNewHire(parsed.settings) : parsed.settings;
  const entry = registry.roster.find(({ id }) => id === settings.farmhand);
  if (entry?.mode !== "basket" || entry.availability !== "available") {
    return stop([{ code: "farmhand-unavailable", severity: "blocking", text: "This Farmhand is unavailable for hire on this network." }]);
  }

  const cadence = hireCadenceIssue(settings);
  if (cadence) return stop([{ code: "settings-invalid", severity: "blocking", text: cadence.message }]);

  const client = hireReadClient(config);
  let transaction: SettingsTransaction;
  const checks: HirePreparationCheck[] = [];
  let plan: SignedHirePlan | undefined;
  let routeChecks: Promise<HireCheck[]> | undefined;
  try {
    const operator = request.operator ?? config.farmhandOperator;
    const stable = registry.settlement;
    if (!operator || !config.farmhandOperator || !sameToken(operator, config.farmhandOperator) || !stable || !sameToken(stable.address, settings.stable)) {
      throw new Error("Choose the chain’s configured settlement token and Farmhand operator.");
    }
    const intents = settingsBasket(settings, stable.decimals);
    const assets = intents.map(({ token }) => {
      const asset = findHireAsset(registry, token);
      if (!asset) throw new Error(`${token} is not available in this chain’s basket registry.`);
      return asset;
    });
    if (request.mode === "settings-only") {
      // This update creates no grants. A hire below validates its own proposed grants instead.
      const updateAdapter = registry.adapter?.address;
      if (!updateAdapter) throw new Error("A settings-only update requires a configured swap adapter.");
      const pairs = intents.flatMap(({ sides }, i) => sides.map((side) => side === "buy"
        ? { in: stable.address, out: assets[i].address } : { in: assets[i].address, out: stable.address }));
      const current = await readActiveHirePermit(client, { vault, operator, chainId: config.id, stableDecimals: stable.decimals, pairs, updateAdapter });
      if (!current) return stop([{ code: "rpc-unavailable", severity: "blocking", text: "Could not check the active Farmhand permits." }]);
      const bound = readFarmhandSettings(settings, { ...current, guardedAdapters: oracleOptionalGuards(config) });
      const required = oracleRequiredAssetPaths(settings, current, oracleRequiredGuards(config));
      if (!bound.ok) return stop(bound.issues.map(({ code, path, message }): HirePreparationCheck => {
        if (code === "unbounded-price" && required.includes(path)) {
          return { code: "oracle-check-required", path, severity: "blocking", text: ORACLE_CHECK_REQUIRED_TEXT };
        }
        switch (code) {
          case "token-not-allowed": case "oracle-check-disabled": case "spread-above-default": case "staleness-above-default":
          case "feed-stale": case "feed-answer-invalid": case "adapter-disabled": case "unbounded-price":
            return { code, path, severity: "blocking", text: message };
          default:
            return { code: "settings-invalid", path, severity: "blocking", text: message };
        }
      }));
      if (!current.updateAdapterEnabled) return stop([{
        code: "adapter-disabled", severity: "blocking", text: "A settings-only update requires the configured swap adapter to be enabled.",
      }]);
      // On testnets a price-check-off grant through a plain adapter is allowed, with a plain warning; a production
      // guard blocks on every chain.
      const priceChecks = unboundedPriceChecks(config, settings, current);
      if (priceChecks.some(({ severity }) => severity === "blocking")) return stop(priceChecks);
      checks.push(...priceChecks);
      transaction = buildSettingsOnlyTransaction(vault, updateAdapter, settings);
    } else {
      if ("options" in request && settings.farmhand === "weathervane" && settings.schemaVersion === "1" && settings.comfort !== request.options.comfort.toLowerCase()) {
        throw new Error("Match the comfort level in the settings and permit.");
      }
      const { snapshot, checks: snapshotChecks } = await readHireSnapshot(client, { vault, owner: account, operator, stable, tokens: [stable, ...assets] });
      if (!snapshot || snapshotChecks.some(({ severity }) => severity === "blocking")) return stop(snapshotChecks);
      const liveGrantIds = await readLiveHireGrantIds(client, { vault, operator, snapshot });
      if (!liveGrantIds) return stop([{ code: "replace-unavailable", severity: "blocking", text: "Could not check every active permission. Try again or stop the active plan first." }]);
      const input = "draft" in request ? { draft: request.draft, advanced: request.advanced } : { settings, options: request.options };
      plan = buildSignedHirePlan({ ...input, mode: "hire", registry, snapshot, liveGrantIds, replaceGrantIds: request.replaceGrantIds });
      // The hire writes its own token settings, so the price bound is judged on those and on the plan's grants with
      // their adapters. The default hire turns every check on; a token it leaves off must go through an
      // oracle-optional guarded adapter on mainnet, and never through a production-profile one.
      const unbounded = unboundedPriceChecks(config, plan.settings, {
        chainId: config.id, now: Number(snapshot.nowSeconds), stableDecimals: stable.decimals,
        guardedAdapters: oracleOptionalGuards(config),
        grants: plan.grants.map(({ params }, i) => ({
          grantId: (plan!.firstGrantId + BigInt(i)).toString(), in: params.tokenIn, out: params.tokenOut, adapter: params.adapter,
          maxAmountPerTrade: params.maxAmountPerTrade.toString(), totalBudget: params.totalBudget.toString(),
          expiry: Number(params.expiry), revoked: false, maxExecutionsPerWindow: params.maxExecutionsPerWindow,
          windowSeconds: params.windowSeconds,
        })),
        tokens: plan.tokenSettings.map(({ token, config: c }) => ({
          address: token, allowed: c.allowed, oracleCheckDisabled: c.oracleCheckDisabled, feed: c.feed,
          maxSpreadBps: c.maxSpreadBps, maxStaleness: c.maxStaleness,
        })),
      });
      if (unbounded.some(({ severity }) => severity === "blocking")) return stop([...plan.checks, ...unbounded]);
      transaction = plan.transaction;
      checks.push(...plan.checks, ...unbounded);
      routeChecks = checkHireRoutes(client, config, registry, snapshot, transaction.calls, plan.grants);
    }
  } catch (error) {
    if (error instanceof HireSpreadConfirmationError) {
      return stop([{ code: "spread-confirmation", severity: "blocking", text: error.message, token: error.token.address }]);
    }
    return stop([{ code: "settings-invalid", severity: "blocking", text: errorMessage(error) }]);
  }

  const protectionAcknowledgment = request.mode === "hire" ? request.protectionAcknowledgment : undefined;
  const protectionReview = request.mode === "hire" ? await reviewTokenProtection(client, vault, transaction.data) : undefined;
  const protectionCheck = protectionReview && tokenProtectionCheck(protectionReview, protectionAcknowledgment);
  if (protectionCheck) checks.push(protectionCheck);

  const simulationCheck = withRouteDeadline<HirePreparationCheck>(simulateSettingsTransaction(client, account, transaction)
    .then((): HirePreparationCheck => ({ code: "simulation-passed", severity: "ok", text: "The exact transaction simulated successfully." }))
    .catch((error: unknown) => ({ code: "simulation-failed", severity: "blocking", text: describeRevert(error) })),
  () => ({ code: "simulation-failed", severity: "blocking", text: "The transaction simulation timed out. Try again." }), HIRE_READ_TIMEOUT_MS);
  const [routes, simulation] = await Promise.all([routeChecks, simulationCheck]);
  checks.push(...(routes ?? []), simulation);
  return {
    ...identity, checks, protectionReview, protectionAcknowledgment, permit: plan, plan, settings: plan?.settings ?? settings, transaction, simulation: simulation.code === "simulation-passed" ? "passed" : "failed",
    canSign: checks.every(({ severity }) => severity !== "blocking"),
  };
}
