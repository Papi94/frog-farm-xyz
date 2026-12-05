import { encodeAbiParameters, encodeEventTopics, getAbiItem, toEventSelector, type Address, type Hex, type PublicClient } from "viem";
import { frogVaultAbi } from "@/abi";
import { afterEach, expect, it, vi } from "vitest";
import { hederaTestnetConfig } from "@/config/chains";
import { readCurrentFarmhandSettings, SettingsOwnerCheckRetryError } from "./current";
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

function readSettingsFrom(client: ReturnType<typeof chain>) {
  return readCurrentFarmhandSettings(client as unknown as PublicClient, {
    ...options, config: { ...hederaTestnetConfig, indexerUrl: undefined }, transactionHash: hash,
    activity: [{ kind: "AdapterSet", args: {}, transactionHash: hash, blockNumber: 123n, logIndex: 1 }],
  });
}

it("accepts a settings transaction and receipt whose long-zero sender resolves to the current owner", async () => {
  const fetch = vi.fn().mockResolvedValue(json({ account: "0.0.11717801", evm_address: owner }));
  vi.stubGlobal("fetch", fetch);
  const client = chain(transaction.data, longZeroSender);

  await expect(readSettingsFrom(client)).resolves.toMatchObject({ source: "chain", settings });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL("https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.11717801"),
    expect.objectContaining({ method: "GET" }));
});

it("still requires the receipt sender to match the owner on Hedera", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ account: "0.0.11717801", evm_address: owner })));

  await expect(readSettingsFrom(chain(transaction.data, longZeroSender, adapter))).resolves.toBeNull();
});

it("exposes a retry error when the newer candidate cannot be verified, even if an older candidate is verified", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
  const client = chain(transaction.data, "0x0000000000000000000000000000000000b2ccaa", owner);
  const prior = await chain().getTransaction({ hash: oldHash });
  const newer = await client.getTransaction({ hash });
  client.getTransaction.mockImplementation(async ({ hash: candidate }) => candidate === oldHash ? prior : newer);
  const result = readCurrentFarmhandSettings(client as unknown as PublicClient, {
    ...options, config: { ...hederaTestnetConfig, indexerUrl: undefined }, transactionHash: hash,
    activity: [{ kind: "AdapterSet", args: {}, transactionHash: oldHash, blockNumber: 123n, logIndex: 0 }],
  });
  await expect(result).rejects.toBeInstanceOf(SettingsOwnerCheckRetryError);
  await expect(result).rejects.toThrow("Couldn’t check the settings sender. Try again.");
});

