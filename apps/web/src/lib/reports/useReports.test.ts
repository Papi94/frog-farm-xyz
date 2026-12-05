import { encodeAbiParameters, encodeEventTopics, keccak256, zeroHash, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { frogVaultAbi } from "@/abi";
import type { ChainConfig } from "@/config/chains";
import { baseSepoliaConfig, hederaTestnetConfig } from "@/config/chains";
import { buildSettingsOnlyTransaction, buildSettingsTransaction } from "@/farmhands/settings/transaction";
import { rememberSession } from "@/lib/auth/session";
import type { VaultState } from "@/lib/chainReads";
import { encodeGrant, type GrantParamsInput } from "@/lib/vaultCalls";
import oldSettings from "../../../../../schemas/examples/farmhands/weathervane.v2/valid/hedera-btc-defaults.json";
import hold from "../../../../../schemas/examples/reports/hold.v2/valid/weathervane-in-cash.json";
import vectors from "../../../../../schemas/reports/vectors.json";
import { readGrantEvidence } from "./chain";
import type { AuthorizationRequest, ReportRecord, ReportRequest } from "./envelopes";
import { reportsQueryOptions } from "./useReports";
import { typedMessage } from "./verify";

vi.mock("./chain", () => ({ readGrantEvidence: vi.fn() }));

const hederaStatus = { chainId: 296, factory: "0x6b78579c70ea83507a79fc7c8ca881c7ac19272f",
  startBlock: 43891186, indexedBlock: 43911428, vaults: 3 };
const baseStatus = { chainId: 84532, factory: "0x725ac6355fa3d7d0a722f2b32021916a16837b16",
  startBlock: 67025755, indexedBlock: 67238112, vaults: 2 };
const hedera = { ...hederaTestnetConfig, indexerUrl: "http://127.0.0.1:8787/" };
const base = { ...baseSepoliaConfig, indexerUrl: "http://127.0.0.1:8788/" };
const vault = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25" as const;

function options(config: ChainConfig, client = {} as PublicClient) {
  const state: VaultState = {
    address: vault, owner: "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9", nextGrantId: 4n,
    grants: [], omittedGrants: 0n, tokens: [], adapters: [], nowSeconds: 1796357158n,
  };
  return reportsQueryOptions(config, state, [], client, 1n);
}

const signal = new AbortController().signal;
const authorization = vectors.authorizations[0].request;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  rememberSession(hedera.indexerUrl, undefined);
  rememberSession(base.indexerUrl, undefined);
});

