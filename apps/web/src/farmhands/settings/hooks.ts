"use client";

import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useRef } from "react";
import { concatHex, decodeFunctionData, isHex, size, type Address, type Hex } from "viem";
import { useConfig } from "wagmi";
import { getConnection, writeContract } from "wagmi/actions";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import { getHireRegistry, sameToken } from "@/config/hireRegistry";
import { useLocalStorage, useTx } from "@/lib/hooks";
import type { ActivityItem } from "@/lib/chainReads";
import { wasSubmitted } from "@/lib/tx";
import { encodeMulticall } from "@/lib/vaultCalls";
import type { BasketPermitOptions } from "./basket";
import { hireReadClient } from "./chainFacts";
import { readCurrentFarmhandSettings } from "./current";
import { prepareHireReview, type HireReview, type HireScope } from "./prepare";
import { decodeSettingsTransaction } from "./transaction";
import { readFarmhandSettings, type FarmhandSettings } from "./validation";

const receiptKey = (chain: number, vault: Address) => `frogfarm:hire-receipt:${chain}:${vault.toLowerCase()}`;

export function useHireFarmhand(scope: HireScope) {
  const wagmi = useConfig();
  const tx = useTx();
  const [, remember] = useLocalStorage(receiptKey(scope.config.id, scope.vault));
  const pending = useRef(0);
  const active = useRef<HireReview | null>(null);

  const clearReview = useCallback(() => {
    pending.current++;
    active.current = null;
  }, []);
  const prepare = useCallback(async (request: Parameters<typeof prepareHireReview>[1]) => {
    clearReview();
    const id = pending.current;
    const result = await prepareHireReview(scope, request);
    if (id === pending.current) active.current = result;
    return result;
  }, [clearReview, scope]);

  const sign = async (review: HireReview) => {
    const { account, vault, config, ownerActions } = scope;
    const transaction = review.transaction;
    if (!ownerActions || !account || review !== active.current || !review.canSign || !transaction ||
        review.chainId !== config.id || !review.account || !sameToken(account, review.account) || !sameToken(vault, transaction.vault)) {
      throw new Error("Build and simulate a fresh transaction for this vault before signing.");
    }
    const inner = [...transaction.inner];
    const { data, dataSuffix, settingsHash } = transaction;
    if (concatHex([encodeMulticall(inner), dataSuffix]) !== data || decodeSettingsTransaction(data).settingsHash !== settingsHash) {
      throw new Error("The transaction preview changed. Build a fresh review.");
    }
    const outcome = await tx.run(config.id, async () => {
      const client = hireReadClient(config);
      if (review.mode === "settings-only") {
        const expected = getHireRegistry(config).adapter?.address;
        const call = decodeFunctionData({ abi: frogVaultAbi, data: inner[0] });
        if (!expected || inner.length !== 1 || call.functionName !== "setAdapter" ||
            !sameToken(call.args[0], expected) || call.args[1] !== true || !await client.readContract({
              address: vault, abi: frogVaultAbi, functionName: "isAdapterEnabled", args: [expected],
            })) throw new Error("The adapter for this settings-only update is no longer enabled.");
      }
      await client.call({ account, to: vault, data });
      const connection = getConnection(wagmi);
      if (active.current !== review || connection.chainId !== config.id || !connection.address || !sameToken(connection.address, account)) {
        throw new Error("The wallet or transaction review changed.");
      }
      return writeContract(wagmi, {
        chainId: config.id, account, address: vault, abi: frogVaultAbi, functionName: "multicall", args: [inner], dataSuffix,
      });
    });
    if (wasSubmitted(outcome) && active.current === review) clearReview();
    if (outcome.kind === "confirmed") remember(outcome.hash);
    return outcome;
  };

  return {
    registry: getHireRegistry(scope.config),
    prepareHire: (settings: unknown, options: BasketPermitOptions, operator?: Address) => prepare({ mode: "hire", settings, options, operator }),
    prepareSettingsUpdate: (settings: unknown, operator?: Address) => prepare({ mode: "settings-only", settings, operator }),
    clearReview, sign, tx,
  };
}

const asHash = (value: string | null) => value && isHex(value, { strict: true }) && size(value) === 32 ? value : undefined;

export function useCurrentFarmhandSettings(
  config: ChainConfig, vault: Address,
  options: { farmhand?: FarmhandSettings["farmhand"]; transactionHash?: Hex; activity?: readonly ActivityItem[] } = {},
) {
  const [cached] = useLocalStorage(receiptKey(config.id, vault));
  const client = useMemo(() => hireReadClient(config), [config]);
  const transactionHash = options.transactionHash ?? asHash(cached);
  const activity = options.activity ?? [];
  const knownHires = activity.filter(({ kind }) => kind === "GrantCreated" || kind === "AdapterSet").slice(0, 8).map(({ transactionHash }) => transactionHash);
  const registry = getHireRegistry(config);
  return useQuery({
    queryKey: ["farmhand-settings", config.id, config.indexerUrl, vault, options.farmhand, transactionHash, knownHires],
    enabled: config.factory !== undefined,
    queryFn: ({ signal }) => readCurrentFarmhandSettings(client, {
      config, vault, transactionHash, farmhand: options.farmhand, activity, signal,
      validate(value) {
        const result = readFarmhandSettings(value, { chainId: config.id, stableDecimals: registry.settlement?.decimals });
        if (!result.ok) throw new Error("The on-chain settings do not match the expected rulebook.");
        return result.settings;
      },
    }),
  });
}
