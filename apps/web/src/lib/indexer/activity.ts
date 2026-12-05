"use client";

import { decodeEventLog, type Address, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import schema from "../../../../../schemas/indexer/activity.v1.schema.json";
import type { ActivityItem } from "../chainReads";
import { assertVaultScope, checkedResponse, readVaultIndexer, useIndexerView, type IndexerConfig, type IndexerParser, type IndexerSnapshot } from "./client";
import type { ActivityPage } from "./generated";

export type { ActivityPage } from "./generated";
export type GroupedActivityItem = ActivityPage["items"][number];
type Page = { limit?: number; cursor?: string };

export const parseActivity: IndexerParser<ActivityPage> = (value, scope) => {
  const data = checkedResponse<ActivityPage>(schema, value);
  assertVaultScope(data, scope);
  for (const item of data.items) {
    const reports = item.kind === "checks" ? [item.latest] : item.kind === "trade" ? item.reports : [];
    for (const record of reports) {
      assertVaultScope({ chainId: record.chainId, vault: record.report.vault }, scope);
      assertVaultScope({ chainId: record.chainId, vault: record.authorization.authorization.vault }, scope);
      if ((item.kind === "trade" || item.kind === "checks") && record.report.grantId !== item.grantId) {
        throw new Error("The indexer report is for a different activity grant.");
      }
    }
  }
  return data;
};

function activityParams({ limit = 30, cursor }: Page) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (cursor !== undefined && !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(cursor))) {
    throw new Error("Choose a valid activity page.");
  }
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor !== undefined) params.set("cursor", cursor);
  return params;
}

export function readActivity(config: IndexerConfig, vault: Address, page: Page, signal: AbortSignal, previous?: IndexerSnapshot<ActivityPage>) {
  return readVaultIndexer(config, vault, "activity", activityParams(page), parseActivity, signal, previous);
}

export function useActivity(config: IndexerConfig, vault: Address | undefined, page: Page = {}) {
  return useIndexerView(config, vault, "activity", activityParams(page), parseActivity, () => 15_000);
}

type SettingsActivity = Extract<GroupedActivityItem, { kind: "hire" | "settings-update" }>;
type ActivityReceiptEvidence = { items: ActivityItem[]; partial: boolean };

export function settingsActivity(items: readonly GroupedActivityItem[]) {
  return items.filter((item): item is SettingsActivity => item.kind === "hire" || item.kind === "settings-update");
}

/** Legacy consumers use grant creation route hashes for owner writes. Read those from receipts, never from the indexer. */
export async function readActivityReceipts(client: Pick<PublicClient, "getTransactionReceipt">, vault: Address,
  items: readonly SettingsActivity[], signal: AbortSignal): Promise<ActivityReceiptEvidence> {
  const requests = [...new Map(items.map((item) => [item.txHash, item])).values()];
  const events: ActivityItem[] = [];
  let partial = false;
  for (let i = 0; i < requests.length; i += 4) {
    signal.throwIfAborted();
    const group = await Promise.all(requests.slice(i, i + 4).map(async (item): Promise<ActivityReceiptEvidence> => {
      const { txHash, block } = item;
      const receipt = await client.getTransactionReceipt({ hash: txHash }).catch(() => undefined);
      if (!receipt || receipt.status !== "success" || receipt.transactionHash.toLowerCase() !== txHash ||
          receipt.blockNumber !== BigInt(block) || receipt.to?.toLowerCase() !== vault.toLowerCase()) return { items: [], partial: true };
      const found: ActivityItem[] = [];
      for (const log of receipt.logs) {
        if (log.removed || log.address.toLowerCase() !== vault.toLowerCase()) continue;
        try {
          const { eventName, args } = decodeEventLog({ abi: frogVaultAbi, strict: true, data: log.data, topics: log.topics });
          if (eventName === "GrantCreated" || eventName === "GrantRateLimitSet" || eventName === "AdapterSet" || eventName === "TokenSet" || eventName === "GrantRevoked") {
            found.push({ kind: eventName, args, blockNumber: receipt.blockNumber, transactionHash: txHash, logIndex: log.logIndex });
          }
        } catch {
          // Ignore events outside the vault's ABI.
        }
      }
      const complete = item.kind === "hire"
        ? item.grants.every((id) => found.some((event) => event.kind === "GrantCreated" && event.args.grantId === BigInt(id)))
        : found.some((event) => event.kind === "AdapterSet");
      return { items: found, partial: !complete };
    }));
    signal.throwIfAborted();
    for (const checked of group) {
      events.push(...checked.items);
      partial ||= checked.partial;
    }
  }
  return { items: events, partial };
}

export function legacyActivityEvidence(page: ActivityPage, vault: Address, receipts?: ActivityReceiptEvidence) {
  return {
    items: legacyActivityItems(page, vault, receipts?.items ?? []),
    settingsReceiptsPartial: receipts?.partial ?? settingsActivity(page.items).length > 0,
  };
}

/** Transitional projection for existing screens. The grouped endpoint supplies deposits, never raw ERC-20 logs. */
export function legacyActivityItems(page: ActivityPage, vault: Address, receiptEvents: readonly ActivityItem[]) {
  const settingsByTx = new Map<string, ActivityItem[]>();
  for (const event of receiptEvents) {
    if (!event.transactionHash) continue;
    const entries = settingsByTx.get(event.transactionHash) ?? [];
    entries.push(event);
    settingsByTx.set(event.transactionHash, entries);
  }
  return page.items.flatMap((item): ActivityItem[] => {
    if (item.kind === "checks") return [];
    if (item.kind === "hire" || item.kind === "settings-update") return settingsByTx.get(item.txHash) ?? [];
    const position = { blockNumber: BigInt(item.block), transactionHash: item.txHash, logIndex: null };
    switch (item.kind) {
      case "trade": return [{ ...position, kind: "Executed", args: { grantId: BigInt(item.grantId), tokenIn: item.tokenIn,
        tokenOut: item.tokenOut, amountIn: BigInt(item.amountIn), amountOut: BigInt(item.amountOut), minAmountOut: BigInt(item.minAmountOut) } }];
      case "deposit": return [{ ...position, kind: "TokenReceived", args: { token: item.token, from: item.from, to: vault, value: BigInt(item.amountRaw) } }];
      case "withdraw": return [{ ...position, kind: "Withdrawn", args: { token: item.token, to: item.to, amount: BigInt(item.amountRaw) } }];
      case "stop": return item.grants.map((id) => ({ ...position, kind: "GrantRevoked", args: { grantId: BigInt(id) } }));
      case "permission-invalidated": return item.grants.map((id) => ({ ...position, kind: "GrantInvalidated", args: { grantId: BigInt(id) } }));
      case "owner-call": return [{ ...position, kind: "OwnerCallExecuted", args: { target: item.target, selector: item.selector } }];
    }
  });
}
