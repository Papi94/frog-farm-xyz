import { describe, expect, it } from "vitest";
import { zeroAddress, type Address } from "viem";
import {
  baseConfig,
  baseSepoliaConfig,
  DEFAULT_MAX_FEED_AGE_SECONDS,
  DEFAULT_SPREAD_BPS,
  hederaTestnetConfig,
} from "@/config/chains";
import { buildAllowTokenCall, buildAllowTokenPriceCheckOffCall, decodeAllowTokenCall } from "./allowToken";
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

  it("builds a price-check-off setting that keeps the configured feed for pricing, and decodes it exactly", () => {
    const token = hederaTestnetConfig.tokens.find(({ feed }) => feed)!;
    const plan = buildAllowTokenPriceCheckOffCall(hederaTestnetConfig, token.address)!;
    expect(plan.setting.config).toEqual({
      allowed: true, oracleCheckDisabled: true, feed: token.feed!.address, maxSpreadBps: DEFAULT_SPREAD_BPS,
      maxStaleness: token.feed!.heartbeatSeconds + 3_600,
    });
    expect(decodeAllowTokenCall(plan.data, plan.setting)?.matchesReview).toBe(true);
    // A reviewed check-on setting never matches signed check-off calldata, and the reverse.
    const checked = buildAllowTokenCall(hederaTestnetConfig, token.address)!;
    expect(decodeAllowTokenCall(plan.data, checked.setting)?.matchesReview).toBe(false);
    expect(decodeAllowTokenCall(checked.data, plan.setting)?.matchesReview).toBe(false);
    expect(buildAllowTokenPriceCheckOffCall(hederaTestnetConfig, "0x000000000000000000000000000000000000beef")).toBeUndefined();
  });

  it("uses positive spread and staleness defaults for a configured token with no Chainlink feed", () => {
    const noFeedToken = baseConfig.tokens.find((entry) => !entry.feed);
    expect(noFeedToken).toBeDefined();
    expect(buildAllowTokenCall(baseConfig, noFeedToken!.address)).toBeUndefined();

    const plan = buildAllowTokenPriceCheckOffCall(baseConfig, noFeedToken!.address);
    expect(plan).toBeDefined();
    expect(plan!.setting.config).toEqual({
      allowed: true,
      oracleCheckDisabled: true,
      feed: zeroAddress,
      maxSpreadBps: DEFAULT_SPREAD_BPS,
      maxStaleness: DEFAULT_MAX_FEED_AGE_SECONDS,
    });
    expect(decodeAllowTokenCall(plan!.data, plan!.setting)?.matchesReview).toBe(true);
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
