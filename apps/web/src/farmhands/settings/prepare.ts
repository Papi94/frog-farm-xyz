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
import { hireCadenceIssue, readFarmhandSettings, settingsBasket, settingsForNewHire, type FarmhandSettings } from "./validation";
import { buildSettingsOnlyTransaction, simulateSettingsTransaction, type SettingsTransaction } from "./transaction";

export type HireScope = { config: ChainConfig; vault: Address; account?: Address; ownerActions: boolean };
export type HirePreparationCheck = HireCheck | {
  code: "farmhand-unavailable" | "schema-invalid" | "settings-invalid" | "simulation-failed" | "simulation-passed" | "scope-unavailable"
    | "token-not-allowed" | "oracle-check-disabled" | "unbounded-price" | "spread-above-default" | "staleness-above-default" | "feed-stale"
    | "feed-answer-invalid" | "adapter-disabled" | "replace-unavailable";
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
};

type Request = ({ mode: "hire"; operator?: Address; replaceGrantIds?: readonly bigint[] } &
    ({ settings: unknown; options: BasketPermitOptions } | { draft: HireSettingsDraft; advanced?: HostedHireAdvanced }))
  | { mode: "settings-only"; settings: unknown; operator?: Address };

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
      const bound = readFarmhandSettings(settings, current);
      if (!bound.ok) return stop(bound.issues.map(({ code, path, message }) => {
        switch (code) {
          case "token-not-allowed": case "oracle-check-disabled": case "spread-above-default": case "staleness-above-default":
          case "feed-stale": case "feed-answer-invalid": case "adapter-disabled":
            return { code, path, severity: "blocking", text: message };
          default:
            return { code: "settings-invalid", path, severity: "blocking", text: message };
        }
      }));
      if (!current.updateAdapterEnabled) return stop([{
        code: "adapter-disabled", severity: "blocking", text: "A settings-only update requires the configured swap adapter to be enabled.",
      }]);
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
      transaction = plan.transaction;
      checks.push(...plan.checks);
      routeChecks = checkHireRoutes(client, config, registry, snapshot, transaction.calls, plan.grants);
    }
  } catch (error) {
    if (error instanceof HireSpreadConfirmationError) {
      return stop([{ code: "spread-confirmation", severity: "blocking", text: error.message, token: error.token.address }]);
    }
    return stop([{ code: "settings-invalid", severity: "blocking", text: errorMessage(error) }]);
  }

  const simulationCheck = withRouteDeadline<HirePreparationCheck>(simulateSettingsTransaction(client, account, transaction)
    .then((): HirePreparationCheck => ({ code: "simulation-passed", severity: "ok", text: "The exact transaction simulated successfully." }))
    .catch((error: unknown) => ({ code: "simulation-failed", severity: "blocking", text: describeRevert(error) })),
  () => ({ code: "simulation-failed", severity: "blocking", text: "The transaction simulation timed out. Try again." }), HIRE_READ_TIMEOUT_MS);
  const [routes, simulation] = await Promise.all([routeChecks, simulationCheck]);
  checks.push(...(routes ?? []), simulation);
  return {
    ...identity, checks, permit: plan, plan, settings: plan?.settings ?? settings, transaction, simulation: simulation.code === "simulation-passed" ? "passed" : "failed",
    canSign: checks.every(({ severity }) => severity !== "blocking"),
  };
}
