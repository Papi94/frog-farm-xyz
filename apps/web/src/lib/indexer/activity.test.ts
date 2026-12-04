import { expect, it, vi } from "vitest";
import type { PublicClient } from "viem";
import fixture from "../../../../../schemas/examples/indexer/activity.v1/valid/every-kind.json";
import scopeFixture from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/live-plan.json";
import { legacyActivityEvidence, legacyActivityItems, parseActivity, readActivityReceipts, settingsActivity } from "./activity";
import type { VaultScope } from "./client";

const scope = { chainId: scopeFixture.chainId, vault: scopeFixture.vault } as VaultScope;
const page = parseActivity(fixture, scope);

it("does not treat the trades' token outputs as deposits", () => {
  const items = legacyActivityItems(page, scope.vault, []);
  const trade = page.items.find((item) => item.kind === "trade")!;
  expect(items.filter(({ transactionHash }) => transactionHash === trade.txHash).map(({ kind }) => kind)).toEqual(["Executed"]);
  const receipt = items.filter(({ kind }) => kind === "TokenReceived");
  const deposit = page.items.find((item) => item.kind === "deposit")!;
  expect(receipt).toHaveLength(1);
  expect(receipt[0]).toMatchObject({ transactionHash: deposit.txHash, args: { value: BigInt(deposit.amountRaw), to: scope.vault } });
});

it("marks failed hire and settings receipt lookups as partial without hiding other activity", async () => {
  const candidates = settingsActivity(page.items);
  const getTransactionReceipt = vi.fn().mockRejectedValue(new Error("RPC unavailable"));
  const client = { getTransactionReceipt } as unknown as PublicClient;
  const receipts = await readActivityReceipts(client, scope.vault, candidates, new AbortController().signal);
  expect(getTransactionReceipt.mock.calls).toEqual(candidates.map(({ txHash }) => [{ hash: txHash }]));
  expect(receipts).toEqual({ items: [], partial: true });
  const legacy = legacyActivityEvidence(page, scope.vault, receipts);
  expect(legacy.settingsReceiptsPartial).toBe(true);
  expect(legacy.items.some(({ kind }) => kind === "GrantCreated")).toBe(false);
  expect(legacy.items.some(({ kind }) => kind === "Executed")).toBe(true);
  expect(legacyActivityEvidence(page, scope.vault).settingsReceiptsPartial).toBe(true);
  expect(legacyActivityEvidence({ ...page, items: [] }, scope.vault).settingsReceiptsPartial).toBe(false);
});

it("rejects an empty or deposit-only page bound to another vault or chain", () => {
  const deposits = page.items.filter(({ kind }) => kind === "deposit");
  expect(deposits).not.toHaveLength(0);
  for (const items of [[], deposits]) {
    expect(parseActivity({ ...page, items }, scope).items).toEqual(items);
    expect(() => parseActivity({ ...page, items, chainId: 84532 }, scope)).toThrow("different chain");
    expect(() => parseActivity({ ...page, items, vault: "0x4444444444444444444444444444444444444444" }, scope)).toThrow("different vault");
    expect(() => parseActivity({ items, nextCursor: null }, scope)).toThrow("$.chainId");
  }
});