it("prefers settings tied to liveGrantIds over a newer revoked hire transaction", async () => {
  const wvSettings = { farmhand: "weathervane", notes: "active grants 1-4" };
  const tdSettings = { farmhand: "trench-digger", notes: "revoked grant 5" };
  const wvTx = buildSettingsOnlyTransaction(vault, adapter, wvSettings);
  const tdTx = buildSettingsOnlyTransaction(vault, adapter, tdSettings);
  const grantCreated = getAbiItem({ abi: frogVaultAbi, name: "GrantCreated" });
  const makeGrantLog = (grantId: bigint) => ({
    address: vault,
    topics: encodeEventTopics({
      abi: frogVaultAbi,
      eventName: "GrantCreated",
      args: { grantId, operator: owner, adapter },
    }),
    data: encodeAbiParameters(
      grantCreated.inputs.filter((input) => !input.indexed),
      [owner, owner, 100n, 500n, 1_900_000_000n, []],
    ),
  });
  const wvRecord = {
    farmhand: "weathervane", status: "valid", txHash: oldHash, settingsHash: wvTx.settingsHash,
    block: 100, blockTime: 1_798_761_000, txIndex: 0, from: owner, settings: wvSettings, settingsJson: wvTx.canonicalJson,
  };
  const tdRecord = {
    farmhand: "trench-digger", status: "valid", txHash: hash, settingsHash: tdTx.settingsHash,
    block: 120, blockTime: 1_798_761_600, txIndex: 0, from: owner, settings: tdSettings, settingsJson: tdTx.canonicalJson,
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(anchor)).mockResolvedValueOnce(json({
    chainId: 296, vault, current: { weathervane: wvRecord, "trench-digger": tdRecord }, history: [tdRecord, wvRecord],
  })));
  const client = {
    getTransaction: vi.fn(async ({ hash: txHash }: { hash: Hex }) => ({
      hash: txHash,
      input: txHash === oldHash ? wvTx.data : tdTx.data,
      from: owner,
      to: vault,
      blockNumber: txHash === oldHash ? 100n : 120n,
    })),
    getTransactionReceipt: vi.fn(async ({ hash: txHash }: { hash: Hex }) => ({
      transactionHash: txHash,
      from: owner,
      to: vault,
      status: "success",
      blockNumber: txHash === oldHash ? 100n : 120n,
      transactionIndex: 0,
      logs: txHash === oldHash ? [makeGrantLog(1n), makeGrantLog(2n), makeGrantLog(3n), makeGrantLog(4n)] : [makeGrantLog(5n)],
    })),
    readContract: vi.fn().mockResolvedValue(owner),
    getBlockNumber: vi.fn().mockResolvedValue(130n),
    getLogs: vi.fn().mockResolvedValue([]),
  };

  const result = await readCurrentFarmhandSettings(client as unknown as PublicClient, {
    ...options,
    liveGrantIds: [1n, 2n, 3n, 4n],
  });
  expect(result).toMatchObject({
    source: "indexer",
    transactionHash: oldHash,
    settings: wvSettings,
    grantIds: [1n, 2n, 3n, 4n],
  });
});

