"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { getAbiItem, getAddress, isAddress, toFunctionSelector, toFunctionSignature, type Address } from "viem";
import { usePublicClient } from "wagmi";
import { erc20Abi, frogVaultAbi } from "@/abi";
import { art } from "@/art/manifest";
import { useFarmVaults, vaultHref } from "@/components/FarmContext";
import { HireWorkspace, type HireCompletionState } from "@/components/HireWorkspace";
import { Icon } from "@/components/icons";
import { useRevoke } from "@/components/ownerActions";
import type { WakeupExecutionSummary } from "@/components/SignedFlowState";
import { SpotArt } from "@/components/SpotArt";
import { resolveTradeSide, selectLatestVerifiedReport } from "@/components/vault/vaultAdapters";
import { FieldError, fieldErrorProps, Notice, PoliteStatus } from "@/components/ui";
import { OwnerActionNote, useVaultScope, VaultGate, type VaultScope } from "@/components/VaultGate";
import { DEFAULT_MAX_FEED_AGE_SECONDS, DEFAULT_SPREAD_BPS, MAX_TOKEN_SPREAD_BPS, findFeed, findToken, type ChainConfig } from "@/config/chains";
import { findHireAsset } from "@/config/hireRegistry";
import { hireReadClient, readHireSnapshot } from "@/farmhands/settings/chainFacts";
import { useCurrentFarmhandSettings, useHireFarmhand } from "@/farmhands/settings/hooks";
import { decodeSettingsTransaction } from "@/farmhands/settings/transaction";
import { adapterInfo, knownAdapters } from "@/lib/adapters";
import type { VaultState } from "@/lib/chainReads";
import { buildCustomBasketSetup } from "@/lib/customBasketSetup";
import { checkHostedHireGuard, deriveVaultHostedFarmhand, describeCurrentSettingsState } from "@/lib/currentSettingsState";
import { errorMessage } from "@/lib/errors";
import { STRATEGY_ROSTER } from "@/lib/farmhandRoster";
import { formatTokenAmount, shortAddress } from "@/lib/format";
import { orderedGrantIds } from "@/lib/grantReplacement";
import {
  buildCanonicalSettings,
  buildSignedHirePlan,
  createInitialHireDraft,
  type HireFarmhandId,
  type HireSettingsDraft,
  type HostedHireAdvanced,
} from "@/lib/hireSettings";
import { useCompleteHostedGrants } from "@/lib/hooks";
import { useActivity as useGroupedActivity } from "@/lib/indexer/activity";
import { useTabVisible } from "@/lib/indexer/client";
import { useHeartbeat } from "@/lib/indexer/heartbeat";
import { useVaultSummary } from "@/lib/indexer/summary";
import { extractConfirmedGrants, txFlowPhase, txHashOf } from "@/lib/journey";
import { estimateNetworkFee } from "@/lib/networkFee";
import { isLivePermit } from "@/lib/policy";
import { buildSetupPreview, type PreviewCall } from "@/lib/preview";
import { chainlinkOffLine, probeVaultGuardSettings } from "@/lib/protections";
import { describeRevert } from "@/lib/revert";
import { hasHooks, isDynamicFee, V3_FEE_TIERS, type RouteEncoding } from "@/lib/route";
import { checkSetupRouteAvailability, type RouteAvailability } from "@/lib/routeAvailability";
import {
  buildFloorSimulation,
  buildSetupCalls,
  decodeFloorSimulation,
  encodeMulticall,
  type FloorResult,
  type SetupInput,
} from "@/lib/vaultCalls";
import {
  buildWizardSetup,
  initialWizardForm,
  routesByHash,
  type WizardForm,
  type WizardTokenRow,
} from "@/lib/wizard";
import {
  buildCustomBuiltReview,
  buildHostedBuiltReview,
  executeHireSign,
  type BuiltHireReview,
} from "./hireSignFlow";

const ENCODING_LABEL: Record<RouteEncoding, string> = {
  "uniswap-v3-path": "Uniswap v3 packed path · tokenIn | fee | tokenOut",
  "uniswap-v4-poolkey": "Uniswap v4 exact PoolKey · 160 bytes",
  "token-pair": "OracleSwapAdapter pair · tokenIn + tokenOut",
};

