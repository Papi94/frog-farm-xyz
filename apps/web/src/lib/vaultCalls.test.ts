import { decodeFunctionData, encodeFunctionResult, keccak256, zeroAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { frogVaultAbi } from "@/abi";
import { buildStockTraderGrants } from "@/farmhands/stockTrader";
import {
  buildFloorSimulation,
  buildSetupCalls,
  decodeFloorSimulation,
  encodeGrant,
  encodeMulticall,
  encodePriceFloor,
  encodeSetTokens,
  validateGrant,
  validateSetup,
  validateTokenSetting,
  type GrantParamsInput,
  type SetupInput,
  type TokenSettingInput,
} from "./vaultCalls";

const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NVDAC: Address = "0xb20000000000000000000078ee7ce2fE4908108C";
const USDC_FEED: Address = "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B";
const NVDA_FEED: Address = "0x04689a41629776563E6822F76f2e57D148d28513";
const OPERATOR: Address = "0x1111111111111111111111111111111111111111";
const ADAPTER: Address = "0x2222222222222222222222222222222222222222";
const EXPIRY = 1_767_225_600n; // 2026-01-01T00:00:00Z
const NOW = 1_767_000_000n;

const tokens: TokenSettingInput[] = [
  {
    token: USDC,
    config: { allowed: true, oracleCheckDisabled: false, feed: USDC_FEED, maxSpreadBps: 100, maxStaleness: 90_000 },
  },
  {
    token: NVDAC,
    config: { allowed: true, oracleCheckDisabled: false, feed: NVDA_FEED, maxSpreadBps: 100, maxStaleness: 90_000 },
  },
];

const stockTrader = buildStockTraderGrants({
  operator: OPERATOR,
  adapter: ADAPTER,
  stableToken: USDC,
  stockToken: NVDAC,
  fee: 3000,
  expiry: EXPIRY,
  buy: { enabled: true, maxAmountPerTrade: 100_000_000n, totalBudget: 300_000_000n },
  sell: { enabled: true, maxAmountPerTrade: 100_000_000n, totalBudget: 100_000_000n },
});
const grants = stockTrader.map((g) => g.params);
const setup: SetupInput = { adapter: ADAPTER, adapterEnabled: true, tokens, grants };

// Reference hashes of calldata produced by `cast calldata` with the same arguments.
const WHITELIST_CALL_KECCAK = "0x74a9791b60048838f840cbc608c9f6858c91112da144bddee67dc8b7b973e4cc";
const GRANT_KECCAK = "0x358328a69991a5a18a471da6b6d8c4be7e2b8287c2076824577df36da20728dd";
const MULTICALL_KECCAK = "0x6239e8fcc54680244779eabf536ec305a2136102185cdb6fcf125ce3a639d4e0";

describe("Stock Trader grants", () => {
  it("builds a buy and a sell grant bound to the single-hop v3 route", () => {
    expect(stockTrader.map((g) => g.side)).toEqual(["buy", "sell"]);
    expect(grants[0]).toEqual({
      operator: OPERATOR,
      adapter: ADAPTER,
      tokenIn: USDC,
      tokenOut: NVDAC,
      maxAmountPerTrade: 100_000_000n,
      totalBudget: 300_000_000n,
      expiry: EXPIRY,
      routeHashes: ["0x4a29a25ebc74f875f8856c43ab1f7cf6f022c7fea822b95e11a632e373ff3817"],
    });
    expect(grants[1].tokenIn).toBe(NVDAC);
    expect(grants[1].tokenOut).toBe(USDC);
    expect(grants[1].routeHashes).toEqual(["0x635a84f3e80d343336b637f6d2192d9e4b25696039edbfe1744692f40cd6ae61"]);
  });

  it("omits a disabled side", () => {
    const onlyBuy = buildStockTraderGrants({
      operator: OPERATOR,
      adapter: ADAPTER,
      stableToken: USDC,
      stockToken: NVDAC,
      fee: 3000,
      expiry: EXPIRY,
      buy: { enabled: true, maxAmountPerTrade: 1n, totalBudget: 1n },
      sell: { enabled: false, maxAmountPerTrade: 1n, totalBudget: 1n },
    });
    expect(onlyBuy.map((g) => g.side)).toEqual(["buy"]);
  });
});

describe("vault call encoding", () => {
  it("encodes setTokens and grant exactly like cast", () => {
    expect(keccak256(encodeSetTokens(tokens))).toBe(WHITELIST_CALL_KECCAK);
    expect(keccak256(encodeGrant(grants))).toBe(GRANT_KECCAK);
  });

  it("round-trips grant calldata through the FrogVault ABI", () => {
    const data = encodeGrant(grants);
    expect(data.slice(0, 10)).toBe("0x95643785");
    const decoded = decodeFunctionData({ abi: frogVaultAbi, data });
    expect(decoded.functionName).toBe("grant");
    expect(decoded.args?.[0]).toEqual(grants);
  });

  it("builds the setup batch in vault order and encodes the multicall like cast", () => {
    const calls = buildSetupCalls(setup);
    expect(calls.map((c) => c.functionName)).toEqual(["setAdapter", "setTokens", "grant"]);
    expect(calls[0].data.slice(0, 10)).toBe("0x332f6465");
    expect(calls[1].data.slice(0, 10)).toBe("0x98760ad4");
    expect(keccak256(encodeMulticall(calls.map((c) => c.data)))).toBe(MULTICALL_KECCAK);
  });

  it("skips empty token and grant calls", () => {
    expect(buildSetupCalls({ ...setup, tokens: [], grants: [] }).map((c) => c.functionName)).toEqual(["setAdapter"]);
  });

  it("appends priceFloor calls for simulation and decodes their results", () => {
    const calls = buildSetupCalls(setup);
    const sim = buildFloorSimulation(calls, grants, 3n);
    const decoded = decodeFunctionData({ abi: frogVaultAbi, data: sim.data });
    const inner = decoded.args?.[0] as readonly `0x${string}`[];
    expect(sim.floorOffset).toBe(3);
    expect(inner.slice(3)).toEqual([encodePriceFloor(3n, 100_000_000n), encodePriceFloor(4n, 100_000_000n)]);
    expect(inner[3]).toBe(
      "0x30956d5900000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000000000005f5e100",
    );

    const floorA = encodeFunctionResult({ abi: frogVaultAbi, functionName: "priceFloor", result: [true, 123n] });
    const floorB = encodeFunctionResult({ abi: frogVaultAbi, functionName: "priceFloor", result: [false, 0n] });
    const ret = encodeFunctionResult({ abi: frogVaultAbi, functionName: "multicall", result: ["0x", "0x", "0x", floorA, floorB] });
    expect(decodeFloorSimulation(ret, sim.floorOffset)).toEqual([
      { oracleChecked: true, floor: 123n },
      { oracleChecked: false, floor: 0n },
    ]);
  });
});

describe("validation mirrors the vault", () => {
  const ctx = {
    nowSeconds: NOW,
    allowedTokens: new Set([USDC.toLowerCase(), NVDAC.toLowerCase()]),
    enabledAdapters: new Set([ADAPTER.toLowerCase()]),
  };

  it("accepts the Stock Trader setup", () => {
    expect(validateSetup(setup, { nowSeconds: NOW })).toEqual([]);
  });

  it("rejects grant parameters the vault would reject", () => {
    const g = grants[0];
    const cases: [Partial<GrantParamsInput>, RegExp][] = [
      [{ operator: zeroAddress }, /Operator/],
      [{ tokenOut: USDC }, /must differ/],
      [{ maxAmountPerTrade: 0n }, /above zero/],
      [{ maxAmountPerTrade: 400_000_000n }, /cannot exceed/],
      [{ expiry: NOW }, /future/],
      [{ routeHashes: [] }, /route/],
      [{ routeHashes: ["0x1234"] }, /32 bytes/],
      [{ adapter: "0x3333333333333333333333333333333333333333" }, /not enabled/],
      [{ tokenIn: "0xb200000000000000000000C2e324d24d7eEcd1fb" }, /Input token is not whitelisted/],
    ];
    for (const [patch, error] of cases) {
      expect(validateGrant({ ...g, ...patch }, ctx).join(" ")).toMatch(error);
    }
  });

  it("requires a whitelist in the same batch or on-chain before granting", () => {
    const errors = validateSetup({ ...setup, tokens: [tokens[0]] }, { nowSeconds: NOW });
    expect(errors).toContain("grant[0]: Output token is not whitelisted.");
    expect(
      validateSetup({ ...setup, tokens: [tokens[0]] }, { nowSeconds: NOW, existingAllowedTokens: new Set([NVDAC.toLowerCase()]) }),
    ).toEqual([]);
    expect(validateSetup({ ...setup, adapterEnabled: false }, { nowSeconds: NOW })).toContain(
      "grant[0]: Adapter is not enabled.",
    );
  });

  it("validates token settings like setTokens", () => {
    const base = tokens[0];
    expect(validateTokenSetting(base)).toEqual([]);
    expect(validateTokenSetting({ ...base, config: { ...base.config, feed: zeroAddress } }).join(" ")).toMatch(/feed/);
    expect(validateTokenSetting({ ...base, config: { ...base.config, maxStaleness: 0 } }).join(" ")).toMatch(/feed age/);
    expect(validateTokenSetting({ ...base, config: { ...base.config, maxSpreadBps: 2_501 } }).join(" ")).toMatch(/cap/);
    // An explicit opt-out needs no feed, matching the contract.
    expect(
      validateTokenSetting({ ...base, config: { ...base.config, oracleCheckDisabled: true, feed: zeroAddress, maxStaleness: 0 } }),
    ).toEqual([]);
  });
});
