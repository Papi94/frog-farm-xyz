import { concatHex, keccak256, toFunctionSelector, type Address, type Hex } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  adapterTier,
  checkCode,
  checkOwnerFunctions,
  checkProxy,
  checkSource,
  checkSwapSelector,
  checkTradeTest,
  forwardingStub,
  inSignedManifest,
  lookupSourcify,
  PROXY_SLOTS,
  runAdapterChecks,
  scanOpcodes,
  stripMetadata,
  SWAP_SELECTOR,
  unreviewedAllowed,
  type AdapterCheck,
} from "./adapterChecks";
import realAdapter from "./adapterChecks.fixture.json";

const ADAPTER = "0x00000000000000000000000000000000000ada97" as Address;
const ZERO_WORD = `0x${"00".repeat(32)}` as Hex;
const NO_SLOTS = { implementation: ZERO_WORD, admin: ZERO_WORD, beacon: ZERO_WORD, proxiable: ZERO_WORD };
const OWNER_SELECTOR = toFunctionSelector("owner()");

/** Solidity-shaped dispatcher: PUSH1 0 CALLDATALOAD PUSH1 e0 SHR, then DUP1 PUSH4 <selector> EQ PUSH2 <dest> JUMPI per function. */
function dispatcher(...selectors: Hex[]): Hex {
  return concatHex([
    "0x60003560e01c",
    ...selectors.map((selector) => concatHex(["0x8063", selector, "0x14610100", "0x57"])),
    "0x5f80fd",
  ]);
}

/** CBOR metadata like solc's, with a hash whose bytes include 0xff and 0xf4 so stripping matters. */
const METADATA_BODY = concatHex([
  "0xa264697066735822", "0x1220", `0x${"fff4f2".repeat(10)}ff00` as Hex, "0x64736f6c6343", "0x00081c",
]);
const METADATA = concatHex([METADATA_BODY, `0x${((METADATA_BODY.length - 2) / 2).toString(16).padStart(4, "0")}` as Hex]);

/** PUSH2 0xfff4, PUSH32 of 0xff bytes and PUSH1 0xf2: opcode-looking bytes inside PUSH data. */
const PUSH_DATA_WITH_FORBIDDEN_BYTES = concatHex(["0x61fff4", `0x7f${"ff".repeat(32)}`, "0x60f2", "0x5050"]);

function adapterCode(...extra: Hex[]): Hex {
  return concatHex([dispatcher(SWAP_SELECTOR), "0x5b", PUSH_DATA_WITH_FORBIDDEN_BYTES, ...extra, "0x00fe", METADATA]);
}

const CLEAN = adapterCode();
const MINIMAL_PROXY = concatHex(["0x363d3d373d3d3d363d73", ADAPTER, "0x5af43d82803e903d91602b57fd5bf3"]);

function statuses(checks: AdapterCheck[]) {
  return Object.fromEntries(checks.map((check) => [check.id, check.status]));
}