export function resolveDefaultHireFarmhand(input: {
  rawFarmhand: string | null;
  customOperator: boolean;
  hasKnownOperator: boolean;
  activeHostedFarmhand?: "weathervane" | "trench-digger" | "balancer";
}): HireFarmhandId {
  if (input.customOperator || !input.hasKnownOperator) return "custom";
  if (
    input.rawFarmhand === "weathervane" ||
    input.rawFarmhand === "trench-digger" ||
    input.rawFarmhand === "blue-chip" ||
    input.rawFarmhand === "custom"
  ) {
    return input.rawFarmhand;
  }
  if (
    input.activeHostedFarmhand === "trench-digger" ||
    input.activeHostedFarmhand === "weathervane"
  ) {
    return input.activeHostedFarmhand;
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
            <p className="eyebrow">HIRE A FARMHAND</p>
            <h1>Set up your plan</h1>
            {scope.vault && (
              <p>
                See what happens to your money, pick how careful to be, and choose how your plan ends in one signature for vault{" "}
                <strong>{scope.name}</strong> <span aria-hidden="true">·</span> {scope.config.name}.
              </p>
            )}
          </div>
        </div>
        {scope.vault && (
          <Link className="game-btn game-btn-wood game-btn-sm" href={vaultHref("/revoke", scope.vault)}>
            <Icon name="gate" /> Stop permissions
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
  const client = usePublicClient({ chainId: config.id });
  const hire = useHireFarmhand({
    config,
    vault: state.address,
    account: scope.account,
    ownerActions: scope.ownerActions,
  });
  const { list: ownedVaults } = useFarmVaults();
  const tabVisible = useTabVisible();
  const summaryQuery = useVaultSummary(config, state.address);
  const completeHosted = useCompleteHostedGrants(config, state);
  const liveHostedGrantIds = useMemo(() => {
    const hosted = config.farmhandOperator?.toLowerCase();
    if (!hosted) return [];
    return orderedGrantIds(
      completeHosted.grants
        .filter((grant) => grant.operator.toLowerCase() === hosted && isLivePermit(grant, completeHosted.nowSeconds))
        .map((grant) => grant.id),
    );
  }, [config.farmhandOperator, completeHosted.grants, completeHosted.nowSeconds]);
  const summaryPlan = summaryQuery.data?.plan ?? null;
  const activeHostedPlanId = useMemo(() => {
    if (!summaryPlan || summaryPlan.kind !== "hosted" || liveHostedGrantIds.length === 0) return undefined;
    const liveSet = new Set(liveHostedGrantIds.map(String));
    return summaryPlan.grants.some((grant) => liveSet.has(grant.grantId))
      ? summaryPlan.planId
      : undefined;
  }, [summaryPlan, liveHostedGrantIds]);
  const activeHostedExpectedFarmhand =
    activeHostedPlanId &&
    summaryPlan?.settingsStatus === "verified" &&
    (summaryPlan.farmhand === "weathervane" || summaryPlan.farmhand === "trench-digger")
      ? summaryPlan.farmhand
      : undefined;
  const currentSettingsQuery = useCurrentFarmhandSettings(config, state.address, {
    transactionHash: activeHostedPlanId,
    expectedFarmhand: activeHostedExpectedFarmhand,
    liveGrantIds: liveHostedGrantIds,
    scanRecent: !config.indexerUrl,
    enabled: liveHostedGrantIds.length > 0 || !completeHosted.complete,
  });
  const currentSettingsState = describeCurrentSettingsState(config, currentSettingsQuery);
  const hostedFarmhand = deriveVaultHostedFarmhand({
    config,
    state: { grants: completeHosted.grants, nowSeconds: completeHosted.nowSeconds },
    settingsState: currentSettingsState,
    summaryPlan,
  });
  const activeHostedName = hostedFarmhand.status === "active" ? hostedFarmhand.identity.name : undefined;
  const activeHostedFarmhandId =
    completeHosted.complete &&
    hostedFarmhand.status === "active" &&
    (hostedFarmhand.identity.farmhand === "weathervane" ||
      hostedFarmhand.identity.farmhand === "trench-digger")
      ? hostedFarmhand.identity.farmhand
      : undefined;
  const stopHostedFarmhand = useRevoke(scope, state, {
    pause: true,
    farmhandLabel: activeHostedName,
    onConfirmed: () => {
      hire.clearReview();
      hire.tx.reset();
      setReview(null);
      setAcknowledged(false);
      setWalletCancelled(false);
      void completeHosted.refetch();
      void currentSettingsQuery.refetch();
      void summaryQuery.refetch();
    },
  });
  const fieldId = useId();

  const operatorAddress = config.farmhandOperator;
  const knownOperator =
    operatorAddress?.toLowerCase() === scope.account?.toLowerCase() ||
    operatorAddress?.toLowerCase() === state.address.toLowerCase()
      ? undefined
      : operatorAddress;

  const initialFarmhand = resolveDefaultHireFarmhand({
    rawFarmhand,
    customOperator,
    hasKnownOperator: Boolean(knownOperator),
    activeHostedFarmhand: activeHostedFarmhandId,
  });
  const stableDefault = hire.registry.settlement ?? config.tokens.find((t) => /USD/i.test(t.symbol)) ?? config.tokens[0];
  const initialAssets =
    hire.registry.assets.length > 0
      ? hire.registry.assets.slice(0, 1)
      : config.tokens.filter((t) => t.address.toLowerCase() !== stableDefault?.address.toLowerCase()).slice(0, 1);

  const [draftState, setDraftState] = useState<{ draft: HireSettingsDraft; userTouched: boolean }>(() => ({
    draft: createInitialHireDraft({ farmhand: initialFarmhand, stable: stableDefault, initialAssets }),
    userTouched: false,
  }));
  const autoFarmhand =
    !rawFarmhand &&
    !customOperator &&
    knownOperator &&
    !draftState.userTouched &&
    activeHostedFarmhandId &&
    draftState.draft.farmhand !== activeHostedFarmhandId
      ? activeHostedFarmhandId
      : undefined;
  const draft = autoFarmhand
    ? createInitialHireDraft({ farmhand: autoFarmhand, stable: stableDefault, initialAssets })
    : draftState.draft;
  const [customOperatorAddress, setCustomOperatorAddress] = useState("");
  const [advancedForm, setAdvancedForm] = useState<WizardForm>(() => initialWizardForm(config));
  const [advancedConfirmed, setAdvancedConfirmed] = useState(false);
  const [review, setReview] = useState<BuiltHireReview | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [walletCancelled, setWalletCancelled] = useState(false);
  const [completion, setCompletion] = useState<HireCompletionState>(null);
  const [checkingAgain, setCheckingAgain] = useState(false);
  const [wakeupClockMs, setWakeupClockMs] = useState(0);

  const wakeupActive = Boolean(completion?.kind === "confirmed" && completion.isKnownFarmhand);
  const wakeupHeartbeat = useHeartbeat(
    config,
    wakeupActive ? state.address : undefined,
    {
      hireConfirmedAtMs:
        wakeupActive && completion?.kind === "confirmed" ? completion.confirmedAtMs : undefined,
      verifiedSettingsHash:
        wakeupActive && completion?.kind === "confirmed" && completion.settingsBound
          ? completion.settingsHash
          : undefined,
    },
  );
  const wakeupActivity = useGroupedActivity(
    config,
    wakeupActive ? state.address : undefined,
    { limit: 10 },
  );
  const confirmedGrantIds = useMemo(
    () =>
      completion?.kind === "confirmed"
        ? completion.grants.map((grant) => grant.grantId.toString())
        : [],
    [completion],
  );
  const heartbeatMatchesNewPlan = Boolean(
    wakeupActive &&
      completion?.kind === "confirmed" &&
      wakeupHeartbeat.data?.planId &&
      wakeupHeartbeat.data.planId.toLowerCase() === completion.hash.toLowerCase(),
  );
  const wakeupLatestExecution = useMemo<WakeupExecutionSummary | null>(() => {
    if (!wakeupActive || completion?.kind !== "confirmed") return null;
    const formatSideAndAmounts = (
      tokenIn: Address,
      tokenOut: Address,
      amountInRaw: string,
      amountOutRaw: string,
      txHash: `0x${string}`,
      blockTime?: string | null,
      grantId?: string | null,
      explicitSide?: "buy" | "sell",
    ): WakeupExecutionSummary => {
      const inMeta =
        state.tokens.find((t) => t.address.toLowerCase() === tokenIn.toLowerCase()) ??
        config.tokens.find((t) => t.address.toLowerCase() === tokenIn.toLowerCase());
      const outMeta =
        state.tokens.find((t) => t.address.toLowerCase() === tokenOut.toLowerCase()) ??
        config.tokens.find((t) => t.address.toLowerCase() === tokenOut.toLowerCase());
      const inSymbol = inMeta?.symbol ?? shortAddress(tokenIn);
      const outSymbol = outMeta?.symbol ?? shortAddress(tokenOut);
      const amountInLabel =
        inMeta?.decimals !== undefined
          ? formatTokenAmount(BigInt(amountInRaw), inMeta.decimals, inSymbol)
          : `${amountInRaw} ${inSymbol}`;
      const amountOutLabel =
        outMeta?.decimals !== undefined
          ? formatTokenAmount(BigInt(amountOutRaw), outMeta.decimals, outSymbol)
          : `${amountOutRaw} ${outSymbol}`;
      const resolvedSide =
        explicitSide ??
        resolveTradeSide({
          grantId,
          tokenIn,
          tokenOut,
          config,
          plan: summaryPlan,
          stableAddress: draft.stableAddress,
        }) ??
        "buy";
      return {
        side: resolvedSide,
        amountInLabel,
        amountOutLabel,
        txHash,
        blockTime: blockTime ?? null,
      };
    };

    const hbExec = wakeupHeartbeat.data?.latestExecution;
    if (
      hbExec &&
      (heartbeatMatchesNewPlan ||
        (confirmedGrantIds.length > 0 && confirmedGrantIds.includes(hbExec.grantId)))
    ) {
      return formatSideAndAmounts(
        hbExec.tokenIn,
        hbExec.tokenOut,
        hbExec.amountIn,
        hbExec.amountOut,
        hbExec.txHash,
        hbExec.blockTime,
        hbExec.grantId,
      );
    }

    const tradeItem = (wakeupActivity.data?.items ?? []).find((item) => {
      if (item.kind !== "trade") return false;
      if (confirmedGrantIds.length > 0) return confirmedGrantIds.includes(item.grantId);
      if (completion.confirmedAtMs) {
        return Number(item.time) * 1000 >= completion.confirmedAtMs - 15_000;
      }
      return false;
    });
    if (tradeItem && tradeItem.kind === "trade") {
      return formatSideAndAmounts(
        tradeItem.tokenIn,
        tradeItem.tokenOut,
        tradeItem.amountIn,
        tradeItem.amountOut,
        tradeItem.txHash,
        tradeItem.time,
        tradeItem.grantId,
        tradeItem.side,
      );
    }
    return null;
  }, [
    wakeupActive,
    completion,
    wakeupHeartbeat.data?.latestExecution,
    heartbeatMatchesNewPlan,
    confirmedGrantIds,
    wakeupActivity.data?.items,
    state.tokens,
    config,
    summaryPlan,
    draft.stableAddress,
  ]);
  const lastWakeupTradeRef = useRef<string | null>(null);
  const wakeupRefetchersRef = useRef({ state: scope.state.refetch, summary: summaryQuery.refetch });
  useEffect(() => {
    wakeupRefetchersRef.current = { state: scope.state.refetch, summary: summaryQuery.refetch };
  });
  const wakeupTradeTxHash = wakeupLatestExecution?.txHash.toLowerCase() ?? null;
  useEffect(() => {
    if (!wakeupTradeTxHash || lastWakeupTradeRef.current === wakeupTradeTxHash) return;
    lastWakeupTradeRef.current = wakeupTradeTxHash;
    void wakeupRefetchersRef.current.state({ cancelRefetch: false });
    void wakeupRefetchersRef.current.summary({ cancelRefetch: false });
  }, [wakeupTradeTxHash]);
  const wakeupSelection = useMemo(() => {
    if (!heartbeatMatchesNewPlan) {
      return {
        report: null,
        proof: wakeupHeartbeat.proofsPending
          ? ({ status: "pending", verified: false } as const)
          : null,
      };
    }
    return selectLatestVerifiedReport(wakeupHeartbeat.verifiedReports, {
      grantIds: confirmedGrantIds.length > 0 ? confirmedGrantIds : undefined,
      proofsPending: wakeupHeartbeat.proofsPending,
    });
  }, [
    heartbeatMatchesNewPlan,
    wakeupHeartbeat.verifiedReports,
    wakeupHeartbeat.proofsPending,
    confirmedGrantIds,
  ]);
  const wakeupConfirmedAtMs =
    wakeupActive && completion?.kind === "confirmed" ? completion.confirmedAtMs : undefined;
  const wakeupFirstCheckDone = Boolean(
    wakeupSelection.report && wakeupSelection.proof?.status === "verified",
  );
  useEffect(() => {
    if (!wakeupActive || wakeupConfirmedAtMs === undefined || wakeupFirstCheckDone) return;
    const timer = window.setInterval(() => setWakeupClockMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [wakeupActive, wakeupConfirmedAtMs, wakeupFirstCheckDone]);
  const wakeupElapsedSeconds =
    wakeupActive && wakeupConfirmedAtMs !== undefined && wakeupClockMs > wakeupConfirmedAtMs
      ? Math.floor((wakeupClockMs - wakeupConfirmedAtMs) / 1000)
      : 0;

  const isHostedBasket = draft.farmhand === "weathervane" || draft.farmhand === "trench-digger";
  const activeHostedGrantIds = useMemo(
    () =>
      completeHosted.complete && hostedFarmhand.status === "active"
        ? orderedGrantIds(hostedFarmhand.activeGrants.map((grant) => grant.id))
        : [],
    [completeHosted.complete, hostedFarmhand],
  );
  const activeHostedKey = activeHostedGrantIds.map(String).join(",");

  const hostedAdvanced = useMemo<HostedHireAdvanced>(() => {
    const spreadBps = Object.fromEntries(
      advancedForm.tokens.map(({ address, spreadBps: rawSpread }) => [
        address.toLowerCase(),
        Number(rawSpread || DEFAULT_SPREAD_BPS),
      ]),
    );
    const supportsV3Fee =
      hire.registry.adapter?.routeEncoding === "uniswap-v3-path" &&
      advancedForm.grant.routeEncoding === "uniswap-v3-path";
    return {
      spreadBps,
      v3Fee: supportsV3Fee ? advancedForm.grant.fee : undefined,
      confirmed: advancedConfirmed,
    };
  }, [advancedForm, advancedConfirmed, hire.registry.adapter?.routeEncoding]);

  const selectedHireAssets = useMemo(
    () =>
      draft.basket
        .map((row) => findHireAsset(hire.registry, row.address))
        .filter((asset): asset is NonNullable<typeof asset> => asset !== undefined),
    [draft.basket, hire.registry],
  );

  const snapshotOwner = scope.account ?? state.owner;
  const hireSnapshotQuery = useQuery({
    queryKey: [
      "hire-plan-snapshot",
      config.id,
      state.address.toLowerCase(),
      snapshotOwner.toLowerCase(),
      knownOperator?.toLowerCase(),
      hire.registry.settlement?.address.toLowerCase(),
      selectedHireAssets.map((asset) => asset.address.toLowerCase()).join(","),
    ],
    enabled:
      tabVisible &&
      isHostedBasket &&
      Boolean(config.factory) &&
      Boolean(knownOperator) &&
      Boolean(hire.registry.settlement) &&
      selectedHireAssets.length > 0,
    staleTime: 60_000,
    gcTime: 300_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () => {
      const stable = hire.registry.settlement!;
      return readHireSnapshot(hireReadClient(config), {
        vault: state.address,
        owner: snapshotOwner,
        operator: knownOperator!,
        stable,
        tokens: [stable, ...selectedHireAssets],
      });
    },
  });

  const liveSnapshot = hireSnapshotQuery.data?.snapshot;
  const liveSignedPlan = useMemo(() => {
    if (!isHostedBasket || !liveSnapshot) return null;
    try {
      return buildSignedHirePlan({
        mode: "hire",
        draft,
        advanced: hostedAdvanced,
        registry: hire.registry,
        snapshot: liveSnapshot,
        liveGrantIds: activeHostedGrantIds,
        replaceGrantIds: activeHostedGrantIds,
      });
    } catch {
      return null;
    }
  }, [
    isHostedBasket,
    liveSnapshot,
    draft,
    hostedAdvanced,
    hire.registry,
    activeHostedGrantIds,
  ]);

  const draftKey = JSON.stringify({
    draft,
    customOperatorAddress,
    advancedForm,
    advancedConfirmed,
    activeHostedKey,
  });
  const currentReview = review?.key === draftKey ? review : null;

  const updateDraft = (updater: (prev: HireSettingsDraft) => HireSettingsDraft) => {
    setDraftState((prev) => {
      const base =
        !rawFarmhand &&
        !customOperator &&
        knownOperator &&
        !prev.userTouched &&
        activeHostedFarmhandId &&
        prev.draft.farmhand !== activeHostedFarmhandId
          ? createInitialHireDraft({
              farmhand: activeHostedFarmhandId,
              stable: stableDefault,
              initialAssets,
            })
          : prev.draft;
      return { draft: updater(base), userTouched: true };
    });
    hire.clearReview();
    hire.tx.reset();
    setAcknowledged(false);
    setWalletCancelled(false);
  };

  const updateAdvanced = (patch: (f: WizardForm) => void) => {
    setAdvancedForm((prev) => {
      const next = structuredClone(prev);
      patch(next);
      return next;
    });
    hire.clearReview();
    hire.tx.reset();
    setAcknowledged(false);
    setWalletCancelled(false);
  };

  const resolveOperator = (): Address | undefined => {
    if (draft.farmhand === "custom") {
      const t = customOperatorAddress.trim();
      return isAddress(t, { strict: false }) ? getAddress(t) : undefined;
    }
    return knownOperator;
  };

  const buildSetupFromBasket = (nowSeconds: bigint) =>
    buildCustomBasketSetup({
      config,
      state,
      account: scope.account,
      operator: resolveOperator(),
      draft,
      advancedForm,
      advancedConfirmed,
      nowSeconds,
    });

  const runReview = async () => {
    setReviewing(true);
    setReview(null);
    setReviewError(undefined);
    setAcknowledged(false);
    setWalletCancelled(false);
    hire.tx.reset();
    try {
      const effectiveOperator = resolveOperator();
      const guard = checkHostedHireGuard({
        farmhand: draft.farmhand,
        effectiveOperator,
        hostedOperator: config.farmhandOperator,
        hostedGrantsComplete: completeHosted.complete,
        hostedGrantsLoading: completeHosted.loading,
        hostedGrantsError: completeHosted.error,
        hostedFarmhand,
      });
      const canAtomicReplace =
        isHostedBasket &&
        completeHosted.complete &&
        hostedFarmhand.status === "active" &&
        activeHostedGrantIds.length > 0;
      if (guard.blocked && !(guard.kind === "already-hired" && canAtomicReplace)) {
        setReviewError(guard.reason);
        return;
      }
      if (isHostedBasket) {
        const hireReview = await hire.prepareSignedHire(draft, {
          advanced: hostedAdvanced,
          replaceGrantIds: activeHostedGrantIds,
        });
        const signedPlan = hireReview.plan;
        const permit = signedPlan ?? hireReview.permit;
        let preview: BuiltHireReview["preview"];
        if (permit && hireReview.transaction && hire.registry.adapter) {
          const setupInput: SetupInput = {
            adapter: hire.registry.adapter.address,
            adapterEnabled: true,
            tokens: permit.tokenSettings,
            grants: permit.grants.map((g) => g.params),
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
          const revokedIds = signedPlan?.revokedGrantIds ?? [];
          const revokedSet = new Set(revokedIds);
          const basePreview = buildSetupPreview(setupInput, {
            chainId: config.id,
            chainName: config.name,
            vault: state.address,
            nowSeconds: state.nowSeconds,
            tokenMeta,
            feedLabel: (f) => findFeed(config, f)?.description,
            adapterLabel: (a) => adapterInfo(config, a)?.label,
            routesByHash: routesByHash(permit.grants),
            existingTokenConfig: (t) => state.tokens.find((v) => v.address.toLowerCase() === t.toLowerCase())?.config,
            firstGrantId: signedPlan?.firstGrantId ?? state.nextGrantId,
            existingGrants: state.grants.filter((g) => !revokedSet.has(g.id)),
          });
          const revokeTxCall = hireReview.transaction.calls.find((call) => call.functionName === "revoke");
          if (revokedIds.length > 0 && revokeTxCall) {
            const revokeItem = getAbiItem({ abi: frogVaultAbi, name: "revoke" });
            const revokeSig = toFunctionSignature(revokeItem);
            const revokePreviewCall: PreviewCall = {
              index: 0,
              functionName: "revoke",
              signature: revokeSig,
              selector: toFunctionSelector(revokeSig),
              data: revokeTxCall.data,
              items: [
                {
                  title: "arguments",
                  fields: revokedIds.map((id, idx) => ({
                    label: `grantIds[${idx}]`,
                    value: id.toString(),
                  })),
                },
              ],
            };
            preview = {
              ...basePreview,
              data: hireReview.transaction.data,
              calls: [revokePreviewCall, ...basePreview.calls.map((c, idx) => ({ ...c, index: idx + 1 }))],
            };
          } else {
            preview = { ...basePreview, data: hireReview.transaction.data };
          }
        }

        const fee =
          client && scope.account && hireReview.transaction && hireReview.simulation === "passed"
            ? await estimateNetworkFee(
                client,
                { account: scope.account, to: state.address, data: hireReview.transaction.data },
                config.chain.nativeCurrency,
              )
            : undefined;

        setReview(
          buildHostedBuiltReview({
            key: draftKey,
            hireReview,
            ownerActions: scope.ownerActions,
            preview,
            estimatedFee: fee?.label,
          }),
        );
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
      const hireReview = await hire.prepareCustomHire(calls);

      let floors: (FloorResult | { error: string })[] | undefined;
      let routeChecks: RouteAvailability[] | undefined;

      if (scope.account) {
        if (hireReview.simulation === "passed" && draft.basket.length === 1 && draft.stableAddress) {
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

      const fee =
        client && scope.account && hireReview.simulation === "passed"
          ? await estimateNetworkFee(
              client,
              { account: scope.account, to: state.address, data: encodeMulticall(calls.map((c) => c.data)) },
              config.chain.nativeCurrency,
            )
          : undefined;

      setReview(
        buildCustomBuiltReview({
          key: draftKey,
          errors: built.errors,
          warnings: built.warnings,
          hireReview,
          ownerActions: scope.ownerActions,
          preview,
          routeChecks,
          estimatedFee: fee?.label,
        }),
      );
    } catch (e) {
      setReviewError(errorMessage(e));
    } finally {
      setReviewing(false);
    }
  };

  const sign = async () => {
    const effectiveOperator = resolveOperator();
    const guard = checkHostedHireGuard({
      farmhand: draft.farmhand,
      effectiveOperator,
      hostedOperator: config.farmhandOperator,
      hostedGrantsComplete: completeHosted.complete,
      hostedGrantsLoading: completeHosted.loading,
      hostedGrantsError: completeHosted.error,
      hostedFarmhand,
    });
    const canAtomicReplace =
      isHostedBasket &&
      completeHosted.complete &&
      hostedFarmhand.status === "active" &&
      activeHostedGrantIds.length > 0;

    const expectedFirstId = state.nextGrantId;
    const strategy = STRATEGY_ROSTER.find((s) => s.id === draft.farmhand);
    const operatorName = draft.farmhand === "custom" ? "Your operator" : strategy?.name ?? "Weathervane";
    const farmhandSlug =
      draft.farmhand === "weathervane" || draft.farmhand === "trench-digger" ? draft.farmhand : undefined;
    const isKnownFarmhand = draft.farmhand !== "custom";
    const bundle = buildCanonicalSettings(draft, config.id);
    const replacedName = canAtomicReplace ? activeHostedName : undefined;
    const reviewedTx = currentReview?.transaction;

    const result = await executeHireSign({
      currentReview,
      guard,
      canAtomicReplace,
      signReview: hire.sign,
      setReview,
      setReviewError,
      setAcknowledged,
      setWalletCancelled,
      resetTx: hire.tx.reset,
    });

    if (result.status !== "submitted") return;
    const { outcome } = result;
    if (outcome.kind === "confirmed") {
      const grants = extractConfirmedGrants(outcome.receipt, state.address);
      let settingsBound = false;
      if (reviewedTx) {
        try {
          const decoded = decodeSettingsTransaction(reviewedTx.data);
          settingsBound = decoded.settingsHash === reviewedTx.settingsHash;
        } catch {
          settingsBound = false;
        }
      }
      setCompletion({
        kind: "confirmed",
        hash: outcome.hash,
        confirmedAtMs: Date.now(),
        grants,
        operatorName,
        farmhandSlug,
        isKnownFarmhand,
        replacedName,
        settingsSchemaId: bundle?.schemaId,
        settingsHash: reviewedTx?.settingsHash ?? bundle?.hash,
        settingsBound,
        hireConfirmedAtMs: isHostedBasket && reviewedTx ? Date.now() : undefined,
        assetCount: draft.basket.length,
      });
      void scope.state.refetch();
      void completeHosted.refetch();
      void currentSettingsQuery.refetch();
      void summaryQuery.refetch();
      void hireSnapshotQuery.refetch();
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
  };

  const checkUnconfirmed = async () => {
    if (completion?.kind !== "unconfirmed") return;
    setCheckingAgain(true);
    try {
      const refreshed = await scope.state.refetch();
      const landed = (refreshed.data?.grants ?? []).filter((g) => g.id >= completion.expectedFirstId);
      if (landed.length > 0) {
        const bundle = buildCanonicalSettings(draft, config.id);
        let settingsBound = false;
        let verifiedHash = bundle?.hash;
        if (client && completion.isKnownFarmhand) {
          try {
            const tx = await client.getTransaction({ hash: completion.hash });
            const decoded = decodeSettingsTransaction(tx.input);
            settingsBound = !bundle?.hash || decoded.settingsHash === bundle.hash;
            verifiedHash = decoded.settingsHash;
          } catch {
            settingsBound = false;
          }
        }
        setCompletion({
          kind: "confirmed",
          hash: completion.hash,
          confirmedAtMs: Date.now(),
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
          farmhandSlug:
            draft.farmhand === "weathervane" || draft.farmhand === "trench-digger"
              ? draft.farmhand
              : undefined,
          isKnownFarmhand: completion.isKnownFarmhand,
          settingsSchemaId: bundle?.schemaId,
          settingsHash: verifiedHash,
          settingsBound,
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
    setWalletCancelled(false);
    hire.clearReview();
    hire.tx.reset();
  };

  const adapterSignature = state.adapters
    .map((a) => `${a.address.toLowerCase()}:${a.enabled ? "1" : "0"}`)
    .sort()
    .join(",");
  const guardProbeQuery = useQuery({
    queryKey: ["vault-guard-settings", config.id, state.address.toLowerCase(), adapterSignature],
    enabled: Boolean(client),
    staleTime: 30_000,
    retry: false,
    queryFn: async () => {
      if (!client) throw new Error("Network client is not ready.");
      return probeVaultGuardSettings(client, config, state);
    },
  });
  const hasGuardedAdapter = guardProbeQuery.data?.status === "active";
  const guardedAdapterSlippageBps =
    guardProbeQuery.data?.status === "active"
      ? guardProbeQuery.data.settings.config.maxSlippageBps
      : undefined;

  const adapter = adapterInfo(config, advancedForm.adapter);
  const v4Pool = config.uniswapV4?.pools[advancedForm.grant.v4Pool];
  const activeTx = hire.tx;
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
          Default spread is {DEFAULT_SPREAD_BPS} bps per token, cap is {MAX_TOKEN_SPREAD_BPS} bps, and default feed age is {DEFAULT_MAX_FEED_AGE_SECONDS / 3600} hours.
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
            hasGuardedAdapter={hasGuardedAdapter}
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
                  hire.tx.reset();
                  setAcknowledged(false);
                  setWalletCancelled(false);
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
    <>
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
          hire.tx.reset();
          setAcknowledged(false);
          setWalletCancelled(false);
        }}
        draft={draft}
        onDraftChange={updateDraft}
        signedPlan={currentReview?.plan ?? liveSignedPlan}
        planLoading={isHostedBasket && hireSnapshotQuery.isPending && !currentReview?.plan}
        currentSettingsState={
          hostedFarmhand.status === "active"
            ? currentSettingsState
            : currentSettingsState.kind === "retry"
              ? currentSettingsState
              : { kind: "none" }
        }
        retryingCurrentSettings={currentSettingsQuery.isFetching}
        onRetryCurrentSettings={() => void currentSettingsQuery.refetch()}
        activeHostedFarmhand={
          completeHosted.complete && hostedFarmhand.status === "active"
            ? {
                farmhand: hostedFarmhand.identity.farmhand,
                name: hostedFarmhand.identity.name,
                grantCount: hostedFarmhand.activeGrants.length,
                grantIds: activeHostedGrantIds,
                onStop: () => stopHostedFarmhand.open(hostedFarmhand.activeGrants),
              }
            : undefined
        }
        hostedGrantsHold={
          !completeHosted.complete && config.farmhandOperator
            ? {
                loading: completeHosted.loading,
                error: completeHosted.error,
                fetching: completeHosted.fetching,
                onRetry: () => void completeHosted.refetch(),
              }
            : undefined
        }
        hasOtherVault={ownedVaults.length > 1}
        hasGuardedAdapter={hasGuardedAdapter}
        guardedAdapterSlippageBps={guardedAdapterSlippageBps}
        review={currentReview}
        reviewing={reviewing}
        reviewError={reviewError}
        acknowledged={acknowledged}
        onAcknowledgedChange={setAcknowledged}
        onBuildReview={() => void runReview()}
        onSign={() => void sign()}
        txState={activeTx.state}
        txBusy={activeTx.busy}
        walletCancelled={walletCancelled}
        inFlightPhase={phase === "in-flight"}
        inFlightHash={txHashOf(activeTx.state)}
        completion={completion}
        wakeup={
          wakeupActive
            ? {
                liveness: heartbeatMatchesNewPlan ? wakeupHeartbeat.verifiedLiveness : null,
                latestReport: wakeupSelection.report,
                proof: wakeupSelection.proof,
                latestExecution: wakeupLatestExecution,
                elapsedSeconds: wakeupElapsedSeconds,
                onCheckAgain: () => {
                  void wakeupHeartbeat.refetch();
                  void wakeupActivity.refetch();
                  void scope.state.refetch();
                },
                checking: wakeupHeartbeat.isFetching || wakeupHeartbeat.proofsPending || wakeupActivity.isFetching,
                unavailableMessage: wakeupHeartbeat.unavailableMessage,
                errorMessage: wakeupHeartbeat.error
                  ? errorMessage(wakeupHeartbeat.error)
                  : wakeupHeartbeat.proofError
                    ? errorMessage(wakeupHeartbeat.proofError)
                    : undefined,
              }
            : undefined
        }
        checkingAgain={checkingAgain}
        onCheckAgain={() => void checkUnconfirmed()}
        onReset={resetForAnother}
        nextLinks={{
          primary: { label: "Open your vault", href: vaultHref("/vault", state.address) },
          secondary: { label: "View activity", href: vaultHref("/activity", state.address) },
        }}
      />
      {stopHostedFarmhand.dialog}
    </>
  );
}

function TokenRowEditor({
  config,
  hasGuardedAdapter,
  listId,
  row,
  onChange,
}: {
  config: ChainConfig;
  hasGuardedAdapter: boolean;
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
      <div className="ff-advanced">
        <label className="flow-check">
          <input
            type="checkbox"
            checked={!row.disableOracle}
            onChange={(e) =>
              onChange((r) => {
                r.disableOracle = !e.target.checked;
                r.confirmDisable = !e.target.checked;
              })
            }
          />
          <span>Chainlink price check for {row.symbol}</span>
        </label>
        {row.disableOracle && (
          <p className="small muted">
            {chainlinkOffLine({ guardActive: hasGuardedAdapter, testnet: config.testnet })}
          </p>
        )}
      </div>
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
