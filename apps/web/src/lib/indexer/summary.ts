"use client";

import type { Address } from "viem";
import schema from "../../../../../schemas/indexer/summary.v1.schema.json";
import { assertVaultScope, checkedResponse, readVaultIndexer, useIndexerView, type IndexerConfig, type IndexerParser, type IndexerSnapshot } from "./client";
import type { VaultSummary } from "./generated";

export type { VaultSummary, VaultSummaryGasTotal, VaultSummaryPlan } from "./generated";

export const parseVaultSummary: IndexerParser<VaultSummary> = (value, scope) => {
  const data = checkedResponse<VaultSummary>(schema, value);
  assertVaultScope(data, scope);
  return data;
};

const summaryParams = new URLSearchParams();

export function readVaultSummary(config: IndexerConfig, vault: Address, signal: AbortSignal, previous?: IndexerSnapshot<VaultSummary>) {
  return readVaultIndexer(config, vault, "summary", summaryParams, parseVaultSummary, signal, previous);
}

export function useVaultSummary(config: IndexerConfig, vault: Address | undefined) {
  return useIndexerView(config, vault, "summary", summaryParams, parseVaultSummary, () => 15_000);
}
