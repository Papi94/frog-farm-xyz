"use client";

import { useQuery } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import type { ChainConfig } from "@/config/chains";
import { features } from "@/config/features";
import type { ActivityItem, VaultState } from "@/lib/chainReads";
import { readGrantEvidence } from "./chain";
import { reportClient, reportsIndexer, REPORTS_PAGE_SIZE, type Missing, type PageRequest } from "./indexer";
import { verifyStream, type ReportRow } from "./stream";

type Results =
  | { missing: Missing; rows?: never; offset?: never; nextOffset?: never }
  | { rows: ReportRow[]; offset: number; nextOffset: number | null; missing?: never };

export function useReports(
  config: ChainConfig, state: VaultState, activity: readonly ActivityItem[], demo: boolean, grantId: bigint | undefined, requested?: PageRequest,
) {
  const client = usePublicClient({ chainId: config.id });
  return useQuery<Results>({
    queryKey: ["signed-reports", demo, config.id, state.address, grantId?.toString(), requested],
    enabled: features.farmhandReports && grantId !== undefined && (demo || Boolean(client && reportsIndexer)),
    retry: false,
    staleTime: 30_000,
    refetchInterval: demo ? false : 60_000,
    queryFn: async ({ signal }) => {
      if (demo) {
        const { demoReports } = await import("./demo");
        return { rows: grantId === 1n ? await demoReports() : [], offset: 0, nextOffset: null };
      }

      const indexer = reportClient(reportsIndexer!, state.address, grantId!);
      const found = requested ? await indexer.page(signal, requested.offset, requested.limit) : await indexer.latest(signal);
      if ("missing" in found) return { missing: found.missing };
      const pageOffset = found.offset;
      if (!found.page.items.length) return { rows: [], offset: pageOffset, nextOffset: found.page.nextOffset };

      const [evidence, current, prior] = await Promise.all([
        readGrantEvidence(client!, config, state.address, grantId!, activity, signal),
        indexer.authorization(signal),
        pageOffset > 0 ? indexer.page(signal, pageOffset - 1, 1) : undefined,
      ]);
      if (!evidence) throw new Error("The grant could not be confirmed on-chain.");
      const previous = prior && "page" in prior ? prior.page.items : [];
      const items = [...previous, ...found.page.items];
      const now = BigInt(Math.floor(Date.now() / 1000));
      const rows = await verifyStream(items, "authorization" in current ? current.authorization : null,
        evidence, now, pageOffset <= previous.length, undefined, found.page.nextOffset === null);
      return { rows: rows.slice(previous.length), offset: pageOffset, nextOffset: found.page.nextOffset };
    },
  });
}

export { reportsIndexer, REPORTS_PAGE_SIZE };
