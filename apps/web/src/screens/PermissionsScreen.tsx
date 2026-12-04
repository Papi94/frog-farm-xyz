"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useId, useState } from "react";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { useConfig, usePublicClient } from "wagmi";
import { writeContract } from "wagmi/actions";
import { erc20Abi, frogVaultAbi } from "@/abi";
import { art } from "@/art/manifest";
import { vaultHref } from "@/components/FarmContext";
import { HireWorkspace, type HireCompletionState, type HireReviewSnapshot } from "@/components/HireWorkspace";
import { Icon } from "@/components/icons";
import { SpotArt } from "@/components/SpotArt";
import { FieldError, fieldErrorProps, Notice, PoliteStatus } from "@/components/ui";
import { OwnerActionNote, useVaultScope, VaultGate, type VaultScope } from "@/components/VaultGate";
import { DEFAULT_MAX_FEED_AGE_SECONDS, DEFAULT_SPREAD_BPS, MAX_TOKEN_SPREAD_BPS, findFeed, findToken, type ChainConfig } from "@/config/chains";
import { useCurrentFarmhandSettings, useHireFarmhand } from "@/farmhands/settings/hooks";
import type { HireReview } from "@/farmhands/settings/prepare";
import { adapterInfo, knownAdapters } from "@/lib/adapters";
import type { VaultState } from "@/lib/chainReads";
import { errorMessage } from "@/lib/errors";
import { STRATEGY_ROSTER } from "@/lib/farmhandRoster";
import { parseAmount } from "@/lib/format";
import {
  buildBasketPermitOptions,
  buildCanonicalSettings,
  createInitialHireDraft,
  type HireFarmhandId,
  type HireSettingsDraft,
} from "@/lib/hireSettings";
import { useActivity, useTx } from "@/lib/hooks";
import { extractConfirmedGrants, nextStepAfter, txFlowPhase, txHashOf } from "@/lib/journey";
import { buildSetupPreview } from "@/lib/preview";
import { describeRevert } from "@/lib/revert";
import { encodeSingleHop, encodeTokenPair, encodeV4PoolKey, hasHooks, isDynamicFee, routeHash, V3_FEE_TIERS, type RouteEncoding } from "@/lib/route";
import { checkSetupRouteAvailability, type RouteAvailability } from "@/lib/routeAvailability";
import { wasSubmitted, type TxOutcome } from "@/lib/tx";
import {
  buildFloorSimulation,
  buildSetupCalls,
  decodeFloorSimulation,
  encodeMulticall,
  type FloorResult,
  type GrantParamsInput,
  type SetupInput,
  type VaultCall,
} from "@/lib/vaultCalls";
import {
  buildWizardSetup,
  initialWizardForm,
  routesByHash,
  wizardExpiry,
  type WindowChoice,
  type WizardForm,
  type WizardTokenRow,
} from "@/lib/wizard";

const ENCODING_LABEL: Record<RouteEncoding, string> = {
  "uniswap-v3-path": "Uniswap v3 packed path · tokenIn | fee | tokenOut",
  "uniswap-v4-poolkey": "Uniswap v4 exact PoolKey · 160 bytes",
  "token-pair": "OracleSwapAdapter pair · tokenIn + tokenOut",
};

interface BuiltReview extends HireReviewSnapshot {
  calls?: VaultCall[];
  hireReview?: HireReview;
}

function parseInitialFarmhand(rawFarmhand: string | null, customOperator: boolean, hasKnownOperator: boolean): HireFarmhandId {
  if (customOperator || !hasKnownOperator) return "custom";
  if (rawFarmhand === "weathervane" || rawFarmhand === "trench-digger" || rawFarmhand === "blue-chip" || rawFarmhand === "custom") {
    return rawFarmhand;
  }
  return "weathervane";
}

export function PermissionsScreen() {
  const scope = useVaultScope();
  const search = useSearchParams();
  const customOperator = search.get("operator") === "custom";
  const rawFarmhand = search.get("farmhand");

  return (
    <>
      <header className="permit-page-heading permit-hero-banner">
        <div className="permit-hero-lead">
          <SpotArt asset={art.contractScrollSeal} className="permit-hero-scroll" />
          <div>
            <p className="eyebrow">PERMISSIONS</p>
            <h1>Hire a Farmhand</h1>
            {scope.vault && (
              <p>
                Set your basket, strategy settings, and on-chain permissions in one signature for vault{" "}
                <strong>{scope.name}</strong> <span aria-hidden="true">·</span> {scope.config.name}
              </p>
            )}
          </div>
        </div>
        {scope.vault && (
          <Link className="game-btn game-btn-wood game-btn-sm" href={vaultHref("/revoke", scope.vault)}>
            <Icon name="gate" /> Revoke permissions
          </Link>
        )}
      </header>
      <VaultGate scope={scope}>
        {(state) => (
          <HireController
            key={`${scope.config.id}:${state.address}:${customOperator}:${rawFarmhand ?? ""}`}
            scope={scope}
            state={state}
            customOperator={customOperator}
            rawFarmhand={rawFarmhand}
          />
        )}
      </VaultGate>
    </>
  );
}

