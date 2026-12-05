"use client";

import { reviewTokenProtection } from "@/lib/vaultSafety";

import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useRef } from "react";
import { decodeFunctionData, isHex, size, type Address, type Hex } from "viem";
import { useConfig } from "wagmi";
import { getConnection, writeContract } from "wagmi/actions";
import { frogVaultAbi } from "@/abi";
import { getHireRegistry, sameToken } from "@/config/hireRegistry";
import { orderedGrantIds } from "@/lib/grantReplacement";
import type { HireSettingsDraft, HostedHireAdvanced } from "@/lib/hireSettings";
import { useLocalStorage, useTx } from "@/lib/hooks";
import { useTabVisible } from "@/lib/indexer/client";
import type { ActivityItem } from "@/lib/chainReads";
import { describeRevert } from "@/lib/revert";
import { withRouteDeadline } from "@/lib/routeAvailability";
import { wasSubmitted } from "@/lib/tx";
import { encodeMulticall, type VaultCall } from "@/lib/vaultCalls";
import type { BasketPermitOptions } from "./basket";
import { hireReadClient, HIRE_READ_TIMEOUT_MS, readLiveHireGrantIds } from "./chainFacts";
import { readCurrentFarmhandSettings, SettingsOwnerCheckRetryError, type SettingsChainConfig } from "./current";
import { prepareHireReview, tokenProtectionCheck, type HirePreparationCheck, type HireReview, type HireScope } from "./prepare";
import { assertNoHostedOperatorGrant, captureHireSigningApproval, requireHireSigningReview, type HireSigningApproval } from "./signing";
import { readFarmhandSettings, type FarmhandSettings } from "./validation";

const receiptKey = (chain: number, vault: Address) => `frogfarm:hire-receipt:${chain}:${vault.toLowerCase()}`;

