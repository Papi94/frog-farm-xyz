import { expect, it, vi } from "vitest";
import type { PublicClient } from "viem";
import fixture from "../../../../../schemas/examples/indexer/activity.v1/valid/every-kind.json";
import scopeFixture from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/live-plan.json";
import { legacyActivityItems, parseActivity, readActivityReceipts, settingsActivity } from "./activity";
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

it("does not expose raw route hashes from the indexer as RPC grant evidence", async () => {
  const candidates = settingsActivity(page.items);
  const getTransactionReceipt = vi.fn().mockResolvedValue(undefined);
  const client = { getTransactionReceipt } as unknown as PublicClient;
  const receipts = await readActivityReceipts(client, scope.vault, candidates, new AbortController().signal);
  expect(getTransactionReceipt.mock.calls).toEqual(candidates.map(({ txHash }) => [{ hash: txHash }]));
  expect(legacyActivityItems(page, scope.vault, receipts).some(({ kind }) => kind === "GrantCreated")).toBe(false);
});