function HireController({
  scope,
  state,
  customOperator,
  rawFarmhand,
}: {
  scope: VaultScope;
  state: VaultState;
  customOperator: boolean;
  rawFarmhand: string | null;
}) {
  const { config } = scope;
  const wagmiConfig = useConfig();
  const client = usePublicClient({ chainId: config.id });
  const tx = useTx();
  const hire = useHireFarmhand({
    config,
    vault: state.address,
    account: scope.account,
    ownerActions: scope.ownerActions,
  });
  const activity = useActivity(config, state.address);
  const currentSettingsQuery = useCurrentFarmhandSettings(config, state.address, {
    activity: activity.data?.items,
  });
  const fieldId = useId();

  const operatorAddress = config.farmhandOperator;
  const knownOperator =
    operatorAddress?.toLowerCase() === scope.account?.toLowerCase() ||
    operatorAddress?.toLowerCase() === state.address.toLowerCase()
      ? undefined
      : operatorAddress;

  const initialFarmhand = parseInitialFarmhand(rawFarmhand, customOperator, Boolean(knownOperator));
  const stableDefault = hire.registry.settlement ?? config.tokens.find((t) => /USD/i.test(t.symbol)) ?? config.tokens[0];
  const initialAssets =
    hire.registry.assets.length > 0
      ? hire.registry.assets.slice(0, 1)
      : config.tokens.filter((t) => t.address.toLowerCase() !== stableDefault?.address.toLowerCase()).slice(0, 1);

  const [draft, setDraft] = useState<HireSettingsDraft>(() =>
    createInitialHireDraft({ farmhand: initialFarmhand, stable: stableDefault, initialAssets }),
  );
  const [customOperatorAddress, setCustomOperatorAddress] = useState("");
  const [advancedForm, setAdvancedForm] = useState<WizardForm>(() => initialWizardForm(config));
  const [advancedConfirmed, setAdvancedConfirmed] = useState(false);
  const [review, setReview] = useState<BuiltReview | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [completion, setCompletion] = useState<HireCompletionState>(null);
  const [checkingAgain, setCheckingAgain] = useState(false);

  const draftKey = JSON.stringify({ draft, customOperatorAddress, advancedForm, advancedConfirmed });
  const currentReview = review?.key === draftKey ? review : null;

  const updateDraft = (updater: (prev: HireSettingsDraft) => HireSettingsDraft) => {
    setDraft((prev) => updater(prev));
    hire.clearReview();
    setAcknowledged(false);
  };

  const updateAdvanced = (patch: (f: WizardForm) => void) => {
    setAdvancedForm((prev) => {
      const next = structuredClone(prev);
      patch(next);
      return next;
    });
    hire.clearReview();
    setAcknowledged(false);
  };

  const resolveOperator = (): Address | undefined => {
    if (draft.farmhand === "custom") {
      const t = customOperatorAddress.trim();
      return isAddress(t, { strict: false }) ? getAddress(t) : undefined;
    }
    return knownOperator;
  };

  const buildSetupFromBasket = (nowSeconds: bigint): { input?: SetupInput; errors: string[]; warnings: string[]; routeMap: Map<string, Hex> } => {
    const operator = resolveOperator();
    if (!operator) {
      return { errors: ["Enter a valid operator address."], warnings: [], routeMap: new Map() };
    }

    const windowChoice: WindowChoice =
      draft.windowHours === 1 ? "1h" : draft.windowHours === 6 ? "6h" : draft.windowHours === 24 ? "24h" : "custom";

    // For a 1-asset basket, reuse buildWizardSetup verbatim so every existing validation & encoding rule holds identically.
    if (draft.basket.length === 1 && draft.stableAddress) {
      const only = draft.basket[0];
      const synced = structuredClone(advancedForm);
      synced.grant.operator = operator;
      synced.grant.stableToken = draft.stableAddress;
      synced.grant.stockToken = only.address;
      synced.grant.expiryDays = String(draft.expiryDays);
      synced.grant.buy = {
        enabled: true,
        perTrade: only.buyCap,
        budget: only.buyBudget,
        maxExecutions: String(draft.maxTradesPerWindow),
        window: windowChoice,
        customWindowHours: String(draft.windowHours),
      };
      synced.grant.sell = {
        enabled: draft.farmhand !== "trench-digger",
        perTrade: only.sellCap,
        budget: only.sellBudget,
        maxExecutions: String(draft.maxTradesPerWindow),
        window: windowChoice,
        customWindowHours: String(draft.windowHours),
      };
      const used = new Set([draft.stableAddress.toLowerCase(), only.address.toLowerCase()]);
      for (const row of synced.tokens) {
        row.include = used.has(row.address.toLowerCase());
      }
      const built = buildWizardSetup(synced, {
        nowSeconds,
        config,
        owner: scope.account,
        vault: state.address,
        existingAllowedTokens: new Set(state.tokens.filter((t) => t.config.allowed).map((t) => t.address.toLowerCase())),
        existingEnabledAdapters: new Set(state.adapters.filter((a) => a.enabled).map((a) => a.address.toLowerCase())),
      });
      return {
        input: built.input,
        errors: built.errors,
        warnings: built.warnings,
        routeMap: routesByHash(built.grants),
      };
    }

    // Multi-asset basket (2 to 12 assets): whitelist every basket token + stable and create per-asset grants in one multicall.
    const errors: string[] = [];
    const warnings: string[] = [];
    const routeMap = new Map<string, Hex>();
    const adapterAddr = advancedForm.adapter.trim();
    if (!isAddress(adapterAddr, { strict: false })) {
      errors.push("Adapter: choose a valid swap adapter address under Advanced.");
      return { errors, warnings, routeMap };
    }
    const adapter = getAddress(adapterAddr);
    const stableAddr = draft.stableAddress ? getAddress(draft.stableAddress) : undefined;
    if (!stableAddr) {
      errors.push("Choose a stable token.");
      return { errors, warnings, routeMap };
    }
    const expiry = wizardExpiry(String(draft.expiryDays), nowSeconds);
    if (!expiry) {
      errors.push("Enter a valid expiry in days.");
      return { errors, warnings, routeMap };
    }

    const usedAddrs = new Set([stableAddr.toLowerCase(), ...draft.basket.map((b) => b.address.toLowerCase())]);
    const tokenInputs: SetupInput["tokens"] = [];
    for (const row of advancedForm.tokens) {
      if (!usedAddrs.has(row.address.toLowerCase())) continue;
      if (!row.disableOracle && !isAddress(row.feed.trim(), { strict: false })) {
        errors.push(`${row.symbol}: enter a Chainlink USD feed under Advanced.`);
        continue;
      }
      const spread = Number(row.spreadBps || DEFAULT_SPREAD_BPS);
      const maxAge = Math.round(Number(row.maxAgeHours || DEFAULT_MAX_FEED_AGE_SECONDS / 3600) * 3600);
      tokenInputs.push({
        token: getAddress(row.address),
        config: {
          allowed: true,
          oracleCheckDisabled: row.disableOracle,
          feed: row.disableOracle ? "0x0000000000000000000000000000000000000000" : getAddress(row.feed.trim()),
          maxSpreadBps: spread,
          maxStaleness: maxAge,
        },
      });
    }

    const stableRow = advancedForm.tokens.find((t) => t.address.toLowerCase() === stableAddr.toLowerCase());
    const stableDecimals = stableRow?.decimals ?? 6;
    const windowSeconds = Math.max(60, Math.round(draft.windowHours * 3600));
    const maxExecutionsPerWindow = Math.max(1, Math.round(draft.maxTradesPerWindow));
    const grants: GrantParamsInput[] = [];

    const encodeRouteFor = (tokenIn: Address, tokenOut: Address): Hex | undefined => {
      if (advancedForm.grant.routeEncoding === "token-pair") {
        const bytes = encodeTokenPair(tokenIn, tokenOut);
        const h = routeHash(bytes);
        routeMap.set(h, bytes);
        return h;
      }
      if (advancedForm.grant.routeEncoding === "uniswap-v4-poolkey") {
        const pool = config.uniswapV4?.pools[advancedForm.grant.v4Pool];
        if (!pool) return undefined;
        const bytes = encodeV4PoolKey(pool.key);
        const h = routeHash(bytes);
        routeMap.set(h, bytes);
        return h;
      }
      const bytes = encodeSingleHop(tokenIn, advancedForm.grant.fee, tokenOut);
      const h = routeHash(bytes);
      routeMap.set(h, bytes);
      return h;
    };

    for (const item of draft.basket) {
      const assetAddr = getAddress(item.address);
      const buyPer = parseAmount(item.buyCap, stableDecimals);
      const buyTotal = parseAmount(item.buyBudget, stableDecimals);
      const buyHash = encodeRouteFor(stableAddr, assetAddr);
      if (!buyPer || !buyTotal || !buyHash) {
        errors.push(`${item.symbol}: enter valid buy cap and budget.`);
        continue;
      }
      grants.push({
        operator,
        adapter,
        tokenIn: stableAddr,
        tokenOut: assetAddr,
        maxAmountPerTrade: buyPer,
        totalBudget: buyTotal,
        expiry,
        routeHashes: [buyHash],
        windowSeconds,
        maxExecutionsPerWindow,
      });

      if (draft.farmhand !== "trench-digger") {
        const sellPer = parseAmount(item.sellCap, item.decimals);
        const sellTotal = parseAmount(item.sellBudget, item.decimals);
        const sellHash = encodeRouteFor(assetAddr, stableAddr);
        if (!sellPer || !sellTotal || !sellHash) {
          errors.push(`${item.symbol}: enter valid sell cap and budget.`);
          continue;
        }
        grants.push({
          operator,
          adapter,
          tokenIn: assetAddr,
          tokenOut: stableAddr,
          maxAmountPerTrade: sellPer,
          totalBudget: sellTotal,
          expiry,
          routeHashes: [sellHash],
          windowSeconds,
          maxExecutionsPerWindow,
        });
      }
    }

    if (errors.length > 0 || grants.length === 0) return { errors, warnings, routeMap };
    return {
      input: {
        adapter,
        adapterEnabled: true,
        tokens: tokenInputs,
        grants,
      },
      errors,
      warnings,
      routeMap,
    };
  };

  const runReview = async () => {
    setReviewing(true);
    setReview(null);
    setReviewError(undefined);
    setAcknowledged(false);
    try {
      const isHostedBasket = draft.farmhand === "weathervane" || draft.farmhand === "trench-digger";
      if (isHostedBasket) {
        const bundle = buildCanonicalSettings(draft, config.id);
        if (!bundle) {
          setReview({ key: draftKey, errors: ["Choose a settlement token and at least one basket asset."], warnings: [] });
          return;
        }
        const options = buildBasketPermitOptions(draft, advancedForm, advancedConfirmed);
        const hireReview = await hire.prepareHire(bundle.payload, options, knownOperator);
        const blockingErrors = hireReview.checks
          .filter((c) => c.severity === "blocking" && c.code !== "simulation-failed")
          .map((c) => c.text);
        const warnings = hireReview.checks.filter((c) => c.severity === "warning").map((c) => c.text);
        const simFailedCheck = hireReview.checks.find((c) => c.code === "simulation-failed");
        const simulation: BuiltReview["simulation"] =
          hireReview.simulation === "passed"
            ? { ok: true }
            : hireReview.simulation === "failed"
              ? { ok: false, error: simFailedCheck?.text ?? "Transaction simulation failed." }
              : !scope.ownerActions
                ? { skipped: "Connect the vault owner wallet on this network to simulate." }
                : undefined;

        let preview: BuiltReview["preview"];
        if (hireReview.permit && hireReview.transaction && hire.registry.adapter) {
          const setupInput: SetupInput = {
            adapter: hire.registry.adapter.address,
            adapterEnabled: true,
            tokens: hireReview.permit.tokenSettings,
            grants: hireReview.permit.grants.map((g) => g.params),
          };
          const tokenMeta = (t: Address) => {
            const regTok =
              hire.registry.settlement?.address.toLowerCase() === t.toLowerCase()
                ? hire.registry.settlement
                : hire.registry.assets.find((a) => a.address.toLowerCase() === t.toLowerCase());
            const onChain = state.tokens.find((v) => v.address.toLowerCase() === t.toLowerCase());
            const symbol = regTok?.symbol ?? onChain?.symbol;
            return symbol ? { symbol, decimals: regTok?.decimals ?? onChain?.decimals } : undefined;
          };
          preview = buildSetupPreview(setupInput, {
            chainId: config.id,
            chainName: config.name,
            vault: state.address,
            nowSeconds: state.nowSeconds,
            tokenMeta,
            feedLabel: (f) => findFeed(config, f)?.description,
            adapterLabel: (a) => adapterInfo(config, a)?.label,
            routesByHash: routesByHash(hireReview.permit.grants),
            existingTokenConfig: (t) => state.tokens.find((v) => v.address.toLowerCase() === t.toLowerCase())?.config,
            firstGrantId: state.nextGrantId,
            existingGrants: state.grants,
          });
        }

        setReview({
          key: draftKey,
          errors: blockingErrors,
          warnings,
          calls: hireReview.transaction?.calls,
          preview,
          simulation,
          checks: hireReview.checks,
          limitsStatement: hireReview.permit?.limits.statement,
          transaction: hireReview.transaction,
          canSign: hireReview.canSign,
          hireReview,
        });
        return;
      }

      if (!client) throw new Error("Could not connect to the chain RPC.");
      const [nowSeconds, nextGrantId] = await Promise.all([
        client.getBlock().then((b) => b.timestamp),
        client.readContract({ address: state.address, abi: frogVaultAbi, functionName: "nextGrantId" }),
      ]);
      const built = buildSetupFromBasket(nowSeconds);
      if (!built.input) {
        setReview({ key: draftKey, errors: built.errors, warnings: built.warnings });
        return;
      }
      const input = built.input;
      const calls = buildSetupCalls(input);

      let simulation: BuiltReview["simulation"];
      let floors: (FloorResult | { error: string })[] | undefined;
      let routeChecks: RouteAvailability[] | undefined;

      if (!scope.account) {
        simulation = { skipped: "Connect the owner wallet to simulate." };
      } else {
        try {
          await client.call({ account: scope.account, to: state.address, data: encodeMulticall(calls.map((c) => c.data)) });
          simulation = { ok: true };
        } catch (e) {
          simulation = { ok: false, error: describeRevert(e) };
        }
        if (simulation.ok && draft.basket.length === 1 && draft.stableAddress) {
          const single = buildWizardSetup(
            (() => {
              const s = structuredClone(advancedForm);
              s.grant.operator = resolveOperator() ?? "";
              s.grant.stableToken = draft.stableAddress;
              s.grant.stockToken = draft.basket[0].address;
              return s;
            })(),
            {
              nowSeconds,
              config,
              owner: scope.account,
              vault: state.address,
              existingAllowedTokens: new Set(state.tokens.filter((t) => t.config.allowed).map((t) => t.address.toLowerCase())),
              existingEnabledAdapters: new Set(state.adapters.filter((a) => a.enabled).map((a) => a.address.toLowerCase())),
            },
          );
          if (single.grants.length > 0) {
            routeChecks = await checkSetupRouteAvailability({
              config,
              owner: scope.account,
              vault: state.address,
              firstGrantId: nextGrantId,
              setupCalls: calls,
              grants: single.grants,
            });
          }
        }
        floors = await Promise.all(
          input.grants.map(async (g, i): Promise<FloorResult | { error: string }> => {
            try {
              const sim = buildFloorSimulation(calls, [g], nextGrantId + BigInt(i));
              const result = await client.call({ account: scope.account, to: state.address, data: sim.data });
              if (!result.data) return { error: "empty simulation result" };
              return decodeFloorSimulation(result.data, sim.floorOffset)[0];
            } catch (e) {
              return { error: describeRevert(e) };
            }
          }),
        );
      }

      const tokenMeta = (t: Address) => {
        const row = advancedForm.tokens.find((r) => r.address.toLowerCase() === t.toLowerCase());
        const onChain = state.tokens.find((v) => v.address.toLowerCase() === t.toLowerCase());
        const symbol = row?.symbol ?? onChain?.symbol;
        return symbol ? { symbol, decimals: row?.decimals ?? onChain?.decimals } : undefined;
      };

      const preview = buildSetupPreview(input, {
        chainId: config.id,
        chainName: config.name,
        vault: state.address,
        nowSeconds,
        tokenMeta,
        feedLabel: (f) => findFeed(config, f)?.description,
        adapterLabel: (a) => adapterInfo(config, a)?.label,
        routesByHash: built.routeMap,
        existingTokenConfig: (t) => state.tokens.find((v) => v.address.toLowerCase() === t.toLowerCase())?.config,
        floors,
        firstGrantId: nextGrantId,
        existingGrants: state.grants,
      });

      setReview({
        key: draftKey,
        errors: built.errors,
        warnings: built.warnings,
        calls,
        preview,
        simulation,
        routeChecks,
      });
    } catch (e) {
      setReviewError(errorMessage(e));
    } finally {
      setReviewing(false);
    }
  };

  const sign = async () => {
    if (!currentReview?.calls || !currentReview.simulation || !("ok" in currentReview.simulation) || !currentReview.simulation.ok) return;
    const isHostedBasket = draft.farmhand === "weathervane" || draft.farmhand === "trench-digger";
    if (isHostedBasket && (!currentReview.hireReview || !currentReview.hireReview.canSign)) {
      setReviewError("Build and simulate a fresh transaction for this vault before signing.");
      return;
    }
    if (currentReview.hireReview && !currentReview.hireReview.canSign) return;
    setReviewError(undefined);
    const expectedFirstId = state.nextGrantId;
    const strategy = STRATEGY_ROSTER.find((s) => s.id === draft.farmhand);
    const operatorName = draft.farmhand === "custom" ? "Your operator" : strategy?.name ?? "Weathervane";
    const isKnownFarmhand = draft.farmhand !== "custom";
    const bundle = buildCanonicalSettings(draft, config.id);

    let outcome: TxOutcome;
    try {
      outcome = isHostedBasket
        ? await hire.sign(currentReview.hireReview!)
        : await tx.run(config.id, () =>
            writeContract(wagmiConfig, {
              chainId: config.id,
              address: state.address,
              abi: frogVaultAbi,
              functionName: "multicall",
              args: [currentReview.calls!.map((c) => c.data)],
            }),
          );
    } catch (e) {
      setReviewError(errorMessage(e));
      setReview(null);
      setAcknowledged(false);
      return;
    }
    if (wasSubmitted(outcome)) {
      setReview(null);
      setAcknowledged(false);
      if (outcome.kind === "confirmed") {
        const grants = extractConfirmedGrants(outcome.receipt, state.address);
        setCompletion({
          kind: "confirmed",
          hash: outcome.hash,
          grants,
          operatorName,
          isKnownFarmhand,
          settingsSchemaId: bundle?.schemaId,
          settingsHash: currentReview.transaction?.settingsHash ?? bundle?.hash,
          assetCount: draft.basket.length,
        });
        void scope.state.refetch();
        void currentSettingsQuery.refetch();
      } else if (outcome.kind === "unconfirmed") {
        setCompletion({
          kind: "unconfirmed",
          hash: outcome.hash,
          expectedFirstId,
          operatorName,
          isKnownFarmhand,
          error: outcome.error,
        });
      } else if (outcome.kind === "reverted") {
        setCompletion({ kind: "reverted", hash: outcome.hash, error: "Transaction reverted on-chain." });
      }
    }
  };

  const checkUnconfirmed = async () => {
    if (completion?.kind !== "unconfirmed") return;
    setCheckingAgain(true);
    try {
      const refreshed = await scope.state.refetch();
      const landed = (refreshed.data?.grants ?? []).filter((g) => g.id >= completion.expectedFirstId);
      if (landed.length > 0) {
        const bundle = buildCanonicalSettings(draft, config.id);
        setCompletion({
          kind: "confirmed",
          hash: completion.hash,
          grants: landed.map((g) => ({
            grantId: g.id,
            operator: g.operator,
            tokenIn: g.tokenIn,
            tokenOut: g.tokenOut,
            maxAmountPerTrade: g.maxAmountPerTrade,
            totalBudget: g.totalBudget,
            expiry: g.expiry,
            windowSeconds: g.windowSeconds,
            maxExecutionsPerWindow: g.maxExecutionsPerWindow,
          })),
          operatorName: completion.operatorName,
          isKnownFarmhand: completion.isKnownFarmhand,
          settingsSchemaId: bundle?.schemaId,
          settingsHash: bundle?.hash,
          assetCount: draft.basket.length,
        });
      }
    } finally {
      setCheckingAgain(false);
    }
  };

  const resetForAnother = () => {
    setCompletion(null);
    setReview(null);
    setAcknowledged(false);
    hire.clearReview();
    hire.tx.reset();
    tx.reset();
  };

  const adapter = adapterInfo(config, advancedForm.adapter);
  const v4Pool = config.uniswapV4?.pools[advancedForm.grant.v4Pool];
  const activeTx = draft.farmhand === "weathervane" || draft.farmhand === "trench-digger" ? hire.tx : tx;
  const phase = txFlowPhase(activeTx.state);
  const hasHighSpread = advancedForm.tokens.some((row) => Number(row.spreadBps || DEFAULT_SPREAD_BPS) > DEFAULT_SPREAD_BPS);

  const advancedBody = (
    <div className="stack">
      <section className="card flow-form-sheet">
        <div className="flow-form-kicker">
          <Icon name="tools" /> STEP 1 · ADAPTER
        </div>
        <h2>Adapter and route</h2>
        <div className="form-grid">
          <label className="field">
            <span>Adapter address</span>
            <input
              value={advancedForm.adapter}
              list={`adapters-${config.id}`}
              placeholder="0x…"
              onChange={(e) =>
                updateAdvanced((f) => {
                  f.adapter = e.target.value;
                  const known = adapterInfo(config, e.target.value.trim());
                  if (known) f.grant.routeEncoding = known.routeEncoding;
                })
              }
            />
            <datalist id={`adapters-${config.id}`}>
              {knownAdapters(config).map((a) => (
                <option key={a.address} value={a.address}>
                  {a.label}
                </option>
              ))}
            </datalist>
            <small>{adapter ? `${adapter.label} · ${ENCODING_LABEL[adapter.routeEncoding]}` : ""}</small>
          </label>
          <label className="field">
            <span>Route format</span>
            <select
              value={advancedForm.grant.routeEncoding}
              disabled={Boolean(adapter)}
              onChange={(e) => updateAdvanced((f) => void (f.grant.routeEncoding = e.target.value as RouteEncoding))}
            >
              {(Object.keys(ENCODING_LABEL) as RouteEncoding[]).map((k) => (
                <option key={k} value={k}>
                  {ENCODING_LABEL[k]}
                </option>
              ))}
            </select>
          </label>
        </div>
        {advancedForm.grant.routeEncoding === "uniswap-v3-path" && (
          <label className="field">
            <span>Uniswap v3 pool fee</span>
            <select value={advancedForm.grant.fee} onChange={(e) => updateAdvanced((f) => void (f.grant.fee = Number(e.target.value)))}>
              {V3_FEE_TIERS.map((fee) => (
                <option key={fee} value={fee}>
                  {fee} · {(fee / 10_000).toFixed(2)}%
                </option>
              ))}
            </select>
          </label>
        )}
        {advancedForm.grant.routeEncoding === "uniswap-v4-poolkey" && (
          <label className="field">
            <span>Uniswap v4 pool · exact PoolKey</span>
            <select value={advancedForm.grant.v4Pool} onChange={(e) => updateAdvanced((f) => void (f.grant.v4Pool = Number(e.target.value)))}>
              {(config.uniswapV4?.pools ?? []).map((p, i) => (
                <option key={p.label} value={i}>
                  {p.label}
                </option>
              ))}
            </select>
            {v4Pool && (
              <small>
                hooks <span className="mono break">{v4Pool.key.hooks}</span>, fee {isDynamicFee(v4Pool.key) ? "dynamic" : v4Pool.key.fee}, tickSpacing{" "}
                {v4Pool.key.tickSpacing}
              </small>
            )}
          </label>
        )}
        {advancedForm.grant.routeEncoding === "uniswap-v4-poolkey" && v4Pool && (isDynamicFee(v4Pool.key) || hasHooks(v4Pool.key)) && (
          <Notice kind="warning">
            This pool uses hooks. Only the vault&apos;s oracle floor protects output, so keep the Chainlink oracle check enabled.
          </Notice>
        )}
      </section>

      <section className="card flow-form-sheet">
        <div className="flow-form-kicker">
          <Icon name="leaf" /> STEP 2 · TOKEN WHITELIST &amp; FEEDS
        </div>
        <h2>Token feeds, spreads, and staleness</h2>
        <p className="muted">
          Recommended spread is {DEFAULT_SPREAD_BPS} bps per token, cap is {MAX_TOKEN_SPREAD_BPS} bps, and default feed age is {DEFAULT_MAX_FEED_AGE_SECONDS / 3600} hours.
        </p>
        <datalist id={`feeds-${config.id}-${fieldId}`}>
          {config.feeds.map((f) => (
            <option key={f.address} value={f.address}>
              {f.description}
            </option>
          ))}
        </datalist>
        {advancedForm.tokens.map((row, i) => (
          <TokenRowEditor
            key={row.address}
            config={config}
            listId={`feeds-${config.id}-${fieldId}`}
            row={row}
            onChange={(patch) => updateAdvanced((f) => patch(f.tokens[i]))}
          />
        ))}
        {hasHighSpread && (
          <Notice kind="warning">
            <label className="flow-check">
              <input
                type="checkbox"
                checked={advancedConfirmed}
                onChange={(e) => {
                  setAdvancedConfirmed(e.target.checked);
                  hire.clearReview();
                  setAcknowledged(false);
                }}
              />
              <span>Confirm spreads above {DEFAULT_SPREAD_BPS} bps for this permission batch.</span>
            </label>
          </Notice>
        )}
        <CustomTokenAdder
          config={config}
          existing={advancedForm.tokens.map((t) => t.address.toLowerCase())}
          onAdd={(row) => updateAdvanced((f) => void f.tokens.push(row))}
        />
      </section>
    </div>
  );

  return (
    <HireWorkspace
      config={config}
      vaultName={scope.name}
      state={state}
      account={scope.account}
      ownerActions={scope.ownerActions}
      knownOperator={knownOperator}
      ownerNote={<OwnerActionNote scope={scope} />}
      advancedBody={advancedBody}
      customOperatorAddress={customOperatorAddress}
      onCustomOperatorChange={(next) => {
        setCustomOperatorAddress(next);
        hire.clearReview();
        setAcknowledged(false);
      }}
      draft={draft}
      onDraftChange={updateDraft}
      currentSettings={currentSettingsQuery.data?.settings}
      review={currentReview}
      reviewing={reviewing}
      reviewError={reviewError}
      acknowledged={acknowledged}
      onAcknowledgedChange={setAcknowledged}
      onBuildReview={() => void runReview()}
      onSign={() => void sign()}
      txState={activeTx.state}
      txBusy={activeTx.busy}
      inFlightPhase={phase === "in-flight"}
      inFlightHash={txHashOf(activeTx.state)}
      completion={completion}
      checkingAgain={checkingAgain}
      onCheckAgain={() => void checkUnconfirmed()}
      onReset={resetForAnother}
      nextLinks={nextStepAfter("hire", state.address)}
    />
  );
}

