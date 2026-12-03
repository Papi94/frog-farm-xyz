import { describe, expect, it } from "vitest";
import {
  decodeV3Path,
  decodeV4PoolKey,
  encodeSingleHop,
  encodeTokenPair,
  encodeV3Path,
  encodeV4PoolKey,
  formatRoute,
  formatV3Path,
  hasHooks,
  inferRouteEncoding,
  isDynamicFee,
  routeHash,
  RouteError,
  V4_DYNAMIC_FEE_FLAG,
} from "./route";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NVDAC = "0xb20000000000000000000078ee7ce2fE4908108C";
const AAPLC = "0xb200000000000000000000C2e324d24d7eEcd1fb";

// Reference values from `abi.encodePacked(USDC, uint24(3000), NVDAC)` (as in BaseUniswapV3.fork.t.sol) and `cast keccak`.
const BUY_PATH = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913000bb8b20000000000000000000078ee7ce2fe4908108c";
const BUY_HASH = "0x4a29a25ebc74f875f8856c43ab1f7cf6f022c7fea822b95e11a632e373ff3817";
const SELL_PATH = "0xb20000000000000000000078ee7ce2fe4908108c000bb8833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const SELL_HASH = "0x635a84f3e80d343336b637f6d2192d9e4b25696039edbfe1744692f40cd6ae61";

describe("v3 route encoding", () => {
  it("matches abi.encodePacked for a single hop", () => {
    expect(encodeSingleHop(USDC, 3000, NVDAC)).toBe(BUY_PATH);
    expect(encodeSingleHop(NVDAC, 3000, USDC)).toBe(SELL_PATH);
  });

  it("hashes routes like the vault's keccak256(route)", () => {
    expect(routeHash(BUY_PATH)).toBe(BUY_HASH);
    expect(routeHash(SELL_PATH)).toBe(SELL_HASH);
  });

  it("is case-insensitive for input addresses", () => {
    expect(encodeSingleHop(USDC.toLowerCase(), 3000, NVDAC.toUpperCase().replace("0X", "0x"))).toBe(BUY_PATH);
  });

  it("encodes and decodes multi-hop paths", () => {
    const path = encodeV3Path([NVDAC, USDC, AAPLC], [3000, 500]);
    expect(path.length).toBe(2 + 2 * (20 + 3 + 20 + 3 + 20));
    expect(decodeV3Path(path)).toEqual({ tokens: [NVDAC, USDC, AAPLC], fees: [3000, 500] });
  });

  it("formats a path with labels", () => {
    const labels: Record<string, string> = { [USDC]: "USDC", [NVDAC]: "NVDAc" };
    expect(formatV3Path(BUY_PATH, (t) => labels[t] ?? t)).toBe("USDC | 3000 | NVDAc");
  });

  it("rejects malformed input", () => {
    expect(() => encodeV3Path([USDC], [])).toThrow(RouteError);
    expect(() => encodeV3Path([USDC, NVDAC], [])).toThrow(/one fee per hop/);
    expect(() => encodeV3Path([USDC, NVDAC], [1 << 24])).toThrow(/uint24/);
    expect(() => encodeV3Path([USDC, NVDAC], [30.5])).toThrow(/uint24/);
    expect(() => encodeV3Path([USDC, "0x1234"], [3000])).toThrow(/not an address/);
    expect(() => encodeV3Path([USDC, USDC], [3000])).toThrow(/itself/);
    expect(() => decodeV3Path("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913000bb8")).toThrow(/length/);
  });
});

// keccak256(abi.encode(PoolKey)) is the v4 PoolId. These are NVDA_POOL_ID and GOOGL_POOL_ID from
// contracts/test/fork/BaseUniswapV4.fork.t.sol, also reproduced with
// `cast keccak $(cast abi-encode "f(address,address,uint24,int24,address)" ...)`.
const GOOGLC = "0xb2000000000000000000002D0BA3164cc74f58B7";
const HOOK = "0x81f989dcB1677ccEa3A4f822aa871c08bD2400C4";
const ZERO = "0x0000000000000000000000000000000000000000";
const NVDA_KEY = { currency0: USDC, currency1: NVDAC, fee: V4_DYNAMIC_FEE_FLAG, tickSpacing: 10, hooks: HOOK } as const;
const NVDA_POOL_ID = "0xc8c52ec416fe9d3b6e70a2e4ccde7cece3b8318d109a1aa1bbc7e0980c4fe985";
const GOOGL_POOL_ID = "0x754ba50414cea4f6fd3124c909cd15dfb6ae0ea6f392167ef3ccca0b7dc43ebf";

describe("v4 PoolKey and token-pair routes", () => {
  it("hashes abi.encode(PoolKey) to the pool id", () => {
    const route = encodeV4PoolKey(NVDA_KEY);
    expect(route.length).toBe(2 + 2 * 160);
    expect(routeHash(route)).toBe(NVDA_POOL_ID);
    expect(routeHash(encodeV4PoolKey({ currency0: USDC, currency1: GOOGLC, fee: 2500, tickSpacing: 25, hooks: ZERO }))).toBe(
      GOOGL_POOL_ID,
    );
    expect(decodeV4PoolKey(route)).toEqual(NVDA_KEY);
    expect(isDynamicFee(NVDA_KEY)).toBe(true);
    expect(hasHooks(NVDA_KEY)).toBe(true);
    expect(hasHooks({ hooks: ZERO })).toBe(false);
  });

  it("rejects keys the adapter would reject", () => {
    expect(() => encodeV4PoolKey({ ...NVDA_KEY, currency0: NVDAC, currency1: USDC })).toThrow(/sorted/);
    expect(() => encodeV4PoolKey({ ...NVDA_KEY, currency0: ZERO })).toThrow(/native/);
    expect(() => encodeV4PoolKey({ ...NVDA_KEY, tickSpacing: 0 })).toThrow(/tickSpacing/);
    expect(() => decodeV4PoolKey(BUY_PATH)).toThrow(/160 bytes/);
  });

  it("encodes OracleSwapAdapter routes as abi.encodePacked(tokenIn, tokenOut)", () => {
    // cast keccak $(cast concat-hex $USDC $NVDAC)
    expect(routeHash(encodeTokenPair(USDC, NVDAC))).toBe("0x4b88eb6746a9f4a0604b3f7a5b9d390f3c0c25b9aeacfefce7fba28e7a8f9e4b");
    expect(() => encodeTokenPair(USDC, USDC)).toThrow(/itself/);
  });

  it("formats each encoding and infers it from the length", () => {
    const labels: Record<string, string> = { [USDC]: "USDC", [NVDAC]: "NVDAc" };
    const label = (t: string) => labels[t] ?? t;
    expect(inferRouteEncoding(BUY_PATH)).toBe("uniswap-v3-path");
    expect(formatRoute(BUY_PATH, label)).toBe("v3 path USDC | 3000 | NVDAc");
    expect(formatRoute(encodeTokenPair(NVDAC, USDC), label)).toBe("pair NVDAc -> USDC");
    expect(formatRoute(encodeV4PoolKey(NVDA_KEY), label)).toBe(
      `v4 PoolKey USDC/NVDAc, fee dynamic (hook-set), tickSpacing 10, hooks ${HOOK}`,
    );
  });
});
