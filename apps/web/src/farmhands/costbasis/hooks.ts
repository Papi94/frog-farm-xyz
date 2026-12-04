"use client";

import { useQuery } from "@tanstack/react-query";
import type { ChainConfig } from "@/config/chains";
import { hireReadClient } from "../settings/chainFacts";
import { readFillsLedger } from "./indexer";
import { basisVerification, positionProgress, readCostBasisPrices, type JournalBasisEvidence, type TakeProfitPosition } from "./progress";

/** Read one asset's take-profit position. Pass an independent journal checkpoint when available. */
export function useTakeProfitProgress(config: ChainConfig, input?: TakeProfitPosition, journal?: JournalBasisEvidence) {
  const query = useQuery({
    queryKey: ["take-profit-progress", config.id, config.rpcUrl, config.indexerUrl, input?.vault, input?.stable, input?.asset,
      input?.buyGrantId.toString(), input?.sellGrantId.toString(), input?.upPct, input?.sellSharePct, input?.resetAt?.toString()],
    enabled: Boolean(config.indexerUrl && input),
    queryFn: async ({ signal }) => {
      if (!input) return null;
      const [ledger, prices] = await Promise.all([
        readFillsLedger(config, input.vault, [input.buyGrantId, input.sellGrantId], signal),
        readCostBasisPrices(hireReadClient(config), input),
      ]);
      signal.throwIfAborted();
      return ledger ? positionProgress(ledger, input, prices) : null;
    },
  });
  const result = query.isError ? undefined : query.data;
  return {
    query,
    progress: result,
    verification: result ? basisVerification(result.ledger, journal) : undefined,
    connected: Boolean(config.indexerUrl),
  };
}
