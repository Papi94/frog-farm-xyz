"use client";

import type { Address } from "viem";
import schema from "../../../../../schemas/indexer/history.v1.schema.json";
import { assertVaultScope, checkedResponse, readVaultIndexer, useIndexerView, type IndexerConfig, type IndexerParser, type IndexerSnapshot } from "./client";
import type { VaultHistory } from "./generated";

export type { VaultHistory } from "./generated";
export type HistoryRange = VaultHistory["range"];

export function historyParser(range: HistoryRange): IndexerParser<VaultHistory> {
  if (!(schema.properties.range.enum as readonly string[]).includes(range)) throw new Error("Choose a supported history range.");
  return (value, scope) => {
    const data = checkedResponse<VaultHistory>(schema, value);
    assertVaultScope(data, scope);
    if (data.range !== range) throw new Error("The indexer response is for a different history range.");
    return data;
  };
}

export function readVaultHistory(config: IndexerConfig, vault: Address, range: HistoryRange, signal: AbortSignal, previous?: IndexerSnapshot<VaultHistory>) {
  return readVaultIndexer(config, vault, "history", new URLSearchParams({ range }), historyParser(range), signal, previous);
}

export function useHistory(config: IndexerConfig, vault: Address | undefined, range: HistoryRange) {
  return useIndexerView(config, vault, "history", new URLSearchParams({ range }), historyParser(range), () => 60_000);
}