describe("reports query routing", () => {
  it("sends report requests only to the indexer for the selected chain", async () => {
    const get = vi.fn((url: URL) => {
      if (url.pathname === "/v1/status") return Promise.resolve(json(url.port === "8787" ? hederaStatus : baseStatus));
      if (url.pathname.endsWith("/authorization")) return Promise.resolve(json(authorization));
      return Promise.resolve(json({ items: [], total: 0, nextOffset: null }));
    });
    vi.stubGlobal("fetch", get);
    const hederaQuery = options(hedera);
    const baseQuery = options(base);
    expect(hederaQuery.enabled).toBe(true);
    expect(baseQuery.enabled).toBe(true);
    expect(hederaQuery.queryKey).not.toEqual(baseQuery.queryKey);
    for (const query of [hederaQuery, baseQuery]) {
      await expect(query.queryFn({ signal })).resolves.toEqual({ rows: [], offset: 0, nextOffset: null });
    }
    expect(get.mock.calls.map(([url]) => [url.port, url.pathname])).toEqual([
      ["8787", "/v1/status"], ["8787", `/v1/vaults/${vault}/grants/1/reports`], ["8787", `/v1/vaults/${vault}/grants/1/authorization`],
      ["8788", "/v1/status"], ["8788", `/v1/vaults/${vault}/grants/1/reports`], ["8788", `/v1/vaults/${vault}/grants/1/authorization`],
    ]);
    expect(options({ ...base, indexerUrl: undefined }).enabled).toBe(false);
  });

  it("stops at status when the configured indexer serves a different chain", async () => {
    const get = vi.fn().mockResolvedValue(json(baseStatus));
    vi.stubGlobal("fetch", get);
    await expect(options(hedera).queryFn({ signal })).rejects.toThrow("The configured indexer serves chain 84532.");
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0].pathname).toBe("/v1/status");
  });

  it("keeps unknown-grant distinct if authorization disappears after the report page", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(json(hederaStatus))
      .mockResolvedValueOnce(json({ items: [{}], total: 1, nextOffset: null }))
      .mockResolvedValueOnce(json({ error: "unknown-grant" }, 404)));
    vi.mocked(readGrantEvidence).mockResolvedValue(undefined);
    await expect(options(hedera).queryFn({ signal })).resolves.toEqual({ missing: "unknown-grant" });
  });

  it.each([
    ["no reports", { items: [], total: 0, nextOffset: null }],
    ["reports", { items: [{}], total: 1, nextOffset: null }],
  ])("returns one no-authorization notice before verifying %s", async (_, page) => {
    const get = vi.fn((url: URL) => Promise.resolve(url.pathname === "/v1/status" ? json(hederaStatus)
      : url.pathname.endsWith("/authorization") ? json({ error: "no-authorization" }, 404) : json(page)));
    vi.stubGlobal("fetch", get);
    await expect(options(hedera).queryFn({ signal })).resolves.toEqual({ missing: "no-authorization" });
    expect(get.mock.calls.at(-1)![0].pathname).toBe(`/v1/vaults/${vault}/grants/1/authorization`);
    expect(readGrantEvidence).not.toHaveBeenCalled();
  });

  it("scopes signed-reports queryKey and fetch credentials by wallet session identity", async () => {
    const owner = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as const;
    const other = "0x00000000000000000000000000000000000000Bb" as const;
    const get = vi.fn((url: URL, _init?: RequestInit) => {
      void _init;
      if (url.pathname === "/v1/status") return Promise.resolve(json(hederaStatus));
      if (url.pathname.endsWith("/authorization")) return Promise.resolve(json(authorization));
      return Promise.resolve(json({ items: [], total: 0, nextOffset: null }));
    });
    vi.stubGlobal("fetch", get);

    const omitQuery = options(hedera);
    expect(omitQuery.queryKey.at(-1)).toBe("omit");
    await expect(omitQuery.queryFn({ signal })).resolves.toMatchObject({ rows: [], sessionAddress: undefined });
    expect(get.mock.calls[1][1]).toMatchObject({ credentials: "omit", cache: "no-store" });

    rememberSession(hedera.indexerUrl, {
      signedIn: true,
      chainId: 296,
      address: owner,
      expiresAt: "2999-01-01T00:00:00Z",
      csrfToken: "c".repeat(32),
    });
    const ownerQuery = options(hedera);
    expect(ownerQuery.queryKey.at(-1)).toBe(`include:${owner.toLowerCase()}`);
    expect(ownerQuery.queryKey).not.toEqual(omitQuery.queryKey);
    await expect(ownerQuery.queryFn({ signal })).resolves.toMatchObject({ rows: [], sessionAddress: owner });
    expect(get.mock.calls[4][1]).toMatchObject({ credentials: "include", cache: "no-store" });

    rememberSession(hedera.indexerUrl, {
      signedIn: true,
      chainId: 296,
      address: other,
      expiresAt: "2999-01-01T00:00:00Z",
      csrfToken: "d".repeat(32),
    });
    const otherQuery = options(hedera);
    expect(otherQuery.queryKey.at(-1)).toBe(`include:${other.toLowerCase()}`);
    expect(otherQuery.queryKey).not.toEqual(ownerQuery.queryKey);
  });
});

