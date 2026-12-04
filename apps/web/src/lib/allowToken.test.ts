import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { baseSepoliaConfig, DEFAULT_SPREAD_BPS, hederaTestnetConfig } from "@/config/chains";
import { buildAllowTokenCall, decodeAllowTokenCall } from "./allowToken";
import { encodeSetTokens } from "./vaultCalls";

describe("allowToken builder and exact calldata decode", () => {
  it("builds and decodes an exact default oracle-checked setTokens call for Hedera tUSDC and Base Sepolia WETH", () => {
    for (const config of [hederaTestnetConfig, baseSepoliaConfig]) {
      for (const token of config.tokens) {
        if (!token.feed) continue;
        const plan = buildAllowTokenCall(config, token.address);
        expect(plan).toBeDefined();
        expect(plan!.setting).toEqual({
          token: token.address,
          config: {
            allowed: true,
            oracleCheckDisabled: false,
            feed: token.feed.address,
            maxSpreadBps: DEFAULT_SPREAD_BPS,
            maxStaleness: token.feed.heartbeatSeconds + 3_600,
          },
        });

        const decoded = decodeAllowTokenCall(plan!.data, plan!.setting);
        expect(decoded).toBeDefined();
        expect(decoded!.matchesReview).toBe(true);
        expect(decoded!.token.toLowerCase()).toBe(token.address.toLowerCase());
        expect(decoded!.config.feed.toLowerCase()).toBe(token.feed.address.toLowerCase());
        expect(decoded!.config.maxSpreadBps).toBe(DEFAULT_SPREAD_BPS);
        expect(decoded!.config.allowed).toBe(true);
        expect(decoded!.config.oracleCheckDisabled).toBe(false);
      }
    }
  });

  it("returns undefined for tokens without a checked-in Chainlink feed", () => {
    const unknown = "0x000000000000000000000000000000000000beef" as Address;
    expect(buildAllowTokenCall(hederaTestnetConfig, unknown)).toBeUndefined();
    expect(buildAllowTokenCall(baseSepoliaConfig, unknown)).toBeUndefined();
  });

  it("flags calldata mismatches or disabled oracle checks so signing is refused", () => {
    const tUsdc = hederaTestnetConfig.tokens[0];
    const plan = buildAllowTokenCall(hederaTestnetConfig, tUsdc.address)!;

    const tamperedData = encodeSetTokens([
      {
        token: plan.setting.token,
        config: { ...plan.setting.config, oracleCheckDisabled: true },
      },
    ]);
    const decodedTampered = decodeAllowTokenCall(tamperedData, plan.setting);
    expect(decodedTampered?.matchesReview).toBe(false);

    const widerSpreadData = encodeSetTokens([
      {
        token: plan.setting.token,
        config: { ...plan.setting.config, maxSpreadBps: 500 },
      },
    ]);
    expect(decodeAllowTokenCall(widerSpreadData, plan.setting)?.matchesReview).toBe(false);

    const multiEntryData = encodeSetTokens([plan.setting, plan.setting]);
    expect(decodeAllowTokenCall(multiEntryData, plan.setting)).toBeUndefined();
  });
});