describe("bytecode scan", () => {
  it("skips PUSH data, so 0xff, 0xf4 and 0xf2 inside constants are not opcodes", () => {
    expect(scanOpcodes(CLEAN).forbidden).toEqual([]);
    expect(checkProxy(CLEAN, NO_SLOTS).status).toBe("pass");
  });

  it("strips CBOR metadata, whose hash bytes would otherwise read as SELFDESTRUCT", () => {
    const bytes = Uint8Array.from(Buffer.from(CLEAN.slice(2), "hex"));
    expect(stripMetadata(bytes).length).toBe(bytes.length - (METADATA.length - 2) / 2);
    const withoutStripping = concatHex([dispatcher(SWAP_SELECTOR), METADATA_BODY]);
    expect(scanOpcodes(withoutStripping).forbidden.length).toBeGreaterThan(0);
  });

  it("finds DELEGATECALL, CALLCODE and SELFDESTRUCT outside PUSH data", () => {
    const delegate = checkProxy(adapterCode("0xf4"), NO_SLOTS);
    expect(delegate.status).toBe("fail");
    expect(delegate.reason).toContain("DELEGATECALL");
    const selfdestruct = checkProxy(adapterCode("0xff"), NO_SLOTS);
    expect(selfdestruct.status).toBe("fail");
    expect(selfdestruct.reason).toContain("SELFDESTRUCT");
    const callcode = checkProxy(adapterCode("0xf2"), NO_SLOTS);
    expect(callcode.status).toBe("fail");
    expect(callcode.reason).toContain("CALLCODE");
  });

  it("does not crash on a PUSH that runs past the end of the code", () => {
    expect(scanOpcodes("0x7fffff").forbidden).toEqual([]);
  });

  it("reads dispatcher selectors, including ones pushed in fewer than 4 bytes", () => {
    expect(scanOpcodes(CLEAN).selectors.has(SWAP_SELECTOR)).toBe(true);
    // 0x0000abcd pushed as PUSH2 then compared with EQ.
    expect(scanOpcodes("0x8061abcd14").selectors.has("0x0000abcd")).toBe(true);
    // PUSH4 <sel> DUP2 EQ, as via-IR code sometimes orders it.
    expect(scanOpcodes(concatHex(["0x63", SWAP_SELECTOR, "0x8114"])).selectors.has(SWAP_SELECTOR)).toBe(true);
  });

  it("passes the deployed UniswapV3Adapter's real runtime code on checks c, d and e", () => {
    const code = realAdapter.code as Hex;
    expect(checkProxy(code, NO_SLOTS).status).toBe("pass");
    expect(checkOwnerFunctions(code).status).toBe("pass");
    expect(checkSwapSelector(code).status).toBe("pass");
  });
});

describe("check a: code and codehash", () => {
  it("passes when keccak256 of the runtime code equals the proposed codehash", () => {
    expect(checkCode(CLEAN, keccak256(CLEAN)).status).toBe("pass");
  });
  it("fails on a codehash mismatch", () => {
    const check = checkCode(CLEAN, keccak256(adapterCode("0x00")));
    expect(check.status).toBe("fail");
    expect(check.reason).toBe("The code at this address does not match the codehash your agent sent.");
  });
  it("fails when there is no code", () => {
    expect(checkCode("0x", keccak256(CLEAN)).status).toBe("fail");
    expect(checkCode(undefined, keccak256(CLEAN)).status).toBe("fail");
  });
});

describe("check b: Sourcify", () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("maps exact_match to full, match to partial and 404 to none", async () => {
    const full = vi.fn(async () => json(200, { match: "exact_match", runtimeMatch: "exact_match", chainId: "84532", address: ADAPTER, abi: [] }));
    expect((await lookupSourcify(84532, ADAPTER, { fetchImpl: full })).status).toBe("full");
    expect(full).toHaveBeenCalledWith(`https://sourcify.dev/server/v2/contract/84532/${ADAPTER}?fields=abi`, expect.objectContaining({ credentials: "omit" }));
    const partial = async () => json(200, { match: "match", chainId: "84532", address: ADAPTER });
    expect((await lookupSourcify(84532, ADAPTER, { fetchImpl: partial })).status).toBe("partial");
    expect((await lookupSourcify(84532, ADAPTER, { fetchImpl: async () => json(404, {}) })).status).toBe("none");
  });

  it("never passes on an outage or a reply for another address", async () => {
    expect((await lookupSourcify(84532, ADAPTER, { fetchImpl: async () => json(500, {}) })).status).toBe("unavailable");
    expect((await lookupSourcify(84532, ADAPTER, { fetchImpl: async () => { throw new TypeError("offline"); } })).status).toBe("unavailable");
    const other = async () => json(200, { match: "exact_match", address: "0x0000000000000000000000000000000000000001" });
    expect((await lookupSourcify(84532, ADAPTER, { fetchImpl: other })).status).toBe("unavailable");
  });

  it("links to the Sourcify repository on a pass and reports not-run when unreachable", () => {
    const pass = checkSource({ status: "full" }, 84532, ADAPTER);
    expect(pass.status).toBe("pass");
    expect(pass.link).toBe(`https://repo.sourcify.dev/84532/${ADAPTER}`);
    expect(checkSource({ status: "none" }, 84532, ADAPTER).status).toBe("fail");
    expect(checkSource({ status: "unavailable" }, 84532, ADAPTER).status).toBe("not-run");
  });
});