function TokenRowEditor({
  config,
  listId,
  row,
  onChange,
}: {
  config: ChainConfig;
  listId: string;
  row: WizardTokenRow;
  onChange: (patch: (r: WizardTokenRow) => void) => void;
}) {
  const feed = findFeed(config, row.feed);
  return (
    <fieldset className="flow-param-group ff-token-row">
      <legend>
        <strong>{row.symbol}</strong> <span className="mono small break">{row.address}</span>
      </legend>
      <div className="grid-3">
        <label className="field">
          <span>Chainlink USD feed</span>
          <input
            value={row.feed}
            placeholder="0x… feed address"
            list={listId}
            disabled={row.disableOracle}
            onChange={(e) => onChange((r) => void (r.feed = e.target.value))}
          />
          <small>{feed ? feed.description : ""}</small>
        </label>
        <label className="field">
          <span>Max spread · bps</span>
          <input
            inputMode="numeric"
            value={row.spreadBps}
            disabled={row.disableOracle}
            onChange={(e) => onChange((r) => void (r.spreadBps = e.target.value))}
          />
        </label>
        <label className="field">
          <span>Max feed age · hours</span>
          <input
            inputMode="decimal"
            value={row.maxAgeHours}
            disabled={row.disableOracle}
            onChange={(e) => onChange((r) => void (r.maxAgeHours = e.target.value))}
          />
        </label>
      </div>
      <details className="flow-envelope">
        <summary>Oracle opt-out · unsafe</summary>
        <div className="ff-advanced">
          <label className="flow-check">
            <input
              type="checkbox"
              checked={row.disableOracle}
              onChange={(e) =>
                onChange((r) => {
                  r.disableOracle = e.target.checked;
                  r.confirmDisable = false;
                })
              }
            />
            <span>Disable the oracle check for {row.symbol}. Unsafe.</span>
          </label>
          {row.disableOracle && (
            <Notice kind="danger">
              <p>
                Swaps involving {row.symbol} will have no on-chain Chainlink price floor. Default Farmhands refuse grants that use this token.
              </p>
              <label className="flow-check">
                <input
                  type="checkbox"
                  checked={row.confirmDisable}
                  onChange={(e) => onChange((r) => void (r.confirmDisable = e.target.checked))}
                />
                <span>I understand swaps with {row.symbol} have no oracle price floor and default Farmhands refuse this token.</span>
              </label>
            </Notice>
          )}
        </div>
      </details>
    </fieldset>
  );
}

