import { encodeAbiParameters, encodeEventTopics, getAddress, parseAbiParameters, type Hex, type PublicClient } from "viem";
import { afterEach, expect, it, vi } from "vitest";
import { frogVaultAbi } from "@/abi";
import { hederaTestnetConfig } from "@/config/chains";
import * as currentSettings from "@/farmhands/settings/current";
import fixture from "../../../../../schemas/examples/indexer/heartbeat.v1/valid/live-plan.json";
import { heartbeatLiveness, heartbeatPollInterval, parseHeartbeat, verifyHeartbeatReports } from "./heartbeat";
import type { VaultScope } from "./client";

const heartbeat = parseHeartbeat(fixture, { chainId: fixture.chainId, vault: fixture.vault } as VaultScope);
const [record] = heartbeat.reports;
const config = { ...hederaTestnetConfig, indexerUrl: "https://indexer.example", farmhandOperator: record.report.operator };
const houseOperators = [record.report.operator];
const signal = new AbortController().signal;
const now = 1796388602n;

function client(grantId = 7n) {
  const params = parseAbiParameters("address tokenIn, address tokenOut, uint256 maxAmountPerTrade, uint256 totalBudget, uint64 expiry, bytes32[] routeHashes");
  const topics = encodeEventTopics({ abi: frogVaultAbi, eventName: "GrantCreated",
    args: { grantId, operator: record.report.operator, adapter: record.report.reporter } });
  const tx = { status: "success", to: heartbeat.vault, transactionHash: heartbeat.planId,
    logs: [{ address: heartbeat.vault, topics,
      data: encodeAbiParameters(params, [record.report.operator, record.report.reporter, 1n, 2n, now + 100n, []]) }] };
  return { getTransactionReceipt: vi.fn().mockResolvedValue(tx),
    readContract: vi.fn().mockResolvedValue({ operator: record.report.operator, revoked: false }) } as unknown as PublicClient;
}

function authorize() {
  const fetch = vi.fn().mockImplementation(async () => Response.json({ ...record.authorization, schemaVersion: "1", chainId: config.id }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("runs the v2 verifier against on-chain membership and the current authorization", async () => {
  const fetch = authorize();
  const results = await verifyHeartbeatReports(client(), config, heartbeat, signal, now, heartbeat.settingsHash!, houseOperators);
  expect(results).toMatchObject([{ result: { status: "verified", verified: true, settingsHash: heartbeat.settingsHash,
    eip712: { report: { signer: getAddress(record.report.reporter) }, authorization: { signer: getAddress(record.report.operator) } } } }]);
  expect(fetch.mock.calls[0][0].pathname).toBe(`/v1/vaults/${heartbeat.vault}/grants/7/authorization`);
  expect(heartbeatLiveness(heartbeat, results, now)).toEqual({ status: "live", lastCheckAt: "1796388600", nextCheckAt: "1796388900" });
  expect(heartbeatLiveness(heartbeat, results, 1796389021n)?.status).toBe("late");
});

it("verifies a second house operator from the indexer's set and rejects it when removed", async () => {
  authorize();
  const first = record.report.reporter;
  const singleOperatorConfig = { ...config, farmhandOperator: first };
  const both = [first, record.report.operator];
  await expect(verifyHeartbeatReports(client(), singleOperatorConfig, heartbeat, signal, now, heartbeat.settingsHash!, both))
    .resolves.toMatchObject([{ result: { status: "verified", verified: true, operator: getAddress(record.report.operator) } }]);
  await expect(verifyHeartbeatReports(client(), singleOperatorConfig, heartbeat, signal, now, heartbeat.settingsHash!, [first]))
    .resolves.toMatchObject([{ result: { status: "failed", failureCode: "operator-mismatch" } }]);
});

it("retains the configured house operator when the indexer omits it and refuses a BYO relabel", async () => {
  authorize();
  const omitted = [record.report.reporter];
  const byo = { ...heartbeat, planKind: "byo", settingsHash: null, settingsStatus: null } as const;
  await expect(verifyHeartbeatReports(client(), config, byo, signal, now, undefined, omitted))
    .resolves.toMatchObject([{ result: { status: "failed", failureCode: "operator-mismatch" } }]);
  await expect(verifyHeartbeatReports(client(), config, heartbeat, signal, now, heartbeat.settingsHash!, omitted))
    .resolves.toMatchObject([{ result: { status: "verified", settingsHash: heartbeat.settingsHash } }]);
});

it("does not surface unsigned payload changes, other plans' grants or stale owner settings as verified", async () => {
  authorize();
  const tampered = { ...heartbeat, reports: [{ ...record, payloadBase64: btoa("{}") }] };
  await expect(verifyHeartbeatReports(client(), config, tampered, signal, now, heartbeat.settingsHash!, houseOperators)).resolves.toMatchObject([
    { result: { status: "failed", failureCode: "payload-hash-mismatch" } },
  ]);
  await expect(verifyHeartbeatReports(client(8n), config, heartbeat, signal, now, heartbeat.settingsHash!, houseOperators)).resolves.toMatchObject([
    { result: { status: "failed", failureCode: "operator-mismatch" } },
  ]);
  const otherHash: Hex = `0x${"ee".repeat(32)}`;
  await expect(verifyHeartbeatReports(client(), config, heartbeat, signal, now, otherHash, houseOperators)).resolves.toMatchObject([
    { result: { status: "failed", failureCode: "payload-invalid" } },
  ]);
  await expect(verifyHeartbeatReports(client(), config, { ...heartbeat, settingsHash: otherHash }, signal, now, heartbeat.settingsHash!, houseOperators))
    .resolves.toMatchObject([{ result: { status: "failed", failureCode: "payload-invalid" } }]);
});

it.each([false, true])("keeps hosted proof pending without owner settings (lookup throws: %s)", async (throws) => {
  const fetch = authorize();
  const lookup = vi.spyOn(currentSettings, "readCurrentFarmhandSettings");
  if (throws) lookup.mockRejectedValue(new Error("RPC unavailable"));
  else lookup.mockResolvedValue(null);
  const rpc = client();
  const result = await verifyHeartbeatReports(rpc, config, heartbeat, signal, now, undefined, houseOperators);
  expect(lookup).toHaveBeenCalledOnce();
  expect(result).toMatchObject([{ result: { status: "pending", verified: false } }]);
  expect(result[0].result).not.toHaveProperty("payload");
  expect(rpc.readContract).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([undefined, []] as const)("fails closed for a hosted plan without a house operator set %j", async (operators) => {
  const fetch = authorize();
  const rpc = client();
  await expect(verifyHeartbeatReports(rpc, config, heartbeat, signal, now, heartbeat.settingsHash!, operators))
    .resolves.toMatchObject([{ result: { status: "failed", verified: false, failureCode: "unavailable" } }]);
  expect(rpc.readContract).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([[0, 2000], [89999, 2000], [90000, 5000], [130000, 5000]])("polls at %i ms after hire at an interval of %i ms", (age, expected) => {
  expect(heartbeatPollInterval(1000, 1000 + age)).toBe(expected);
});

it("pauses hidden tabs and uses the normal interval without a confirmed hire", () => {
  expect(heartbeatPollInterval(1000, 1010, false)).toBe(false);
  expect(heartbeatPollInterval(undefined, 1010)).toBe(5000);
});