it("prevents a newer settings-only transaction for another Farmhand from outranking the live hire plan (PR #66 #3)", async () => {
  const tdSettings = {
    farmhand: "trench-digger" as const,
    notes: "live hire grant 6",
  };
  const wvSettings = {
    farmhand: "weathervane" as const,
    notes: "unrelated settings-only update",
  };
  const tdUpdatedSettings = {
    farmhand: "trench-digger" as const,
    notes: "same-farmhand settings-only update",
  };
  const tdHireTx = buildSettingsOnlyTransaction(vault, adapter, tdSettings);
  const wvSettingsOnlyTx = buildSettingsOnlyTransaction(vault, adapter, wvSettings);
  const tdSettingsOnlyTx = buildSettingsOnlyTransaction(vault, adapter, tdUpdatedSettings);

  const tdHireHash = "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex;
  const wvOnlyHash = "0x4444444444444444444444444444444444444444444444444444444444444444" as Hex;
  const tdOnlyHash = "0x5555555555555555555555555555555555555555555555555555555555555555" as Hex;

  const grantCreated = getAbiItem({ abi: frogVaultAbi, name: "GrantCreated" });
  const makeGrantLog = (grantId: bigint) => ({
    address: vault,
    removed: false,
    topics: encodeEventTopics({
      abi: frogVaultAbi,
      eventName: "GrantCreated",
      args: { grantId, operator: owner, adapter },
    }),
    data: encodeAbiParameters(
      grantCreated.inputs.filter((input) => !input.indexed),
      [owner, owner, 100n, 500n, 1_900_000_000n, []],
    ),
  });
  const adapterSetLog = {
    address: vault,
    removed: false,
    topics: [toEventSelector(getAbiItem({ abi: frogVaultAbi, name: "AdapterSet" }))],
    data: "0x" as Hex,
  };

  // Scenario A: Newer Weathervane settings-only tx (block 120, no GrantCreated logs) must NOT outrank live Trench Digger hire (block 100, grant #6).
  const tdRecord = {
    farmhand: "trench-digger", status: "valid", txHash: tdHireHash, settingsHash: tdHireTx.settingsHash,
    block: 100, blockTime: 1_798_761_000, txIndex: 0, from: owner, settings: tdSettings, settingsJson: tdHireTx.canonicalJson,
  };
  const wvOnlyRecord = {
    farmhand: "weathervane", status: "valid", txHash: wvOnlyHash, settingsHash: wvSettingsOnlyTx.settingsHash,
    block: 120, blockTime: 1_798_761_600, txIndex: 0, from: owner, settings: wvSettings, settingsJson: wvSettingsOnlyTx.canonicalJson,
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(anchor)).mockResolvedValueOnce(json({
    chainId: 296, vault, current: { weathervane: wvOnlyRecord, "trench-digger": tdRecord }, history: [wvOnlyRecord, tdRecord],
  })));
  const clientA = {
    getTransaction: vi.fn(async ({ hash: txHash }: { hash: Hex }) => ({
      hash: txHash,
      input: txHash === tdHireHash ? tdHireTx.data : wvSettingsOnlyTx.data,
      from: owner,
      to: vault,
      blockNumber: txHash === tdHireHash ? 100n : 120n,
    })),
    getTransactionReceipt: vi.fn(async ({ hash: txHash }: { hash: Hex }) => ({
      transactionHash: txHash,
      from: owner,
      to: vault,
      status: "success",
      blockNumber: txHash === tdHireHash ? 100n : 120n,
      transactionIndex: 0,
      logs: txHash === tdHireHash ? [makeGrantLog(6n)] : [adapterSetLog],
    })),
    readContract: vi.fn().mockResolvedValue(owner),
    getBlockNumber: vi.fn().mockResolvedValue(130n),
    getLogs: vi.fn().mockResolvedValue([]),
  };

  const resultA = await readCurrentFarmhandSettings(clientA as unknown as PublicClient, {
    ...options,
    liveGrantIds: [6n],
    expectedFarmhand: "trench-digger",
  });
  expect(resultA).toMatchObject({
    transactionHash: tdHireHash,
    farmhand: "trench-digger",
    settings: tdSettings,
  });

  // Scenario B: Newer Trench Digger settings-only tx (block 125, same Farmhand) DOES update live Trench Digger hire (block 100).
  const tdOnlyRecord = {
    farmhand: "trench-digger", status: "valid", txHash: tdOnlyHash, settingsHash: tdSettingsOnlyTx.settingsHash,
    block: 125, blockTime: 1_798_762_000, txIndex: 0, from: owner, settings: tdUpdatedSettings, settingsJson: tdSettingsOnlyTx.canonicalJson,
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(anchor)).mockResolvedValueOnce(json({
    chainId: 296, vault, current: { "trench-digger": tdOnlyRecord }, history: [tdOnlyRecord, tdRecord],
  })));
  const clientB = {
    getTransaction: vi.fn(async ({ hash: txHash }: { hash: Hex }) => ({
      hash: txHash,
      input: txHash === tdHireHash ? tdHireTx.data : tdSettingsOnlyTx.data,
      from: owner,
      to: vault,
      blockNumber: txHash === tdHireHash ? 100n : 125n,
    })),
    getTransactionReceipt: vi.fn(async ({ hash: txHash }: { hash: Hex }) => ({
      transactionHash: txHash,
      from: owner,
      to: vault,
      status: "success",
      blockNumber: txHash === tdHireHash ? 100n : 125n,
      transactionIndex: 0,
      logs: txHash === tdHireHash ? [makeGrantLog(6n)] : [adapterSetLog],
    })),
    readContract: vi.fn().mockResolvedValue(owner),
    getBlockNumber: vi.fn().mockResolvedValue(130n),
    getLogs: vi.fn().mockResolvedValue([]),
  };

  const resultB = await readCurrentFarmhandSettings(clientB as unknown as PublicClient, {
    ...options,
    transactionHash: tdHireHash,
    liveGrantIds: [6n],
    expectedFarmhand: "trench-digger",
  });
  expect(resultB).toMatchObject({
    transactionHash: tdOnlyHash,
    farmhand: "trench-digger",
    settings: tdUpdatedSettings,
  });
});
