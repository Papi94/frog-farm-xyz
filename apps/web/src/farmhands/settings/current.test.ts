import { getAbiItem, toEventSelector, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import { afterEach, expect, it, vi } from "vitest";
import { baseSepoliaConfig, hederaConfig, hederaTestnetConfig } from "@/config/chains";
import { readCurrentFarmhandSettings } from "./current";
import { buildSettingsOnlyTransaction } from "./transaction";

const vault: Address = "0x1111111111111111111111111111111111111111";
const hash: Hex = `0x${"ab".repeat(32)}`;
const oldHash: Hex = `0x${"cd".repeat(32)}`;
const settings = { farmhand: "weathervane", notes: "checked on chain" };
const owner: Address = "0x2222222222222222222222222222222222222222";
const longZeroSender: Address = "0x0000000000000000000000000000000000b2cca9";
const adapter: Address = "0x3333333333333333333333333333333333333333";
const transaction = buildSettingsOnlyTransaction(vault, adapter, settings);
const ownerTopic = toEventSelector(getAbiItem({ abi: frogVaultAbi, name: "AdapterSet" }));
const config = { ...hederaTestnetConfig, indexerUrl: "http://127.0.0.1:8787/" };
const options = { vault, config, signal: new AbortController().signal, validate: (value: unknown) => value };
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
const anchor = { chainId: 296, factory: hederaTestnetConfig.factory, startBlock: 43891186, indexedBlock: 43911428, vaults: 3 };

function chain(input = transaction.data, from = owner, receiptFrom = from) {
  return {
    getTransaction: vi.fn(async ({ hash }: { hash: Hex }) => ({ hash, input, from, to: vault, blockNumber: 123n })),
    getTransactionReceipt: vi.fn(async ({ hash: hashValue }: { hash: Hex }) => ({
      transactionHash: hashValue, from: receiptFrom, logs: [{ address: vault, topics: [ownerTopic] }], to: vault, status: "success", blockNumber: 123n, transactionIndex: hashValue === hash ? 1 : 0,
    })),
    readContract: vi.fn().mockResolvedValue(owner),
    getBlockNumber: vi.fn().mockResolvedValue(100n),
    getLogs: vi.fn().mockResolvedValue([]),
  };
}

afterEach(() => vi.unstubAllGlobals());

it("prefers the indexer hint after verifying the actual successful vault transaction", async () => {
  const record = { farmhand: "weathervane", status: "valid", txHash: hash, settingsHash: transaction.settingsHash,
    block: 123, blockTime: 1_798_761_600, txIndex: 1, from: owner, settings, settingsJson: transaction.canonicalJson };
  const fetch = vi.fn().mockResolvedValueOnce(json(anchor)).mockResolvedValueOnce(json({
    chainId: 296, vault, current: { weathervane: record }, history: [record],
  }));
  vi.stubGlobal("fetch", fetch);
  const client = chain();
  await expect(readCurrentFarmhandSettings(client as unknown as PublicClient, { ...options, farmhand: "weathervane" })).resolves.toMatchObject({
    source: "indexer", transactionHash: hash, settings, settingsHash: transaction.settingsHash,
  });
  expect(client.getTransaction).toHaveBeenCalledExactlyOnceWith({ hash });
  expect(fetch.mock.calls[1][0].pathname).toBe(`/v1/vaults/${vault}/settings`);
});

it("falls back to an on-chain hire if the endpoint is absent and favors the newest transaction index in the same block", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(anchor)).mockResolvedValueOnce(new Response(null, { status: 404 })));
  const client = chain();
  await expect(readCurrentFarmhandSettings(client as unknown as PublicClient, {
    ...options, transactionHash: oldHash, activity: [{ kind: "GrantCreated", args: {}, transactionHash: hash, blockNumber: 123n, logIndex: 1 }],
  })).resolves.toMatchObject({ source: "chain", transactionHash: hash });
});

it("discovers bounded recent hire candidates by factory-vault event when there is no explicit hash", async () => {
  const client = chain();
  client.getLogs.mockResolvedValue([{ address: vault, transactionHash: hash, blockNumber: 95n, logIndex: 1, args: {} }]);
  const result = await readCurrentFarmhandSettings(client as unknown as PublicClient, {
    ...options, config: { ...config, indexerUrl: undefined, factoryDeployBlock: 80n, maxScanBlocks: 10n },
  });
  expect(result).toMatchObject({ source: "chain", transactionHash: hash });
  expect(client.getLogs).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    address: vault, fromBlock: 91n, toBlock: 100n, events: expect.arrayContaining([expect.objectContaining({ name: "GrantCreated" }), expect.objectContaining({ name: "AdapterSet" })]),
  }));
});


