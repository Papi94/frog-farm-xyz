import { concatHex, keccak256, zeroHash, type Address, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import { PROXY_SLOTS, runAdapterChecks } from "./adapterChecks";

/**
 * Reviewed by Frog Farm comes only from a codehash pinned in the signed manifest. The shipped manifest pins none yet,
 * so this file mocks a copy whose Base Sepolia UniswapV3Adapter entry pins PINNED_CODE's hash.
 */
const PINNED_CODE = "0x60003560e01c8063b69cbf9f14610100575f80fd00fe" as Hex;
vi.mock("../../public/agents/v1/manifest.json", async (importOriginal) => {
  const { keccak256: hash } = await import("viem");
  const original = (await importOriginal<{ default: { chains: Record<string, { adapters?: Record<string, unknown>[] }> } }>()).default;
  const copy = structuredClone(original);
  copy.chains["84532"]!.adapters![0]!.codehash = hash("0x60003560e01c8063b69cbf9f14610100575f80fd00fe");
  return { default: copy };
});

const CHAIN = 84532;
const REVIEWED = "0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1" as Address;
const OTHER_CODE = concatHex([PINNED_CODE, "0x00"]);
const ZERO = zeroHash;
const unverified = async () => new Response(JSON.stringify({ match: null, chainId: "84532", address: REVIEWED }), { status: 200 });
const verified = async () => new Response(JSON.stringify({ match: "exact_match", chainId: "84532", address: REVIEWED }), { status: 200 });

function client(code: Hex, slots: Partial<Record<Hex, Hex>> = {}) {
  return { getCode: async () => code, getStorageAt: async ({ slot }: { slot: Hex }) => slots[slot] ?? ZERO };
}

describe("Reviewed tier from a pinned manifest codehash", () => {
  it("awards Reviewed when the live code equals the pin and the proxy gate passes, even with no verified source", async () => {
    const report = await runAdapterChecks({ client: client(PINNED_CODE), chainId: CHAIN, adapter: REVIEWED, codehash: keccak256(PINNED_CODE), fetchImpl: unverified });
    expect(report.manifestCodehash).toBe(keccak256(PINNED_CODE));
    expect(report.tier).toBe("reviewed");
  });

  it("falls back to the checks when the live code differs from the pin", async () => {
    const passing = await runAdapterChecks({ client: client(OTHER_CODE), chainId: CHAIN, adapter: REVIEWED, codehash: keccak256(OTHER_CODE), fetchImpl: verified });
    expect(passing.tier).toBe("checks-passed");
    const failing = await runAdapterChecks({ client: client(OTHER_CODE), chainId: CHAIN, adapter: REVIEWED, codehash: keccak256(OTHER_CODE), fetchImpl: unverified });
    expect(failing.tier).toBe("blocked");
  });

  it("never awards Reviewed when the pinned code sits behind a proxy slot", async () => {
    const report = await runAdapterChecks({
      client: client(PINNED_CODE, { [PROXY_SLOTS.implementation]: `0x${"00".repeat(12)}${"33".repeat(20)}` }),
      chainId: CHAIN, adapter: REVIEWED, codehash: keccak256(PINNED_CODE), fetchImpl: unverified,
    });
    expect(report.tier).toBe("blocked");
  });
});
