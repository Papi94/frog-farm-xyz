import { numberToHex, type Address, type Hex } from "viem";
import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_FINGERPRINT, fillFingerprint } from "./costbasis";
import { readFillsLedger } from "./indexer";
import { basisVerification, positionProgress } from "./progress";

const vault = "0x1111111111111111111111111111111111111111";
const stable = "0x2222222222222222222222222222222222222222";
const asset = "0x3333333333333333333333333333333333333333";
const hashes = ["0x" + "11".repeat(32), "0x" + "22".repeat(32), "0x" + "33".repeat(32)] as Hex[];
const config = { id: 296, indexerUrl: "https://indexer.example" };
const request = { vault, stable, asset, buyGrantId: 2n, sellGrantId: 10n, upPct: 10, sellSharePct: 100 } as const;
const signal = new AbortController().signal;
const status = { chainId: config.id, factory: vault, startBlock: 1, indexedBlock: 9, vaults: 1 };

function fill(grantId: string, tokenIn: Address, tokenOut: Address, amountIn: string, amountOut: string, block: number, txHash: Hex) {
  return { grantId, tokenIn, tokenOut, amountIn, amountOut, block, blockTime: 1000 + block, txHash, logIndex: 0 };
}

function wireLedger() {
  return {
    vault, grants: ["2", "10"], indexedBlock: 9, fromBlock: 2, count: 3, lastBlock: 7, nextOffset: null,
    fingerprint: fillFingerprint(hashes),
    byGrant: [
      { grantId: "2", count: 2, amountIn: "40000000", amountOut: "90000" },
      { grantId: "10", count: 1, amountIn: "45000", amountOut: "22000000" },
    ],
    fills: [
      fill("2", stable, asset, "20000000", "40000", 5, hashes[0]),
      fill("2", stable, asset, "20000000", "50000", 6, hashes[1]),
      fill("10", asset, stable, "45000", "22000000", 7, hashes[2]),
    ],
  };
}

function endpoint(body: unknown) {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(status)).mockResolvedValueOnce(Response.json(body));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

it("fetches the chain-scoped Go ledger, exposes its exact position and compares independent journal totals", async () => {
  const fetch = endpoint(wireLedger());
  const ledger = await readFillsLedger(config, vault, [10n, 2n], signal);
  expect(fetch.mock.calls.map(([url]) => `${url.pathname}${url.search}`)).toEqual([
    "/v1/status", `/v1/vaults/${vault}/fills?grants=2,10&limit=200&offset=0`,
  ]);
  expect(ledger).toMatchObject({ grants: ["2", "10"], count: 3, indexedBlock: 9n, lastBlock: 7n, fingerprint: fillFingerprint(hashes) });
  const prices = { assetE8: 4_888_888_888_889n, stableE8: 100_000_000n, assetDecimals: 8, stableDecimals: 6 };
  const progress = positionProgress(ledger!, request, prices);
  expect(progress.position).toMatchObject({ units: 45_000n, cost: 20_000_000n, realized: 2_000_000n, buysSinceSell: 0n });
  expect(progress.exit).toEqual({ open: true, start: 2, target: 90_000n, sold: 45_000n, remaining: 45_000n });
  expect(positionProgress(ledger!, { ...request, resetAt: 1007n }, prices).exit).toEqual(progress.exit);
  expect(positionProgress(ledger!, { ...request, resetAt: 1008n }, prices).exit).toMatchObject({ open: false });
  expect(progress.targetPct).toBe(1000n);
  expect(progress.atCurrentPrice).toMatchObject({
    source: "current-chainlink", label: "At current Chainlink price",
    basisE8: 2_000_000_000n, valueE8: 2_200_000_000n, upNowPct: 1000n, reached: true,
  });
  for (const key of ["basisE8", "valueE8", "upNowPct"]) expect(progress).not.toHaveProperty(key);
  expect(progress.fills.map(({ side, txHash }) => [side, txHash])).toEqual([["buy", hashes[0]], ["buy", hashes[1]], ["sell", hashes[2]]]);
  expect(positionProgress(ledger!, request).atCurrentPrice).toBeUndefined();

  const journal = { count: 3, fingerprint: fillFingerprint(hashes), in: { "2": "40000000", "10": "45000" }, out: { "2": "90000", "10": "22000000" } };
  expect(basisVerification(ledger!, journal)).toEqual({ status: "verified" });
  expect(basisVerification(ledger!, { ...journal, fingerprint: fillFingerprint(hashes.slice(1)) }))
    .toEqual({ status: "unverified", reason: "journal-mismatch" });
  expect(basisVerification(ledger!, { ...journal, out: { ...journal.out, "2": "89999" } }))
    .toEqual({ status: "unverified", reason: "journal-mismatch" });
  expect(basisVerification(ledger!)).toEqual({ status: "unverified", reason: "journal-unavailable" });
});

