"use client";

import { useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import { readFillsLedger, type FillsLedger } from "@/farmhands/costbasis/indexer";
import { NOT_AVAILABLE, NOT_CONFIGURED, type IndexerConfig } from "./client";

export { readFillsLedger, type FillsLedger } from "@/farmhands/costbasis/indexer";

export function useFills(config: IndexerConfig, vault: Address | undefined, grantIds: readonly bigint[]) {
  const ids = grantIds.map(String).sort();
  const query = useQuery<FillsLedger | null>({ queryKey: ["vault-indexer", "fills", config.id, config.indexerUrl, vault?.toLowerCase(), ids],
    enabled: Boolean(vault && grantIds.length && config.indexerUrl), retry: false,
    queryFn: async ({ signal }) => (await readFillsLedger(config, vault!, grantIds, signal)) ?? null,
  });
  return { ...query, data: query.isError ? undefined : query.data ?? undefined,
    availability: !config.indexerUrl ? "not-configured" : query.isError ? undefined : query.data === null ? "not-available"
      : query.data ? "available" : undefined,
    unavailableMessage: !config.indexerUrl ? NOT_CONFIGURED : query.data === null ? NOT_AVAILABLE : undefined };
}
