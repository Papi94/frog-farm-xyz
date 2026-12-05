import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hederaTestnetConfig } from "@/config/chains";
import type { ActivityPage, VaultSummary } from "@/lib/indexer/generated";
import { reportRecordKey } from "./vaultAdapters";
import { clearActivityGrantEvidenceCache, verifyActivityReports } from "./verifyActivityReports";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const EXAMPLES_DIR = path.join(REPO_ROOT, "schemas/examples/indexer");

function loadSummary(name: string): VaultSummary {
  return JSON.parse(
    readFileSync(path.join(EXAMPLES_DIR, "summary.v1/valid", `${name}.json`), "utf8"),
  ) as VaultSummary;
}

function loadActivity(name: string): ActivityPage {
  return JSON.parse(
    readFileSync(path.join(EXAMPLES_DIR, "activity.v1/valid", `${name}.json`), "utf8"),
  ) as ActivityPage;
}

afterEach(() => {
  clearActivityGrantEvidenceCache();
  vi.unstubAllGlobals();
});

describe("verifyActivityReports revocation time, fail-closed rejections, and caching (PR #66 #2 & #6)", () => {
  const summary = loadSummary("trench-digger-take-profit");
  const everyKind = loadActivity("every-kind");
  const checksItem = everyKind.items.find((item) => item.kind === "checks")!;
  if (checksItem.kind !== "checks") throw new Error("expected checks fixture");

  const record = checksItem.latest;
  const vault = record.report.vault as Address;
  const operator = record.report.operator as Address;
  const issuedAt = BigInt(record.report.issuedAt);
  const settingsHash = summary.plan!.settings!.hash;
  const config = {
    ...hederaTestnetConfig,
    indexerUrl: "https://indexer.example",
    farmhandOperator: operator,
  };
  const activeAuthorization = {
    ...record.authorization,
    chainId: record.chainId,
    schemaVersion: record.schemaVersion,
  };
  const stopItem: Extract<ActivityPage["items"][number], { kind: "stop" }> = {
    id: "stop-grant-7",
    kind: "stop",
    planId: summary.plan!.planId,
    block: 43925000,
    time: String(issuedAt + 120n),
    txHash: "0x8888888888888888888888888888888888888888888888888888888888888888",
    grants: [record.report.grantId],
    partial: false,
  };
  const key = reportRecordKey(record);

  it("verifies a pre-revocation report and rejects a report signed at or after GrantRevoked block time", async () => {
    const fetch = vi.fn(async () => Response.json(activeAuthorization));
    vi.stubGlobal("fetch", fetch);

    // Case 1: revoked AFTER the report was issued (issuedAt < revokedAt) -> valid historical report.
    const blockHash = "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex;
    const preRevokeClient = {
      readContract: vi.fn().mockResolvedValue({ operator, revoked: true }),
      getLogs: vi.fn().mockResolvedValue([{ blockHash }]),
      getBlock: vi.fn().mockResolvedValue({ timestamp: issuedAt + 60n }),
      getBlockNumber: vi.fn().mockResolvedValue(43930000n),
    } as unknown as PublicClient;

    const preMap = await verifyActivityReports(
      preRevokeClient,
      config,
      vault,
      [stopItem, checksItem],
      new AbortController().signal,
      issuedAt + 300n,
      {
        settingsHashByGrantId: new Map([[record.report.grantId, settingsHash]]),
        nowMs: 1_000_000,
      },
    );
    expect(preMap.get(key)?.result.status).toBe("verified");
    // Exact stop block hint used: 1 getLogs call, no full chain walk.
    expect(preRevokeClient.getLogs).toHaveBeenCalledTimes(1);
    expect(preRevokeClient.getLogs).toHaveBeenCalledWith(
      expect.objectContaining({ fromBlock: 43925000n, toBlock: 43925000n }),
    );

    // Case 2: revoked AT or BEFORE the report was issued (issuedAt >= revokedAt) -> rejected with grant-revoked!
    clearActivityGrantEvidenceCache();
    const postRevokeClient = {
      readContract: vi.fn().mockResolvedValue({ operator, revoked: true }),
      getLogs: vi.fn().mockResolvedValue([{ blockHash }]),
      getBlock: vi.fn().mockResolvedValue({ timestamp: issuedAt - 5n }),
      getBlockNumber: vi.fn().mockResolvedValue(43930000n),
    } as unknown as PublicClient;

    const postMap = await verifyActivityReports(
      postRevokeClient,
      config,
      vault,
      [stopItem, checksItem],
      new AbortController().signal,
      issuedAt + 300n,
      {
        settingsHashByGrantId: new Map([[record.report.grantId, settingsHash]]),
        nowMs: 1_000_000,
      },
    );
    expect(postMap.get(key)?.result).toMatchObject({
      status: "failed",
      verified: false,
      failureCode: "grant-revoked",
    });

    // Case 3: revoked grant whose GrantRevoked log cannot be found -> revokedAt: null -> fails closed as unavailable!
    clearActivityGrantEvidenceCache();
    const missingRevokeLogClient = {
      readContract: vi.fn().mockResolvedValue({ operator, revoked: true }),
      getLogs: vi.fn().mockResolvedValue([]),
      getBlock: vi.fn(),
      getBlockNumber: vi.fn().mockResolvedValue(43925050n),
    } as unknown as PublicClient;

    const unavailableMap = await verifyActivityReports(
      missingRevokeLogClient,
      { ...config, factoryDeployBlock: 43924900n, logChunkBlocks: 500n },
      vault,
      [stopItem, checksItem],
      new AbortController().signal,
      issuedAt + 300n,
      {
        settingsHashByGrantId: new Map([[record.report.grantId, settingsHash]]),
        nowMs: 1_000_000,
      },
    );
    expect(unavailableMap.get(key)?.result).toMatchObject({
      status: "failed",
      verified: false,
      failureCode: "unavailable",
    });
  });

  it("fails closed for wrong operator, missing/revoked reporter authorization, and unreadable getGrant", async () => {
    const fetch = vi.fn(async () => Response.json(activeAuthorization));
    vi.stubGlobal("fetch", fetch);

    // Non-existent grant (zeroAddress operator) -> operator-mismatch.
    const zeroClient = {
      readContract: vi.fn().mockResolvedValue({ operator: zeroAddress, revoked: false }),
    } as unknown as PublicClient;
    const zeroMap = await verifyActivityReports(
      zeroClient,
      config,
      vault,
      [checksItem],
      new AbortController().signal,
      issuedAt + 60n,
      { activePlanGrantIds: new Set([record.report.grantId]), verifiedSettingsHash: settingsHash, nowMs: 1_000_000 },
    );
    expect(zeroMap.get(key)?.result).toMatchObject({
      status: "failed",
      verified: false,
      failureCode: "operator-mismatch",
    });

    // Different operator on-chain -> operator-mismatch.
    clearActivityGrantEvidenceCache();
    const wrongOpClient = {
      readContract: vi.fn().mockResolvedValue({
        operator: "0x9999999999999999999999999999999999999999",
        revoked: false,
      }),
    } as unknown as PublicClient;
    const wrongOpMap = await verifyActivityReports(
      wrongOpClient,
      config,
      vault,
      [checksItem],
      new AbortController().signal,
      issuedAt + 60n,
      { activePlanGrantIds: new Set([record.report.grantId]), verifiedSettingsHash: settingsHash, nowMs: 1_000_000 },
    );
    expect(wrongOpMap.get(key)?.result).toMatchObject({
      status: "failed",
      verified: false,
      failureCode: "operator-mismatch",
    });

    // Missing authorization on indexer (404 no-authorization) -> reporter-not-authorized.
    clearActivityGrantEvidenceCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "no-authorization" }, { status: 404 })),
    );
    const openClient = {
      readContract: vi.fn().mockResolvedValue({ operator, revoked: false }),
    } as unknown as PublicClient;
    const missingAuthMap = await verifyActivityReports(
      openClient,
      config,
      vault,
      [checksItem],
      new AbortController().signal,
      issuedAt + 60n,
      { activePlanGrantIds: new Set([record.report.grantId]), verifiedSettingsHash: settingsHash, nowMs: 1_000_000 },
    );
    expect(missingAuthMap.get(key)?.result).toMatchObject({
      status: "failed",
      verified: false,
      failureCode: "reporter-not-authorized",
    });

    // Unreadable getGrant RPC error -> unavailable.
    clearActivityGrantEvidenceCache();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(activeAuthorization)));
    const brokenClient = {
      readContract: vi.fn().mockRejectedValue(new Error("RPC offline")),
    } as unknown as PublicClient;
    const brokenMap = await verifyActivityReports(
      brokenClient,
      config,
      vault,
      [checksItem],
      new AbortController().signal,
      issuedAt + 60n,
      { activePlanGrantIds: new Set([record.report.grantId]), verifiedSettingsHash: settingsHash, nowMs: 1_000_000 },
    );
    expect(brokenMap.get(key)?.result).toMatchObject({
      status: "failed",
      verified: false,
      failureCode: "unavailable",
    });
  });

  it("caches per-grant evidence across repeated verifications so unchanged activity does not trigger RPC bursts", async () => {
    const fetch = vi.fn(async () => Response.json(activeAuthorization));
    vi.stubGlobal("fetch", fetch);
    const readContract = vi.fn().mockResolvedValue({ operator, revoked: false });
    const client = { readContract } as unknown as PublicClient;

    const first = await verifyActivityReports(
      client,
      config,
      vault,
      [checksItem],
      new AbortController().signal,
      issuedAt + 60n,
      {
        activePlanGrantIds: new Set([record.report.grantId]),
        verifiedSettingsHash: settingsHash,
        nowMs: 2_000_000,
      },
    );
    const second = await verifyActivityReports(
      client,
      config,
      vault,
      [checksItem],
      new AbortController().signal,
      issuedAt + 65n,
      {
        activePlanGrantIds: new Set([record.report.grantId]),
        verifiedSettingsHash: settingsHash,
        nowMs: 2_005_000,
      },
    );

    expect(first.get(key)?.result.status).toBe("verified");
    expect(second.get(key)?.result.status).toBe("verified");
    expect(readContract).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("bypasses a cached non-revoked grant snapshot immediately when a stop item appears within the 30s cache window", async () => {
    const fetch = vi.fn(async () => Response.json(activeAuthorization));
    vi.stubGlobal("fetch", fetch);
    const readContract = vi
      .fn()
      .mockResolvedValueOnce({ operator, revoked: false })
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce({ operator, revoked: true });
    const getLogs = vi.fn().mockResolvedValue([
      { blockHash: "0x3333333333333333333333333333333333333333333333333333333333333333" },
    ]);
    const getBlock = vi.fn().mockResolvedValue({ timestamp: issuedAt - 5n });
    const getBlockNumber = vi.fn().mockResolvedValue(43930000n);
    const client = { readContract, getLogs, getBlock, getBlockNumber } as unknown as PublicClient;

    const initial = await verifyActivityReports(
      client,
      config,
      vault,
      [checksItem],
      new AbortController().signal,
      issuedAt + 60n,
      {
        activePlanGrantIds: new Set([record.report.grantId]),
        verifiedSettingsHash: settingsHash,
        nowMs: 3_000_000,
      },
    );
    expect(initial.get(key)?.result.status).toBe("verified");
    expect(readContract).toHaveBeenCalledTimes(2);

    const afterStop = await verifyActivityReports(
      client,
      config,
      vault,
      [stopItem, checksItem],
      new AbortController().signal,
      issuedAt + 65n,
      {
        activePlanGrantIds: new Set([record.report.grantId]),
        verifiedSettingsHash: settingsHash,
        nowMs: 3_005_000, // Only 5s later (well within the 30s TTL)
      },
    );
    expect(readContract).toHaveBeenCalledTimes(4);
    expect(afterStop.get(key)?.result).toMatchObject({
      status: "failed",
      verified: false,
      failureCode: "grant-revoked",
    });
  });

  it.each([
    [0n, "grant-revoked"],
    [-1n, "grant-revoked"],
    [null, "unavailable"],
    [1n, undefined],
  ] as const)("uses the first invalidation block time for reports at offset %s", async (offset, failureCode) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(activeAuthorization)));
    const input = "0x5555555555555555555555555555555555555555";
    const output = "0x6666666666666666666666666666666666666666";
    const firstInvalidationBlock = 120n;
    const lateHintBlock = 140n;
    const readContract = vi.fn(async ({ functionName, args, blockNumber }: {
      functionName: string; args?: readonly Address[]; blockNumber?: bigint;
    }) => {
      if (functionName === "getGrant") return { operator, revoked: false, tokenIn: input, tokenOut: output };
      if (functionName === "grantInvalidated") return true;
      if (offset === null) throw new Error("historical state unavailable");
      if (functionName === "tokenFirstValidGrantId") {
        const cutoffAt = args?.[0] === input ? firstInvalidationBlock : lateHintBlock;
        return blockNumber! >= cutoffAt ? BigInt(record.report.grantId) + 1n : 0n;
      }
      throw new Error(`Unexpected read: ${functionName}`);
    });
    const getBlock = vi.fn().mockResolvedValue({ timestamp: issuedAt + (offset ?? 0n) });
    const client = { readContract, getBlock, getBlockNumber: vi.fn().mockResolvedValue(150n) } as unknown as PublicClient;
    const invalidation = { ...stopItem, kind: "permission-invalidated" as const, block: Number(lateHintBlock), grantCount: 1 };
    const out = await verifyActivityReports(client, { ...config, factoryDeployBlock: 100n }, vault,
      [invalidation, checksItem], new AbortController().signal, issuedAt + 60n,
      { activePlanGrantIds: new Set([record.report.grantId]), verifiedSettingsHash: settingsHash });
    if (failureCode) {
      expect(out.get(key)?.result).toMatchObject({ verified: false, status: "failed", failureCode });
    } else {
      expect(out.get(key)?.result).toMatchObject({ verified: true, status: "verified" });
    }
    if (offset === null) expect(getBlock).not.toHaveBeenCalled();
    else expect(getBlock).toHaveBeenCalledExactlyOnceWith({ blockNumber: firstInvalidationBlock });
  });
});
