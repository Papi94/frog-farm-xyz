import type { Address, PublicClient } from "viem";
import { expect, it, vi } from "vitest";
import { hederaTestnetConfig } from "@/config/chains";
import { ACTIVITY_FILTERS, describeActivity } from "./activityText";
import { fetchActivity } from "./chainReads";

const vault: Address = "0x1111111111111111111111111111111111111111";
const sender: Address = "0x2222222222222222222222222222222222222222";
const configured: Address = "0x3333333333333333333333333333333333333333";
const older: Address = "0x4444444444444444444444444444444444444444";
const recent: Address = "0x5555555555555555555555555555555555555555";
const unrelated: Address = "0x6666666666666666666666666666666666666666";
const config = {
  ...hederaTestnetConfig, tokens: [{ ...hederaTestnetConfig.tokens[0], address: configured }],
  factoryDeployBlock: 50n, maxScanBlocks: 10n, logChunkBlocks: 10n,
  factoryScanLimits: { originChunks: 3, discoveryChunks: 4, rpcRequests: 5 },
};

const event = { blockNumber: 95n, logIndex: 0, transactionHash: null, removed: false };
const tokenSet = (token: Address, allowed: boolean, blockNumber: bigint) => ({
  ...event, address: vault, eventName: "TokenSet", args: { token, allowed }, blockNumber,
});
const transfer = (address: Address, logIndex: number) => ({
  ...event, address, eventName: "Transfer", args: { from: sender, to: vault, value: 10_000_000n }, logIndex,
});

it("finds configured and whitelisted token receipts inside the bounded activity range", async () => {
  const getLogs = vi.fn(async ({ event: filter, fromBlock }: { event?: { name: string }; fromBlock: bigint }) => {
    if (filter?.name === "Transfer") return [
      transfer(configured, 2), transfer(older, 3), transfer(recent, 5), transfer(unrelated, 6),
      { ...transfer(recent, 7), removed: true },
      { ...transfer(recent, 8), args: { from: sender, to: unrelated, value: 10n } },
      { ...transfer(recent, 9), args: { from: vault, to: vault, value: 10n } },
      { ...transfer(recent, 10), args: { from: sender, to: vault, value: 0n } },
    ];
    if (filter?.name === "TokenSet") return fromBlock === 71n ? [tokenSet(older, true, 75n)] : [];
    return [tokenSet(recent, true, 96n), tokenSet(unrelated, false, 95n)];
  });
  const client = { getLogs, getBlockNumber: vi.fn().mockResolvedValue(100n) } as unknown as PublicClient;
  const data = await fetchActivity(client, config, vault);
  expect(data).toMatchObject({ fromBlock: 91n, toBlock: 100n, inboundTransfersPartial: true });
  expect(data.items.map(({ kind }) => kind)).toEqual(["TokenSet", "TokenReceived", "TokenReceived", "TokenReceived", "TokenSet"]);
  const receipts = data.items.filter(({ kind }) => kind === "TokenReceived");
  expect(receipts.map(({ args }) => args)).toEqual([recent, older, configured].map((token) => ({
    token, from: sender, to: vault, value: 10_000_000n,
  })));
  expect(getLogs.mock.calls.map(([filter]) => filter)).toEqual([
    expect.objectContaining({ address: vault, fromBlock: 91n, toBlock: 100n, strict: true }),
    expect.objectContaining({ address: vault, event: expect.objectContaining({ name: "TokenSet" }), fromBlock: 71n, toBlock: 80n }),
    expect.objectContaining({ address: vault, event: expect.objectContaining({ name: "TokenSet" }), fromBlock: 81n, toBlock: 90n }),
    expect.objectContaining({ address: [configured, recent, older], event: expect.objectContaining({ name: "Transfer" }),
      args: { to: vault }, fromBlock: 91n, toBlock: 100n, strict: true }),
  ]);
  const receipt = receipts.find(({ args }) => args.token === configured)!;
  expect(describeActivity(receipt, () => ({ symbol: "tUSDC", decimals: 6 }))).toMatchObject({
    title: "Received 10 tUSDC", label: "Token received",
  });
  expect(ACTIVITY_FILTERS.find(({ id }) => id === "transfers")?.kinds).toContain(receipt.kind);
});

it("keeps vault events when ERC-20 lookups exhaust the shared range request budget", async () => {
  const getLogs = vi.fn()
    .mockResolvedValueOnce([tokenSet(recent, true, 95n)])
    .mockRejectedValue(new Error("eth_getLogs is limited to a 1 range"));
  const client = { getLogs, getBlockNumber: vi.fn().mockResolvedValue(100n) } as unknown as PublicClient;
  const result = await fetchActivity(client, { ...config, factoryDeployBlock: 91n,
    factoryScanLimits: { ...config.factoryScanLimits, rpcRequests: 2 } }, vault);
  expect(result.inboundTransfersPartial).toBe(true);
  expect(result.items.map(({ kind }) => kind)).toEqual(["TokenSet"]);
  expect(getLogs).toHaveBeenCalledTimes(2);
});