it("verifies old and new reports against owner settings at checkedAt through the activity query", async () => {
  const operator = privateKeyToAccount(generatePrivateKey());
  const reporter = privateKeyToAccount(generatePrivateKey());
  const owner = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9";
  const config = { ...hedera, farmhandOperator: operator.address };
  const adapter = "0x3333333333333333333333333333333333333333";
  const binding = { vault, grantId: "1", operator: operator.address, reporter: reporter.address };
  const auth: AuthorizationRequest = {
    schemaVersion: "1", chainId: config.id, authorization: { ...binding, nonce: "1", expiresAt: "900" }, signature: "0x",
  };
  auth.signature = await operator.signTypedData(typedMessage(auth));
  const grantArgs: GrantParamsInput = { operator: operator.address, adapter, tokenIn: "0x1111111111111111111111111111111111111111",
    tokenOut: "0x2222222222222222222222222222222222222222", maxAmountPerTrade: 100n, totalBudget: 1000n,
    expiry: 1000n, maxExecutionsPerWindow: 4, windowSeconds: 21600, routeHashes: [zeroHash] };
  const hire = buildSettingsTransaction(vault, [{ functionName: "grant", data: encodeGrant([grantArgs]) }], oldSettings);
  const update = buildSettingsOnlyTransaction(vault, adapter, { ...oldSettings, resumeNonce: 1 });
  const createLog = {
    address: vault, topics: encodeEventTopics({ abi: frogVaultAbi, eventName: "GrantCreated", args: { grantId: 1n, ...grantArgs } }),
    data: encodeAbiParameters([
      { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint64" }, { type: "bytes32[]" },
    ], [grantArgs.tokenIn, grantArgs.tokenOut, grantArgs.maxAmountPerTrade, grantArgs.totalBudget, grantArgs.expiry, grantArgs.routeHashes]),
  };
  const updateLog = { address: vault, topics: encodeEventTopics({ abi: frogVaultAbi, eventName: "AdapterSet" }) };
  const history = [hire, update].map((transaction, index) => ({
    index: index * 20, farmhand: "weathervane", status: "valid", settingsHash: transaction.settingsHash,
    txHash: keccak256(transaction.data), block: index + 5, txIndex: 0, blockTime: (index + 1) * 100,
  }));
  const client = {
    getTransaction: vi.fn(async ({ hash }: { hash: Hex }) => {
      const row = history.find((item) => item.txHash === hash)!;
      return { hash, input: (row.index === 0 ? hire : update).data, from: owner, to: vault, blockNumber: BigInt(row.block) };
    }),
    getTransactionReceipt: vi.fn(async ({ hash }: { hash: Hex }) => {
      const row = history.find((item) => item.txHash === hash)!;
      return { transactionHash: hash, blockHash: hash, from: owner, to: vault, status: "success",
        blockNumber: BigInt(row.block), transactionIndex: row.txIndex, logs: [row.index === 0 ? createLog : updateLog] };
    }),
    getBlock: vi.fn(async ({ blockHash }: { blockHash: Hex }) =>
      ({ timestamp: BigInt(history.find((item) => item.txHash === blockHash)!.blockTime) })),
    readContract: vi.fn(async ({ functionName }: { functionName: string }) => functionName === "owner"
      ? owner : { operator: operator.address, revoked: false }),
  };
  const realChain = await vi.importActual<typeof import("./chain")>("./chain");
  vi.mocked(readGrantEvidence).mockImplementation(realChain.readGrantEvidence);
  async function signedHold(sequence: number, checkedAt: number, settingsHash?: Hex): Promise<ReportRecord> {
    const payload = Buffer.from(JSON.stringify({
      ...hold, checkedAt: String(checkedAt), settingsHash, provider: settingsHash ? hold.provider : { name: "external" },
    }));
    const request: ReportRequest = {
      schemaVersion: "1", chainId: config.id, signature: "0x", payloadBase64: payload.toString("base64"),
      report: { ...binding, kind: "hold", sequence: String(sequence), issuedAt: String(250 + sequence), payloadHash: keccak256(payload) },
    };
    request.signature = await reporter.signTypedData(typedMessage(request));
    return { ...request, receivedAt: 250 + sequence, authorization: { authorization: auth.authorization, signature: auth.signature } };
  }
  let reports = [
    await signedHold(1, 150, hire.settingsHash),
    await signedHold(2, 200, update.settingsHash),
    await signedHold(3, 220, hire.settingsHash),
  ];
  let indexedHistory = history;
  const get = vi.fn(async (url: URL) => {
    if (url.pathname === "/v1/status") return json(hederaStatus);
    if (url.pathname.endsWith("/authorization")) return json(auth);
    if (url.pathname.endsWith("/settings")) {
      const offset = Number(url.searchParams.get("offset"));
      const invalid = Array.from({ length: 19 }, (_, index) => ({ index: index + 1, status: "invalid" }));
      const history = offset === 0 ? [indexedHistory[0], ...invalid] : [indexedHistory[1]];
      return json({ chainId: config.id, vault, history, historyTotal: 21, historyOffset: offset,
        nextOffset: offset === 0 ? 20 : null, current: { weathervane: indexedHistory[1] } });
    }
    const limit = Number(url.searchParams.get("limit"));
    return json({ items: reports.slice(0, limit), total: reports.length, nextOffset: limit < reports.length ? limit : null });
  });
  vi.stubGlobal("fetch", get);

  const query = options(config, client as unknown as PublicClient);
  const result = await query.queryFn({ signal });
  expect(result.rows?.map(({ result }) => [result.status, result.proof.expectedSettingsHash, result.status === "failed" ? result.failureCode : undefined])).toEqual([
    ["verified", hire.settingsHash, undefined], ["stale", update.settingsHash, undefined], ["failed", update.settingsHash, "payload-invalid"],
  ]);
  expect(client.getTransaction).toHaveBeenCalledTimes(2);

  indexedHistory = [history[0], { ...history[1], blockTime: 300 }];
  const forgedTime = await query.queryFn({ signal });
  expect(forgedTime.rows?.every(({ result }) => result.status === "failed" && result.failureCode === "unavailable")).toBe(true);

  reports = [await signedHold(1, 220)];
  const unknownSettings = await query.queryFn({ signal });
  expect(unknownSettings.rows?.[0].result).toMatchObject({ status: "failed", failureCode: "unavailable" });
  const byo = options({ ...config, farmhandOperator: owner }, client as unknown as PublicClient);
  const external = await byo.queryFn({ signal });
  expect(external.rows?.[0].result).toMatchObject({ verified: true, proof: { expectedSettingsHash: null } });
});
