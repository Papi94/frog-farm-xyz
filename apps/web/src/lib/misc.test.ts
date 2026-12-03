import { keccak256, maxUint256, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { defaultParams, stockTraderV1, validateParams, assertSupportedSchema } from "@/farmhands/schema";
import { scanRanges } from "./chainReads";
import { analyzeOwnerCall, encodeOwnerExecute, parseOwnerCalls } from "./ownerCall";

const VAULT: Address = "0x4444444444444444444444444444444444444444";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OTHER: Address = "0x1111111111111111111111111111111111111111";

describe("scanRanges", () => {
  it("chunks a bounded window ending at the latest block", () => {
    expect(scanRanges(1_000n, { maxScanBlocks: 250n, chunkBlocks: 100n })).toEqual([
      { fromBlock: 751n, toBlock: 850n },
      { fromBlock: 851n, toBlock: 950n },
      { fromBlock: 951n, toBlock: 1_000n },
    ]);
  });

  it("starts at the deploy block when it is inside the window", () => {
    expect(scanRanges(1_000n, { startBlock: 990n, maxScanBlocks: 250n, chunkBlocks: 100n })).toEqual([
      { fromBlock: 990n, toBlock: 1_000n },
    ]);
    expect(scanRanges(50n, { maxScanBlocks: 250n, chunkBlocks: 100n })).toEqual([{ fromBlock: 0n, toBlock: 50n }]);
  });
});

describe("owner calls", () => {
  const transfer =
    "0xa9059cbb0000000000000000000000001111111111111111111111111111111111111111000000000000000000000000000000000000000000000000000000000000000a";

  it("parses rows and encodes ownerExecute like cast", () => {
    const { calls, errors } = parseOwnerCalls([
      { target: USDC, value: "0", data: transfer },
      { target: OTHER.toLowerCase(), value: "5", data: "" },
    ]);
    expect(errors).toEqual([]);
    expect(calls[1]).toEqual({ target: OTHER, value: 5n, data: "0x" });
    expect(keccak256(encodeOwnerExecute(calls))).toBe(
      "0x31bb800734b1ece5d0295c0484dbf5c6d663ba77f50a72a412ffec12cfa3d8c5",
    );
  });

  it("rejects malformed rows", () => {
    const { errors } = parseOwnerCalls([
      { target: "0x0000000000000000000000000000000000000000", value: "1.5", data: "0xabc" },
      { target: USDC, value: "0", data: "0x1234" },
    ]);
    expect(errors).toEqual([
      "Call 1: target must be a non-zero address.",
      "Call 1: value must be a whole number of wei.",
      "Call 1: calldata must be 0x-prefixed hex bytes.",
      "Call 2: calldata shorter than a 4-byte selector.",
    ]);
  });

  it("flags transfers out, unlimited approvals, unknown selectors, and native value", () => {
    const t = analyzeOwnerCall({ target: USDC, value: 0n, data: transfer }, VAULT);
    expect(t.decoded).toBe(`ERC-20 transfer(to=${OTHER}, amount=10)`);
    expect(t.warnings).toEqual([`Transfers tokens out of the vault to ${OTHER}.`]);

    const approveData = `0x095ea7b3${OTHER.slice(2).toLowerCase().padStart(64, "0")}${maxUint256.toString(16)}` as const;
    const a = analyzeOwnerCall({ target: USDC, value: 0n, data: approveData }, VAULT);
    expect(a.warnings).toEqual(["Unlimited approval.", `Lets ${OTHER} spend the vault's tokens.`]);

    const u = analyzeOwnerCall({ target: OTHER, value: 10n ** 18n, data: "0xdeadbeef" }, VAULT);
    expect(u.selector).toBe("0xdeadbeef");
    expect(u.warnings).toEqual([
      "Sends 1 native tokens from the vault.",
      "Unknown selector: review the raw calldata and the target contract before signing.",
    ]);
  });
});

describe("Farmhand parameter schema", () => {
  const schema = stockTraderV1.schema;

  it("produces valid defaults", () => {
    const values = defaultParams(schema, { stableToken: USDC, stockToken: OTHER });
    expect(validateParams(schema, values)).toEqual({});
    expect(values.riskProfile).toBe("balanced");
  });

  it("rejects out-of-range, unknown, and malformed values", () => {
    const values = { ...defaultParams(schema, { stableToken: USDC, stockToken: "nope" }), maxTradeFractionPct: 0, extra: 1 };
    expect(validateParams(schema, values)).toEqual({
      extra: "Unknown parameter.",
      stockToken: "Has the wrong format.",
      maxTradeFractionPct: "Must be at least 1.",
    });
  });

  it("refuses schemas outside the supported subset", () => {
    expect(() => assertSupportedSchema({ ...schema, additionalProperties: true })).toThrow(/additionalProperties/);
    expect(() =>
      assertSupportedSchema({ ...schema, properties: { x: { type: "array", items: {} } } }),
    ).toThrow(/unsupported type/);
  });
});

describe("describeRevert", () => {
  it("names FrogVault, PriceFloor, and OpenZeppelin errors from revert data", async () => {
    const { BaseError, RawContractError, RpcRequestError, encodeErrorResult } = await import("viem");
    const { frogVaultAbi } = await import("@/abi");
    const { describeRevert } = await import("./revert");

    const stale = encodeErrorResult({ abi: frogVaultAbi, errorName: "StalePrice", args: [USDC] });
    const wrapped = new BaseError("call failed", { cause: new RawContractError({ data: stale }) });
    expect(describeRevert(wrapped)).toBe(`StalePrice(${USDC})`);

    const rpc = new RpcRequestError({ body: {}, url: "http://localhost", error: { code: 3, message: "execution reverted", data: "0xd6bda275" } });
    expect(describeRevert(new BaseError("call failed", { cause: rpc }))).toBe("FailedCall()");

    expect(describeRevert(new Error("plain"))).toBe("plain");
  });
});