it("rejects settings from a successful transaction without the vault’s owner-event proof", async () => {
  const client = chain();
  const receipt = await client.getTransactionReceipt({ hash });
  client.getTransactionReceipt.mockResolvedValue({ ...receipt, logs: [] });
  await expect(readCurrentFarmhandSettings(client as unknown as PublicClient, {
    ...options, config: { ...config, indexerUrl: undefined }, transactionHash: hash,
    activity: [{ kind: "GrantCreated", args: {}, transactionHash: hash, blockNumber: 123n, logIndex: 1 }],
  })).resolves.toBeNull();
  expect(client.readContract).not.toHaveBeenCalled();
});


it("excludes Balancer from current roster lookups while allowing explicit historical reads", async () => {
  const historicalSettings = { farmhand: "balancer", notes: "historical settings" };
  const historical = buildSettingsOnlyTransaction(vault, adapter, historicalSettings);
  const client = chain(historical.data) as unknown as PublicClient;
  const scope = { ...options, config: { ...config, indexerUrl: undefined }, transactionHash: hash,
    activity: [{ kind: "GrantCreated" as const, args: {}, transactionHash: hash, blockNumber: 123n, logIndex: 1 }] };
  await expect(readCurrentFarmhandSettings(client, scope)).resolves.toBeNull();
  await expect(readCurrentFarmhandSettings(client, { ...scope, farmhand: "balancer" })).resolves.toMatchObject({
    source: "chain", settings: historicalSettings,
  });
});


it("rejects settings signed before the vault transferred to its current owner", async () => {
  const client = chain();
  const currentOwner = "0x4444444444444444444444444444444444444444";
  client.readContract.mockImplementation(async ({ blockNumber }) => blockNumber === 123n ? owner : currentOwner);
  await expect(readCurrentFarmhandSettings(client as unknown as PublicClient, {
    ...options, config: { ...config, indexerUrl: undefined }, transactionHash: hash,
    activity: [{ kind: "AdapterSet", args: {}, transactionHash: hash, blockNumber: 123n, logIndex: 1 }],
  })).resolves.toBeNull();
  expect(client.readContract).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    address: vault, functionName: "owner", blockTag: "latest",
  }));
});

function readSettingsFrom(client: ReturnType<typeof chain>, chainConfig = hederaTestnetConfig) {
  return readCurrentFarmhandSettings(client as unknown as PublicClient, {
    ...options, config: { ...chainConfig, indexerUrl: undefined }, transactionHash: hash,
    activity: [{ kind: "AdapterSet", args: {}, transactionHash: hash, blockNumber: 123n, logIndex: 1 }],
  });
}

it.each([
  [hederaTestnetConfig, "https://testnet.mirrornode.hedera.com"],
  [hederaConfig, "https://mainnet.mirrornode.hedera.com"],
] as const)("accepts a long-zero owner via the chain's mirror node ($id)", async (chainConfig, mirror) => {
  const fetch = vi.fn().mockResolvedValue(json({ evm_address: owner }));
  vi.stubGlobal("fetch", fetch);
  const client = chain(transaction.data, longZeroSender);

  await expect(readSettingsFrom(client, chainConfig)).resolves.toMatchObject({ source: "chain", settings });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL(`${mirror}/api/v1/accounts/0.0.11717801`), expect.objectContaining({ method: "GET" }));
});

it.each([
  ["different account", { evm_address: adapter }],
  ["missing address", {}],
  ["null address", { evm_address: null }],
] as const)("rejects a Hedera sender when the mirror returns a %s", async (_label, body) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(body)));

  await expect(readSettingsFrom(chain(transaction.data, longZeroSender))).resolves.toBeNull();
});

it("rejects a long-zero sender when the Hedera mirror request fails", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network unavailable")));

  await expect(readSettingsFrom(chain(transaction.data, longZeroSender, owner))).resolves.toBeNull();
});

it("still requires the receipt sender to match the owner on Hedera", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ evm_address: owner })));

  await expect(readSettingsFrom(chain(transaction.data, longZeroSender, adapter))).resolves.toBeNull();
});

it("keeps direct owner checks on Base Sepolia without a mirror lookup", async () => {
  const fetch = vi.fn().mockResolvedValue(json({ evm_address: owner }));
  vi.stubGlobal("fetch", fetch);

  await expect(readSettingsFrom(chain(transaction.data, longZeroSender), baseSepoliaConfig)).resolves.toBeNull();
  await expect(readSettingsFrom(chain(), baseSepoliaConfig)).resolves.toMatchObject({ settings });
  expect(fetch).not.toHaveBeenCalled();
});