export function useHireFarmhand(scope: HireScope) {
  const wagmi = useConfig();
  const tx = useTx();
  const [, remember] = useLocalStorage(receiptKey(scope.config.id, scope.vault));
  const pending = useRef(0);
  const active = useRef<HireSigningApproval | undefined>(undefined);

  const clearReview = useCallback(() => {
    pending.current++;
    active.current = undefined;
  }, []);
  const prepare = useCallback(async (request: Parameters<typeof prepareHireReview>[1]) => {
    clearReview();
    const id = pending.current;
    const result = await prepareHireReview(scope, request);
    if (id === pending.current) active.current = captureHireSigningApproval(result);
    return result;
  }, [clearReview, scope]);

  const prepareCustomHire = useCallback(async (calls: readonly VaultCall[], protectionAcknowledgment?: string): Promise<HireReview> => {
    clearReview();
    const id = pending.current;
    const { config, vault, account, ownerActions } = scope;
    const inner = calls.map((call) => call.data);
    const data = encodeMulticall(inner);
    const customTransaction = { vault, calls: [...calls], inner, data };
    if (!config.factory || !ownerActions || !account) {
      return {
        chainId: config.id,
        account,
        mode: "custom",
        customTransaction,
        simulation: "not-run",
        checks: [{ code: "scope-unavailable", severity: "blocking", text: "Connect the vault owner on the selected network." }],
        canSign: false,
      };
    }
    if (inner.length === 0) {
      return {
        chainId: config.id,
        account,
        mode: "custom",
        customTransaction,
        simulation: "not-run",
        checks: [{ code: "settings-invalid", severity: "blocking", text: "No vault calls to simulate." }],
        canSign: false,
      };
    }
    const hostedOp = config.farmhandOperator;
    if (hostedOp) {
      try {
        assertNoHostedOperatorGrant(inner, hostedOp);
      } catch (error) {
        return {
          chainId: config.id,
          account,
          mode: "custom",
          customTransaction,
          simulation: "not-run",
          checks: [
            {
              code: "settings-invalid",
              severity: "blocking",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          canSign: false,
        };
      }
    }
    const client = hireReadClient(config);
    const protectionReview = await reviewTokenProtection(client, vault, data);
    const protectionCheck = tokenProtectionCheck(protectionReview, protectionAcknowledgment);
    const simulationCheck = await withRouteDeadline<HirePreparationCheck>(
      client.call({ account, to: vault, data })
        .then((): HirePreparationCheck => ({ code: "simulation-passed", severity: "ok", text: "The exact transaction simulated successfully." }))
        .catch((error: unknown) => ({ code: "simulation-failed", severity: "blocking", text: describeRevert(error) })),
      () => ({ code: "simulation-failed", severity: "blocking", text: "The transaction simulation timed out. Try again." }),
      HIRE_READ_TIMEOUT_MS,
    );
    const passed = simulationCheck.code === "simulation-passed";
    const result: HireReview = {
      chainId: config.id,
      account,
      mode: "custom",
      customTransaction,
      simulation: passed ? "passed" : "failed",
      checks: protectionCheck ? [protectionCheck, simulationCheck] : [simulationCheck],
      protectionReview, protectionAcknowledgment,
      canSign: passed && protectionCheck?.severity !== "blocking",
    };
    if (id === pending.current) active.current = captureHireSigningApproval(result);
    return result;
  }, [clearReview, scope]);

  const sign = async (review: HireReview) => {
    const { vault, config } = scope;
    const { approval, account, data, dataSuffix, inner } = requireHireSigningReview(scope, active.current, review);
    const outcome = await tx.run(config.id, async () => {
      const client = hireReadClient(config);
      if (approval.mode === "custom") {
        if (inner.length === 0) throw new Error("The custom permission review has no vault calls.");
        const hostedOp = config.farmhandOperator;
        if (hostedOp) {
          assertNoHostedOperatorGrant(inner, hostedOp);
        }
      } else if (approval.mode === "settings-only") {
        const expected = getHireRegistry(config).adapter?.address;
        const call = decodeFunctionData({ abi: frogVaultAbi, data: inner[0] });
        if (!expected || inner.length !== 1 || call.functionName !== "setAdapter" ||
            !sameToken(call.args[0], expected) || call.args[1] !== true || !await client.readContract({
              address: vault, abi: frogVaultAbi, functionName: "isAdapterEnabled", args: [expected],
            })) throw new Error("The adapter for this settings-only update is no longer enabled.");
      } else {
        const calls = inner.map((entry) => decodeFunctionData({ abi: frogVaultAbi, data: entry }));
        const grant = calls.find((call) => call.functionName === "grant");
        const revoke = calls.find((call) => call.functionName === "revoke");
        const operator = grant?.args[0][0]?.operator;
        if (!operator) throw new Error("The hire review is missing its Farmhand grant.");
        const expected = orderedGrantIds(revoke?.args[0] ?? []);
        const live = await readLiveHireGrantIds(client, { vault, operator });
        if (!live || live.length !== expected.length || live.some((id, index) => id !== expected[index])) {
          throw new Error("Active Farmhand permissions changed. Reopen the hire review.");
        }
      }
      const protection = await reviewTokenProtection(client, vault, data);
      const protectionCheck = tokenProtectionCheck(protection, approval.protectionAcknowledgment);
      if (protectionCheck?.severity === "blocking") throw new Error(protectionCheck.text);
      await client.call({ account, to: vault, data });
      const connection = getConnection(wagmi);
      requireHireSigningReview(scope, active.current, review);
      if (active.current !== approval || connection.chainId !== config.id || !connection.address || !sameToken(connection.address, account)) {
        throw new Error("The wallet or transaction review changed.");
      }
      return writeContract(wagmi, {
        chainId: config.id,
        account,
        address: vault,
        abi: frogVaultAbi,
        functionName: "multicall",
        args: [inner],
        ...(dataSuffix ? { dataSuffix } : {}),
      });
    });
    if (wasSubmitted(outcome) && active.current === approval) clearReview();
    if (outcome.kind === "confirmed" && approval.mode !== "custom") remember(outcome.hash);
    return outcome;
  };

  return {
    registry: getHireRegistry(scope.config),
    prepareHire: (settings: unknown, options: BasketPermitOptions, operator?: Address) => prepare({ mode: "hire", settings, options, operator }),
    prepareSignedHire: (draft: HireSettingsDraft, options: { advanced?: HostedHireAdvanced; replaceGrantIds?: readonly bigint[]; protectionAcknowledgment?: string } = {}) =>
      prepare({ mode: "hire", draft, ...options }),
    prepareCustomHire,
    prepareSettingsUpdate: (settings: unknown, operator?: Address) => prepare({ mode: "settings-only", settings, operator }),
    clearReview, sign, tx,
  };
}

const asHash = (value: string | null) => value && isHex(value, { strict: true }) && size(value) === 32 ? value : undefined;

export function useCurrentFarmhandSettings(
  config: SettingsChainConfig, vault: Address,
  options: {
    farmhand?: FarmhandSettings["farmhand"];
    expectedFarmhand?: FarmhandSettings["farmhand"];
    transactionHash?: Hex;
    activity?: readonly ActivityItem[];
    liveGrantIds?: readonly bigint[];
    scanRecent?: boolean;
    enabled?: boolean;
  } = {},
) {
  const visible = useTabVisible();
  const [cached] = useLocalStorage(receiptKey(config.id, vault));
  const client = useMemo(() => hireReadClient(config), [config]);
  const transactionHash = options.transactionHash ?? asHash(cached);
  const activity = options.activity ?? [];
  const knownHires = activity
    .filter(({ kind }) => kind === "GrantCreated" || kind === "AdapterSet")
    .slice(0, 8)
    .map(({ transactionHash: tx }) => tx)
    .join(",");
  const liveGrantIds = options.liveGrantIds ?? [];
  const liveGrantKey = liveGrantIds.map(String).sort().join(",");
  const scanRecent = options.scanRecent ?? !config.indexerUrl;
  const registry = getHireRegistry(config);
  const query = useQuery({
    queryKey: [
      "farmhand-settings",
      config.id,
      config.indexerUrl,
      config.mirrorUrl,
      vault.toLowerCase(),
      options.farmhand,
      options.expectedFarmhand,
      transactionHash?.toLowerCase(),
      knownHires,
      liveGrantKey,
      scanRecent,
    ],
    enabled: visible && config.factory !== undefined && (options.enabled ?? true),
    staleTime: 60_000,
    gcTime: 300_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => readCurrentFarmhandSettings(client, {
      config, vault, transactionHash, farmhand: options.farmhand, expectedFarmhand: options.expectedFarmhand,
      activity, liveGrantIds, scanRecent, signal,
      validate(value) {
        const result = readFarmhandSettings(value, { chainId: config.id, stableDecimals: registry.settlement?.decimals });
        if (!result.ok) throw new Error("The on-chain settings do not match the expected rulebook.");
        return result.settings;
      },
    }),
  });
  return query.error instanceof SettingsOwnerCheckRetryError ? { ...query, data: undefined } : query;
}
