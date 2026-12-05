import { concatHex, keccak256, stringToBytes, zeroHash, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import { getChainConfig } from "@/config/chains";
import { PROXY_SLOTS, runAdapterChecks } from "./adapterChecks";
import { ADAPTER_ENABLE_KIND, reviewAdapterProposal } from "./byo/adapterProposal";
import { decodeFragment, encodeFragmentBytes } from "./byo/bundle";
import { stateHash } from "./byo/stateHash";
import { byoTypedData } from "./byo/verify";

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
const config = getChainConfig(CHAIN)!;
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

describe("reviewAdapterProposal for a manifest adapter", () => {
  const now = 1_800_000_000n;
  const operator = privateKeyToAccount(keccak256(stringToBytes("frog-farm manifest test operator")));
  const owner = privateKeyToAccount(keccak256(stringToBytes("frog-farm manifest test owner")));
  const VAULT = "0x00000000000000000000000000000000000ba017" as Address;
  const [tokenA, tokenB] = config.tokens;

  async function request(codehash: Hex) {
    const payload = new TextEncoder().encode(JSON.stringify({
      schemaVersion: "1", kind: ADAPTER_ENABLE_KIND, chainId: CHAIN, vault: VAULT, adapter: REVIEWED, codehash,
      sourceUrl: `https://repo.sourcify.dev/contracts/full_match/${CHAIN}/${REVIEWED}/`, routeEncoding: "uniswap-v3-path",
      pairs: [{ tokenIn: tokenA!.address, tokenOut: tokenB!.address }], purpose: "Use the reviewed Uniswap adapter",
    }));
    const message = {
      vault: VAULT, operator: operator.address.toLowerCase() as Address, proposer: operator.address.toLowerCase() as Address,
      nonce: 1n, issuedAt: now - 60n, expiresAt: now + 3600n, kind: ADAPTER_ENABLE_KIND, payloadHash: keccak256(payload),
      playbookHash: zeroHash, basedOnBlock: 90n,
      stateHash: stateHash({ grants: [], tokens: [], adapters: [{ adapter: REVIEWED, enabled: false }] }),
    };
    const signature = await operator.signTypedData(byoTypedData("AgentProposal", CHAIN, message) as Parameters<typeof operator.signTypedData>[0]);
    const wire = {
      schemaVersion: "1", chainId: CHAIN,
      proposal: Object.fromEntries(Object.entries(message).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
      payloadBase64: btoa(String.fromCharCode(...payload)), signature,
    };
    return decodeFragment(encodeFragmentBytes(new TextEncoder().encode(JSON.stringify(wire))));
  }

  function chainClient(code: Hex) {
    return {
      getChainId: async () => CHAIN,
      getBlock: async () => ({ number: 100n, timestamp: now }),
      getCode: async ({ address }: { address: Address }) =>
        address.toLowerCase() === REVIEWED ? code : address.toLowerCase() === VAULT ? ("0x6000" as Hex) : undefined,
      getStorageAt: async () => ZERO,
      call: async () => ({ data: "0x" as Hex }),
      readContract: async ({ functionName }: { functionName: string }) => {
        switch (functionName) {
          case "isVault": return true;
          case "owner": return owner.address;
          case "isAdapterEnabled": return false;
          case "nextGrantId": return 1n;
          case "getToken": return { allowed: true, oracleCheckDisabled: false, feed: zeroHash.slice(0, 42), maxSpreadBps: 50, maxStaleness: 3600 };
          default: throw new Error(`unexpected read ${functionName}`);
        }
      },
    };
  }

  async function review(code: Hex) {
    return reviewAdapterProposal(await request(keccak256(code)), {
      client: chainClient(code) as never, chainId: CHAIN, vault: VAULT, account: owner.address, now, fetchImpl: unverified,
    });
  }

  it("returns Reviewed, with a sign-ready transaction, when the live code equals the manifest pin", async () => {
    const result = await review(PINNED_CODE);
    if (result.status !== "review") throw new Error(result.code);
    expect(result.report.tier).toBe("reviewed");
    expect(result.mainnetSuppressed).toBe(false);
    expect(result.transaction).toBeDefined();
  });

  it("returns the checks-based tier when the live code differs from the pin", async () => {
    const result = await review(OTHER_CODE);
    if (result.status !== "review") throw new Error(result.code);
    expect(result.report.tier).toBe("blocked");
    expect(result.transaction).toBeUndefined();
  });
});