describe("check c: proxies", () => {
  it("fails an EIP-1167 minimal proxy", () => {
    expect(forwardingStub(MINIMAL_PROXY)).toBe("eip-1167");
    const check = checkProxy(MINIMAL_PROXY, NO_SLOTS);
    expect(check.status).toBe("fail");
    expect(check.reason).toContain("EIP-1167");
  });

  it("fails any non-empty EIP-1967 or EIP-1822 slot", () => {
    for (const slot of Object.keys(PROXY_SLOTS) as (keyof typeof PROXY_SLOTS)[]) {
      const check = checkProxy(CLEAN, { ...NO_SLOTS, [slot]: `0x${"00".repeat(12)}${"11".repeat(20)}` });
      expect(check.status, slot).toBe("fail");
    }
  });

  it("is not-run, never a pass, when the slots could not be read", () => {
    expect(checkProxy(CLEAN, undefined).status).toBe("not-run");
  });
});

describe("check d: owner controls, a heuristic", () => {
  it("fails on owner() in the dispatcher and is labelled a heuristic", () => {
    const check = checkOwnerFunctions(concatHex([dispatcher(SWAP_SELECTOR, OWNER_SELECTOR), "0x00"]));
    expect(check.status).toBe("fail");
    expect(check.heuristic).toBe(true);
    expect(check.reason).toContain("owner");
  });

  it("fails on transferOwnership, upgradeTo and pause selectors", () => {
    for (const signature of ["transferOwnership(address)", "upgradeToAndCall(address,bytes)", "pause()"]) {
      expect(checkOwnerFunctions(dispatcher(SWAP_SELECTOR, toFunctionSelector(signature))).status, signature).toBe("fail");
    }
  });

  it("fails on any set* function in the verified ABI", () => {
    const abi = [{ type: "function", name: "setFeeRecipient", inputs: [] }, { type: "function", name: "settle", inputs: [] }];
    const check = checkOwnerFunctions(CLEAN, abi);
    expect(check.status).toBe("fail");
    expect(check.reason).toContain("setFeeRecipient");
    expect(check.reason).not.toContain("settle");
  });
});

describe("check e: swap selector", () => {
  it("passes with the exact ISwapAdapter.swap selector and fails without it", () => {
    expect(checkSwapSelector(CLEAN).status).toBe("pass");
    const wrongSwap = toFunctionSelector("swap(address,address,uint256,uint256,address)");
    const check = checkSwapSelector(concatHex([dispatcher(wrongSwap), "0x00"]));
    expect(check.status).toBe("fail");
    expect(check.reason).toBe("It does not have the exact ISwapAdapter swap function.");
  });
});