it("preserves raw amounts above the safe integer range", async () => {
  const wire = wireLedger();
  const amount = 1n << 100n;
  wire.fills[0].amountIn = amount.toString();
  wire.byGrant[0].amountIn = (amount + 20_000_000n).toString();
  endpoint(wire);
  const ledger = await readFillsLedger(config, vault, [2n, 10n], signal);
  expect(ledger?.fills[0].amountIn).toBe(amount);
  expect(ledger?.byGrant[0].amountIn).toBe(amount + 20_000_000n);
});

it.each([0, 2])("accepts the Go empty ledger shape with fromBlock %i and lastBlock 0", async (fromBlock) => {
  const wire = { ...wireLedger(), fromBlock, lastBlock: 0, count: 0, fills: [], fingerprint: EMPTY_FINGERPRINT,
    byGrant: wireLedger().byGrant.map(({ grantId }) => ({ grantId, count: 0, amountIn: "0", amountOut: "0" })) };
  endpoint(wire);
  const ledger = await readFillsLedger(config, vault, [2n, 10n], signal);
  expect(ledger).toMatchObject({ fromBlock: BigInt(fromBlock), lastBlock: 0n, count: 0, fingerprint: EMPTY_FINGERPRINT, fills: [] });
  expect(positionProgress(ledger!, request).position).toMatchObject({ units: 0n, cost: 0n });
  endpoint({ ...wire, lastBlock: 2 });
  await expect(readFillsLedger(config, vault, [2n, 10n], signal)).rejects.toThrow("inconsistent fills ledger");
});

it.each([false, true])("checks the complete ledger across two Go pages (changed totals: %j)", async (changed) => {
  const fills = Array.from({ length: 201 }, (_, i) => ({
    ...fill("2", stable, asset, "1", "2", 5, numberToHex(i + 1, { size: 32 })), logIndex: i,
  }));
  const ledger = {
    ...wireLedger(), count: fills.length, lastBlock: 5, fingerprint: fillFingerprint(fills.map(({ txHash }) => txHash)),
    byGrant: [{ grantId: "2", count: fills.length, amountIn: "201", amountOut: "402" },
      { grantId: "10", count: 0, amountIn: "0", amountOut: "0" }],
  };
  const fetch = endpoint({ ...ledger, fills: fills.slice(0, 200), nextOffset: 200 });
  fetch.mockResolvedValueOnce(Response.json({ ...ledger, indexedBlock: 10, fills: fills.slice(200),
    fingerprint: changed ? fillFingerprint(hashes) : ledger.fingerprint }));
  const result = readFillsLedger(config, vault, [2n, 10n], signal);

  if (changed) await expect(result).rejects.toThrow("fills ledger changed while it was loading");
  else await expect(result).resolves.toMatchObject({ count: 201, indexedBlock: 10n, fills: fills.map(({ txHash }) => ({ txHash })) });
  expect(fetch.mock.calls[2][0].search).toBe("?grants=2,10&limit=200&offset=200");
});

it.each([
  { count: 2 }, { nextOffset: 1 }, { fingerprint: fillFingerprint(hashes.slice(1)) }, { fills: wireLedger().fills.reverse() },
  { byGrant: [{ ...wireLedger().byGrant[0], amountIn: "40000001" }, wireLedger().byGrant[1]] },
])("rejects a ledger whose facts are inconsistent: %j", async (changes) => {
  endpoint({ ...wireLedger(), ...changes });
  await expect(readFillsLedger(config, vault, [2n, 10n], signal)).rejects.toThrow("inconsistent fills ledger");
});

it("handles a missing indexer or vault and rejects a wrong chain", async () => {
  await expect(readFillsLedger({ id: config.id }, vault, [2n, 10n], signal)).resolves.toBeUndefined();
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json({ error: "unknown-vault" }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ...status, chainId: 84532 }));
  vi.stubGlobal("fetch", fetch);
  await expect(readFillsLedger(config, vault, [2n, 10n], signal)).resolves.toBeUndefined();
  await expect(readFillsLedger(config, vault, [2n, 10n], signal)).rejects.toThrow("indexer serves chain 84532");
  expect(fetch).toHaveBeenCalledTimes(3);
});
