import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { zeroAddress, type Address } from "viem";
import vectors from "../../../../../schemas/farmhands/sender-vectors.json";
import { settingsOwnerMatcher } from "./sender";

const signal = new AbortController().signal;
const sender: Address = "0x0000000000000000000000000000000000b2cca9";
const owner: Address = "0x53aa6424fbdc2ab89a00a39fbdbedacb6dcb92c9";
const account = "0.0.11717801";

afterEach(() => vi.unstubAllGlobals());

it("keeps all 14 shared sender vectors byte-identical to the Go fixture", () => {
  const bytes = readFileSync(new URL("../../../../../schemas/farmhands/sender-vectors.json", import.meta.url));
  expect(createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"))
    .toBe("e6442052c94e94b3cb4f6d2c5b747505c5419b56");
  expect(vectors.cases).toHaveLength(14);
});

it.each(vectors.cases)("matches Go: $name", async ({ chainId, from, owner, mirror, expect: verdict }) => {
  const fetch = vi.fn().mockImplementation(async () => {
    if (!mirror) throw new Error("Unexpected mirror lookup");
    return Response.json(mirror.body, { status: mirror.status });
  });
  vi.stubGlobal("fetch", fetch);
  const { match } = settingsOwnerMatcher({ id: chainId }, signal);

  await expect(match(from as Address, owner as Address)).resolves.toBe(verdict);
  if (!mirror) {
    expect(fetch).not.toHaveBeenCalled();
    return;
  }
  const origin = chainId === 295 ? "https://mainnet-public.mirrornode.hedera.com" : "https://testnet.mirrornode.hedera.com";
  const accountNumber = BigInt(`0x${from.slice(26)}`);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL(`${origin}/api/v1/accounts/0.0.${accountNumber}`),
    expect.objectContaining({ method: "GET", redirect: "manual" }));
});

it.each([
  ["non-200 success", 201, JSON.stringify({ account, evm_address: owner })],
  ["redirect", 302, JSON.stringify({ account, evm_address: owner })],
  ["non-retry client error", 400, JSON.stringify({ account, evm_address: owner })],
  ["missing account", 200, JSON.stringify({ evm_address: owner })],
  ["malformed alias", 200, JSON.stringify({ account, evm_address: `${owner}\n` })],
  ["malformed JSON", 200, "{"],
  ["oversized JSON", 200, JSON.stringify({ account, evm_address: owner, padding: "x".repeat(256 * 1024) })],
])("returns not-owner for %s", async (_label, status, body) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status })));
  const { match } = settingsOwnerMatcher({ id: 296 }, signal);

  await expect(match(sender, owner)).resolves.toBe("not-owner");
});

it("does not resolve the zero account number", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);

  await expect(settingsOwnerMatcher({ id: 296 }, signal).match(zeroAddress, owner)).resolves.toBe("not-owner");
  expect(fetch).not.toHaveBeenCalled();
});

it("retries transport errors and timeouts, then caches a successful alias by mirror and account", async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError("Network unavailable"))
    .mockRejectedValueOnce(new DOMException("Connection timed out", "TimeoutError"))
    .mockResolvedValueOnce(Response.json({ account, evm_address: owner }));
  vi.stubGlobal("fetch", fetch);
  const cache = new Map<string, Address>();
  const config = { id: 296, mirrorUrl: "https://mirror.example" };
  const { match } = settingsOwnerMatcher(config, signal, cache);

  await expect(match(sender, owner)).resolves.toBe("retry");
  await expect(match(sender, owner)).resolves.toBe("retry");
  await expect(match(sender, owner)).resolves.toBe("owner");
  await expect(settingsOwnerMatcher(config, signal, cache).match(sender, owner)).resolves.toBe("owner");
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls[0][0]).toEqual(new URL(`https://mirror.example/api/v1/accounts/${account}`));
});