describe("check f and tiers", () => {
  it("never fakes the trade test", () => {
    expect(checkTradeTest(84532).status).toBe("not-run");
    expect(checkTradeTest(296).status).toBe("not-run");
  });

  const pass = (id: AdapterCheck["id"]): AdapterCheck => ({ id, label: id, status: "pass", reason: "" });
  const all = (["code", "source", "proxy", "owner-functions", "swap-selector"] as const).map(pass);

  it("derives the tier from the checks", () => {
    expect(adapterTier([...all, checkTradeTest(84532)], false)).toBe("checks-passed");
    expect(adapterTier([...all.slice(0, 4), { ...pass("swap-selector"), status: "fail" }], false)).toBe("blocked");
    expect(adapterTier([...all.slice(0, 1), { ...pass("source"), status: "not-run" }, ...all.slice(2)], false)).toBe("incomplete");
    // A reviewed adapter only needs its code to match; Frog Farm reviewed the rest by hand.
    expect(adapterTier([pass("code"), { ...pass("owner-functions"), status: "fail" }], true)).toBe("reviewed");
    expect(adapterTier([{ ...pass("code"), status: "fail" }], true)).toBe("blocked");
  });

  it("reads the signed manifest and keeps unreviewed adapters off mainnets", () => {
    expect(inSignedManifest(84532, "0x9a65dcb03d3e1fbf2d4608f35fb126d8d98171e1")).toBe(true);
    expect(inSignedManifest(84532, ADAPTER)).toBe(false);
    expect(unreviewedAllowed(84532, true)).toBe(true);
    expect(unreviewedAllowed(296, true)).toBe(true);
    expect(unreviewedAllowed(8453, true)).toBe(false);
    expect(unreviewedAllowed(295, true)).toBe(false);
    expect(unreviewedAllowed(84532, false)).toBe(false);
  });
});

describe("runAdapterChecks", () => {
  function client(code: Hex, slots: Partial<Record<Hex, Hex>> = {}) {
    return {
      getCode: vi.fn(async () => code),
      getStorageAt: vi.fn(async ({ slot }: { slot: Hex }) => slots[slot] ?? ZERO_WORD),
    };
  }
  const sourcifyFull = async () => new Response(JSON.stringify({ match: "exact_match", address: ADAPTER, chainId: "84532", abi: [] }), { status: 200 });

  it("returns checks a to f and the checks-passed tier for a clean unreviewed adapter", async () => {
    const report = await runAdapterChecks({ client: client(CLEAN), chainId: 84532, adapter: ADAPTER, codehash: keccak256(CLEAN), fetchImpl: sourcifyFull });
    expect(statuses(report.checks)).toEqual({
      code: "pass", source: "pass", proxy: "pass", "owner-functions": "pass", "swap-selector": "pass", "trade-test": "not-run",
    });
    expect(report.tier).toBe("checks-passed");
    expect(report.liveCodehash).toBe(keccak256(CLEAN));
  });

  it("blocks a proxy, a codehash mismatch and a missing selector", async () => {
    const proxy = await runAdapterChecks({
      client: client(CLEAN, { [PROXY_SLOTS.implementation]: `0x${"00".repeat(12)}${"22".repeat(20)}` }),
      chainId: 84532, adapter: ADAPTER, codehash: keccak256(CLEAN), fetchImpl: sourcifyFull,
    });
    expect(proxy.tier).toBe("blocked");
    const mismatch = await runAdapterChecks({ client: client(CLEAN), chainId: 84532, adapter: ADAPTER, codehash: keccak256("0x00"), fetchImpl: sourcifyFull });
    expect(statuses(mismatch.checks).code).toBe("fail");
    expect(mismatch.tier).toBe("blocked");
    const noSwap = concatHex([dispatcher(OWNER_SELECTOR), "0x00"]);
    const missing = await runAdapterChecks({ client: client(noSwap), chainId: 84532, adapter: ADAPTER, codehash: keccak256(noSwap), fetchImpl: sourcifyFull });
    expect(statuses(missing.checks)["swap-selector"]).toBe("fail");
    expect(missing.tier).toBe("blocked");
  });

  it("is incomplete, not passed, when Sourcify cannot be reached", async () => {
    const report = await runAdapterChecks({
      client: client(CLEAN), chainId: 84532, adapter: ADAPTER, codehash: keccak256(CLEAN),
      fetchImpl: async () => { throw new TypeError("offline"); },
    });
    expect(report.tier).toBe("incomplete");
  });
});
