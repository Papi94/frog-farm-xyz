import { readFileSync } from "node:fs";
import { decodeFunctionData, encodeErrorResult, encodeFunctionResult, getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { frogVaultAbi, guardedUniswapV3AdapterAbi } from "@/abi";
import {
  DEFAULT_GUARD_CONFIG,
  GUARD_BOUNDS,
  readGuardProfile,
  readGuardSettings,
  readTwapQuote,
  resetGuardConfigTx,
  setGuardConfigTx,
  setGuardConfigVaultCall,
  validateGuardConfig,
  type GuardConfig,
} from "./guardSettings";
import { decodeRevert, formatRevert } from "./revert";

const adapter = getAddress("0x00000000000000000000000000000000000000a1");
const vault = getAddress("0x00000000000000000000000000000000000000b2");
const pool = getAddress("0x00000000000000000000000000000000000000c3");

const source = readFileSync(new URL("../../../../contracts/src/adapters/GuardedUniswapV3Adapter.sol", import.meta.url), "utf8");
function solidityConstant(name: string): number {
  const match = new RegExp(`constant ${name} = ([0-9_]+);`).exec(source);
  if (!match) throw new Error(`constant ${name} not found`);
  return Number(match[1].replaceAll("_", ""));
}

describe("guard settings constants", () => {
  it("match the adapter's defaults and hard bounds", () => {
    expect(DEFAULT_GUARD_CONFIG).toEqual({
      twapCheckDisabled: false,
      oracleCheckDisabled: false,
      maxSpotTwapDeviationBps: solidityConstant("DEFAULT_MAX_SPOT_TWAP_DEVIATION_BPS"),
      maxSpotOracleDeviationBps: solidityConstant("DEFAULT_MAX_SPOT_ORACLE_DEVIATION_BPS"),
      maxSlippageBps: solidityConstant("DEFAULT_MAX_SLIPPAGE_BPS"),
      twapWindow: solidityConstant("DEFAULT_TWAP_WINDOW"),
    });
    expect(GUARD_BOUNDS).toEqual({
      maxSpotTwapDeviationBps: { min: solidityConstant("MIN_DEVIATION_BPS"), max: solidityConstant("MAX_SPOT_TWAP_DEVIATION_BPS") },
      maxSpotOracleDeviationBps: { min: solidityConstant("MIN_DEVIATION_BPS"), max: solidityConstant("MAX_SPOT_ORACLE_DEVIATION_BPS") },
      maxSlippageBps: { min: solidityConstant("MIN_SLIPPAGE_BPS"), max: solidityConstant("MAX_SLIPPAGE_BPS") },
      twapWindow: { min: solidityConstant("MIN_TWAP_WINDOW"), max: solidityConstant("MAX_TWAP_WINDOW") },
    });
  });

  it("validates every field against its bounds", () => {
    expect(validateGuardConfig(DEFAULT_GUARD_CONFIG)).toEqual({});
    const bad: GuardConfig = { ...DEFAULT_GUARD_CONFIG, maxSlippageBps: 501, twapWindow: 119, maxSpotTwapDeviationBps: 1.5 };
    expect(Object.keys(validateGuardConfig(bad)).sort()).toEqual(["maxSlippageBps", "maxSpotTwapDeviationBps", "twapWindow"]);
    expect(validateGuardConfig({ ...DEFAULT_GUARD_CONFIG, oracleCheckDisabled: true }, { oracleRequired: true })).toHaveProperty(
      "oracleCheckDisabled",
    );
    expect(validateGuardConfig({ ...DEFAULT_GUARD_CONFIG, oracleCheckDisabled: true })).toEqual({});
    // Opted-out checks keep in-range values.
    expect(validateGuardConfig({ ...DEFAULT_GUARD_CONFIG, oracleCheckDisabled: true, maxSpotOracleDeviationBps: 0 })).toHaveProperty(
      "maxSpotOracleDeviationBps",
    );
  });
});

describe("guard settings writes", () => {
  const config: GuardConfig = { ...DEFAULT_GUARD_CONFIG, maxSlippageBps: 30, twapWindow: 600 };
  const optional = { oracleRequired: false };

  it("encodes the owner's direct setGuardConfig and resetGuardConfig", () => {
    const tx = setGuardConfigTx(adapter, vault, config, optional);
    expect(tx.to).toBe(adapter);
    const decoded = decodeFunctionData({ abi: guardedUniswapV3AdapterAbi, data: tx.data });
    expect(decoded.functionName).toBe("setGuardConfig");
    expect(decoded.args).toEqual([vault, config]);
    const reset = decodeFunctionData({ abi: guardedUniswapV3AdapterAbi, data: resetGuardConfigTx(adapter, vault).data });
    expect(reset).toEqual({ functionName: "resetGuardConfig", args: [vault] });
  });

  it("wraps setGuardConfig in ownerExecute for a vault multicall", () => {
    const decoded = decodeFunctionData({ abi: frogVaultAbi, data: setGuardConfigVaultCall(adapter, vault, config, optional) });
    expect(decoded.functionName).toBe("ownerExecute");
    const [calls] = decoded.args as unknown as [readonly { target: Address; value: bigint; data: `0x${string}` }[]];
    expect(calls).toHaveLength(1);
    expect(calls[0].target).toBe(adapter);
    expect(calls[0].value).toBe(0n);
    expect(calls[0].data).toBe(setGuardConfigTx(adapter, vault, config, optional).data);
  });

  it("refuses a Chainlink opt-out on a production-profile adapter", () => {
    const optOut = { ...config, oracleCheckDisabled: true };
    expect(() => setGuardConfigTx(adapter, vault, optOut, { oracleRequired: true })).toThrow(/oracleCheckDisabled/);
    expect(() => setGuardConfigVaultCall(adapter, vault, optOut, { oracleRequired: true })).toThrow(/oracleCheckDisabled/);
    expect(setGuardConfigTx(adapter, vault, optOut, optional).to).toBe(adapter);
  });

  it("refuses values the adapter would reject", () => {
    expect(() => setGuardConfigTx(adapter, vault, { ...config, maxSlippageBps: 0 }, optional)).toThrow(/maxSlippageBps/);
  });
});

describe("guard settings reads", () => {
  function client(results: Record<string, `0x${string}`>) {
    return {
      readContract: (async (req: { functionName: string; args: readonly unknown[] }) => {
        const fn = guardedUniswapV3AdapterAbi.find((i) => i.type === "function" && i.name === req.functionName);
        if (!fn) throw new Error("unknown function");
        const { decodeFunctionResult } = await import("viem");
        return decodeFunctionResult({ abi: [fn], functionName: req.functionName, data: results[req.functionName] } as never);
      }) as never,
    };
  }

  it("reads settings and the TWAP quote", async () => {
    const c = client({
      guardSettings: encodeFunctionResult({
        abi: guardedUniswapV3AdapterAbi,
        functionName: "guardSettings",
        result: [DEFAULT_GUARD_CONFIG, true],
      }),
      twapQuote: encodeFunctionResult({ abi: guardedUniswapV3AdapterAbi, functionName: "twapQuote", result: [999_500n, 994_503n] }),
      oracleRequired: encodeFunctionResult({ abi: guardedUniswapV3AdapterAbi, functionName: "oracleRequired", result: true }),
    });
    await expect(readGuardSettings(c, adapter, vault)).resolves.toEqual({ config: DEFAULT_GUARD_CONFIG, isDefault: true });
    await expect(readGuardProfile(c, adapter)).resolves.toEqual({ oracleRequired: true });
    await expect(readTwapQuote(c, adapter, vault, "0x01", 1_000_000_000n)).resolves.toEqual({
      twapAmountOut: 999_500n,
      minAmountOut: 994_503n,
    });
  });
});

describe("guard revert copy", () => {
  const text = (data: `0x${string}`) => formatRevert(decodeRevert(data)!);

  it("explains the pool checks in plain words", () => {
    expect(
      text(
        encodeErrorResult({
          abi: guardedUniswapV3AdapterAbi,
          errorName: "PoolSpotTwapDeviation",
          args: [pool, -500, 0, 512n, 200n],
        }),
      ),
    ).toBe(
      `PoolSpotTwapDeviation(${pool}, -500, 0, 512, 200) [GuardedUniswapV3Adapter]: the pool price is 5.12% away from its recent average, above your 2% limit; it may be manipulated`,
    );
    expect(
      text(encodeErrorResult({ abi: guardedUniswapV3AdapterAbi, errorName: "PoolOracleDeviation", args: [1n, 2n, 450n, 300n] })),
    ).toContain("4.5% away from the Chainlink price, above your 3% limit");
    expect(
      text(encodeErrorResult({ abi: guardedUniswapV3AdapterAbi, errorName: "ObservationTooShort", args: [pool, 1, 300] })),
    ).toContain("too little price history for a 300-second average");
    expect(
      text(encodeErrorResult({ abi: guardedUniswapV3AdapterAbi, errorName: "NotVaultOwner", args: [vault, adapter] })),
    ).toContain("only the vault owner can change its pool protections");
  });

  it("explains the router's minimum check", () => {
    const tooLittle = encodeErrorResult({
      abi: [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }],
      errorName: "Error",
      args: ["Too little received"],
    });
    expect(text(tooLittle)).toContain("the vault's Chainlink floor or the pool guard's slippage limit");
  });

  it("keeps the vault's attribution for the PriceFloor errors both declare", () => {
    const stale = encodeErrorResult({ abi: guardedUniswapV3AdapterAbi, errorName: "StalePrice", args: [pool] });
    expect(decodeRevert(stale)?.sources).toEqual(["FrogVault"]);
    // Errors the vault does not declare still name the adapters that do.
    const mismatch = encodeErrorResult({ abi: guardedUniswapV3AdapterAbi, errorName: "PathTokenMismatch" });
    expect(decodeRevert(mismatch)?.sources).toEqual(["UniswapV3Adapter", "GuardedUniswapV3Adapter"]);
  });

  it("explains the production profile and input errors", () => {
    expect(
      text(encodeErrorResult({ abi: guardedUniswapV3AdapterAbi, errorName: "OracleCheckRequired", args: [pool] })),
    ).toContain("requires the Chainlink check");
    expect(text(encodeErrorResult({ abi: guardedUniswapV3AdapterAbi, errorName: "OracleOptOutNotAllowed" }))).toContain(
      "cannot be turned off",
    );
    expect(
      text(encodeErrorResult({ abi: guardedUniswapV3AdapterAbi, errorName: "InputNotReceived", args: [99n, 100n] })),
    ).toContain("fee-on-transfer");
  });
});
