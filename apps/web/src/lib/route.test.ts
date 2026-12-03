import { describe, expect, it } from "vitest";
import { decodeV3Path, encodeSingleHop, encodeV3Path, formatV3Path, routeHash, RouteError } from "./route";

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