function CustomTokenAdder({
  config,
  existing,
  onAdd,
}: {
  config: ChainConfig;
  existing: string[];
  onAdd: (row: WizardTokenRow) => void;
}) {
  const errorId = useId();
  const client = usePublicClient({ chainId: config.id });
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const add = async () => {
    if (busy) return;
    setError(undefined);
    const trimmed = address.trim();
    if (!isAddress(trimmed, { strict: false })) return setError("Not an address.");
    const token = getAddress(trimmed);
    if (existing.includes(token.toLowerCase())) return setError("Already listed.");
    if (!client) return;
    setBusy(true);
    try {
      const known = findToken(config, token);
      const [symbol, decimals] = await Promise.all([
        client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
        client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
      ]);
      onAdd({
        address: token,
        symbol: known?.symbol ?? symbol,
        decimals,
        include: true,
        feed: "",
        spreadBps: String(DEFAULT_SPREAD_BPS),
        maxAgeHours: String(DEFAULT_MAX_FEED_AGE_SECONDS / 3600),
        disableOracle: false,
        confirmDisable: false,
      });
      setAddress("");
    } catch (e) {
      setError(`Could not read the token: ${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ff-inline-form">
      <label className="field">
        <span>Add another ERC-20</span>
        <input
          {...fieldErrorProps(errorId, error)}
          aria-label="Custom token address"
          placeholder="0x… token address"
          value={address}
          readOnly={busy}
          onChange={(e) => {
            setAddress(e.target.value);
            setError(undefined);
          }}
        />
        <FieldError id={errorId} message={error} />
      </label>
      <button type="button" className="btn btn-secondary" onClick={add} aria-disabled={busy}>
        Add token
      </button>
      <PoliteStatus>{busy ? "Reading the token." : error ?? ""}</PoliteStatus>
    </div>
  );
}
