"use client";

import { useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import type { Address, PublicClient } from "viem";
import type { ChainConfig } from "@/config/chains";
import { getHireRegistry } from "@/config/hireRegistry";
import { farmhandSettingsAt } from "@/farmhands/settings/current";
import { readFarmhandSettings } from "@/farmhands/settings/validation";
import { sessionAddressFor, sessionScopeFor } from "@/lib/auth/session";
import { useSessionScope } from "@/lib/auth/useWalletSession";
import type { ActivityItem, VaultState } from "@/lib/chainReads";
import { useTabVisible } from "@/lib/indexer/client";
import { readGrantEvidence } from "./chain";
import { same } from "./envelopes";
import { checkIndexerChain, reportClient, type Missing, type PageRequest } from "./indexer";
import { verifyStream, type ReportRow } from "./stream";

type Results =
  | { missing: Missing; rows?: never; offset?: never; nextOffset?: never; sessionAddress?: Address }
  | { rows: ReportRow[]; offset: number; nextOffset: number | null; missing?: never; sessionAddress?: Address };

export function reportsQueryOptions(
  config: ChainConfig, state: VaultState, activity: readonly ActivityItem[], client: PublicClient | undefined,
  grantId: bigint | undefined, requested?: PageRequest, sessionScopeOverride?: string,
) {
  const endpoint = config.indexerUrl;
  const sessionScope = sessionScopeOverride ?? (endpoint ? sessionScopeFor(endpoint) : "omit");
  return {
    queryKey: ["signed-reports", config.id, endpoint, state.address, grantId?.toString(), requested, config.farmhandOperator, sessionScope],
    enabled: grantId !== undefined && Boolean(client && endpoint),
    retry: false,
    staleTime: 30_000,
    refetchInterval: 60_000,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Results> => {
      if (!endpoint || !client || grantId === undefined) throw new Error("Reports are unavailable for this vault.");
      const base = new URL(endpoint);
      const sessionAddress = sessionAddressFor(base);
      await checkIndexerChain(base, config.id, signal);
      const indexer = reportClient(base, state.address, grantId);
      const found = requested ? await indexer.page(signal, requested.offset, requested.limit) : await indexer.latest(signal);
      if ("missing" in found) return { missing: found.missing, sessionAddress };
      // Check the authorization before verifying, so a Farmhand without a reporter gets one notice instead of a
      // failure on every report.
      const current = await indexer.authorization(signal);
      if ("missing" in current) return { missing: current.missing, sessionAddress };
      const pageOffset = found.offset;
      if (!found.page.items.length) return { rows: [], offset: pageOffset, nextOffset: found.page.nextOffset, sessionAddress };

      const [evidence, prior] = await Promise.all([
        readGrantEvidence(client, config, state.address, grantId, activity, signal),
        pageOffset > 0 ? indexer.page(signal, pageOffset - 1, 1) : undefined,
      ]);
      if (prior && "missing" in prior) return { missing: prior.missing, sessionAddress };
      if (!evidence) throw new Error("The grant could not be confirmed on-chain.");
      const previous = prior && "page" in prior ? prior.page.items : [];
      const items = [...previous, ...found.page.items];
      const now = BigInt(Math.floor(Date.now() / 1000));
      const stableDecimals = getHireRegistry(config).settlement?.decimals;
      const settingsAt = farmhandSettingsAt(client, base, {
        config, vault: state.address, signal,
        validate(value) {
          const result = readFarmhandSettings(value, { chainId: config.id, stableDecimals });
          if (!result.ok) throw new Error("The on-chain settings do not match the expected rulebook.");
          return result.settings;
        },
      }, grantId);
      // BYO plans are identified by the on-chain grant operator and the configured hosted operator.
      const externalOperator = config.farmhandOperator !== undefined && !same(evidence.operator, config.farmhandOperator);
      const rows = await verifyStream(items, current.authorization, evidence, now, pageOffset <= previous.length,
        undefined, found.page.nextOffset === null, async (payload) => {
          if ("checkedAt" in payload) {
            if (externalOperator && payload.provider.name === "external") return null;
            return settingsAt(payload.strategy.name, BigInt(payload.checkedAt));
          }
          if (externalOperator) return null;
        });
      return { rows: rows.slice(previous.length), offset: pageOffset, nextOffset: found.page.nextOffset, sessionAddress };
    },
  };
}

export function useReports(
  config: ChainConfig, state: VaultState, activity: readonly ActivityItem[], grantId: bigint | undefined, requested?: PageRequest,
) {
  const client = usePublicClient({ chainId: config.id });
  const visible = useTabVisible();
  const sessionScope = useSessionScope(config.indexerUrl);
  const base = reportsQueryOptions(config, state, activity, client, grantId, requested, sessionScope);
  return useQuery({
    ...base,
    enabled: base.enabled && visible,
    refetchInterval: visible ? base.refetchInterval : false,
    refetchIntervalInBackground: false,
    refetchOnReconnect: false,
  });
}

export { REPORTS_PAGE_SIZE } from "./indexer";
