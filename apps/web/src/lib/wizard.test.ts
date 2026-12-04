import { zeroAddress } from "viem";
import { describe, expect, it } from "vitest";
import { baseConfig } from "@/config/chains";
import { buildWizardSetup, initialWizardForm, parseRateLimit, type WizardForm } from "./wizard";

const NOW = 1_767_000_000n;
const OPERATOR = "0x1111111111111111111111111111111111111111";
const ADAPTER = "0x2222222222222222222222222222222222222222";

function form(patch: (f: WizardForm) => void = () => {}): WizardForm {
  const f = initialWizardForm(baseConfig);
  f.adapter = ADAPTER;
  f.grant.operator = OPERATOR;
  patch(f);
  return f;
}

describe("setup wizard", () => {
  it("defaults to USDC and NVDAc at 100 bps and 25h with buy and sell grants", () => {
    const result = buildWizardSetup(form(), { nowSeconds: NOW });
    expect(result.errors).toEqual([]);
    expect(result.input?.tokens.map((t) => [t.token, t.config])).toEqual([
      [
        "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        {
          allowed: true,
          oracleCheckDisabled: false,
          feed: "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B",
          maxSpreadBps: 100,
          maxStaleness: 90_000,
        },
      ],
      [
        "0xb20000000000000000000078ee7ce2fE4908108C",
        {
          allowed: true,
          oracleCheckDisabled: false,
          feed: "0x04689a41629776563E6822F76f2e57D148d28513",
          maxSpreadBps: 100,
          maxStaleness: 90_000,
        },
      ],
    ]);
    expect(result.input?.grants.map((g) => [g.maxAmountPerTrade, g.totalBudget, g.expiry])).toEqual([
      [100_000_000n, 500_000_000n, NOW + 30n * 86_400n],
      [100_000_000n, 500_000_000n, NOW + 30n * 86_400n],
    ]);
  });

  it("needs the explicit confirmation to turn the price check off, then accepts it", () => {
    const unconfirmed = buildWizardSetup(
      form((f) => {
        f.tokens[1].disableOracle = true;
      }),
      { nowSeconds: NOW },
    );
    expect(unconfirmed.input).toBeUndefined();
    expect(unconfirmed.errors).toContain("NVDAc: tick the confirmation to disable the oracle check, or re-enable it.");

    const confirmed = buildWizardSetup(
      form((f) => {
        f.tokens[1].disableOracle = true;
        f.tokens[1].confirmDisable = true;
        f.tokens[1].feed = "";
      }),
      { nowSeconds: NOW },
    );
    expect(confirmed.errors).toEqual([]);
    expect(confirmed.input?.tokens[1].config).toMatchObject({ oracleCheckDisabled: true, feed: zeroAddress });
    expect(confirmed.warnings[0]).toMatch(/NVDAc: price check off.*slippage limit/);
  });

  it("requires a feed for an oracle-checked token without one in config", () => {
    const result = buildWizardSetup(
      form((f) => {
        f.tokens[2].include = true; // AAPLc has no configured feed
      }),
      { nowSeconds: NOW },
    );
    expect(result.errors).toContain("AAPLc: enter the Chainlink USD feed for this token.");
  });

  it("rejects grant tokens that are not whitelisted in the batch and malformed amounts", () => {
    const result = buildWizardSetup(
      form((f) => {
        f.grant.stockToken = f.tokens[3].address; // TSLAc, not included
        f.grant.buy.perTrade = "1.0000001";
      }),
      { nowSeconds: NOW },
    );
    expect(result.errors).toEqual(
      expect.arrayContaining([
        "Grant: choose a stock token from the whitelisted tokens.",
        "Buy: per-trade cap is not a valid amount (max 6 decimals).",
      ]),
    );
  });

  it("passes vault-level validation errors through", () => {
    const result = buildWizardSetup(
      form((f) => {
        f.grant.buy.perTrade = "600";
      }),
      { nowSeconds: NOW },
    );
    expect(result.errors).toEqual(["grant[0]: Per-trade cap cannot exceed the total budget."]);
  });

  it("defaults every grant to 4 executions per 6-hour window", () => {
    const f = form();
    expect([f.grant.buy.maxExecutions, f.grant.buy.window, f.grant.sell.maxExecutions, f.grant.sell.window]).toEqual([
      "4",
      "6h",
      "4",
      "6h",
    ]);
    const result = buildWizardSetup(f, { nowSeconds: NOW });
    expect(result.input?.grants.map((g) => [g.maxExecutionsPerWindow, g.windowSeconds])).toEqual([
      [4, 21_600],
      [4, 21_600],
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("maps the window presets and a custom window to seconds", () => {
    const result = buildWizardSetup(
      form((f) => {
        f.grant.buy.window = "1h";
        f.grant.buy.maxExecutions = "1";
        f.grant.sell.window = "custom";
        f.grant.sell.customWindowHours = "0.5";
        f.grant.sell.maxExecutions = "1";
      }),
      { nowSeconds: NOW },
    );
    expect(result.input?.grants.map((g) => [g.maxExecutionsPerWindow, g.windowSeconds])).toEqual([
      [1, 3_600],
      [1, 1_800],
    ]);
    // 1 per hour and 1 per 30 minutes are both faster than the recommended 4 per 6 hours.
    expect(result.warnings).toEqual([
      "Buy: rate limit is above the recommended 4 executions per 6 hours.",
      "Sell: rate limit is above the recommended 4 executions per 6 hours.",
    ]);
    expect(parseRateLimit({ maxExecutions: "4", window: "24h", customWindowHours: "" })).toEqual({
      maxExecutionsPerWindow: 4,
      windowSeconds: 86_400,
      errors: [],
    });
  });

  it("rejects a zero, fractional, or missing rate limit", () => {
    const result = buildWizardSetup(
      form((f) => {
        f.grant.buy.maxExecutions = "0";
        f.grant.sell.maxExecutions = "2.5";
        f.grant.sell.window = "custom";
        f.grant.sell.customWindowHours = "";
      }),
      { nowSeconds: NOW },
    );
    expect(result.input).toBeUndefined();
    expect(result.errors).toEqual([
      "Buy: max executions must be a whole number of at least 1.",
      "Sell: max executions must be a whole number of at least 1.",
      "Sell: custom window must be a positive number of hours (at most about 136 years).",
    ]);
  });

  it("builds one exact v4 PoolKey route for both directions", () => {
    const result = buildWizardSetup(
      form((f) => {
        f.grant.routeEncoding = "uniswap-v4-poolkey";
        f.grant.v4Pool = 0;
      }),
      { nowSeconds: NOW, config: baseConfig },
    );
    expect(result.errors).toEqual([]);
    expect(result.input?.grants.map((g) => g.routeHashes)).toEqual([
      ["0xc8c52ec416fe9d3b6e70a2e4ccde7cece3b8318d109a1aa1bbc7e0980c4fe985"],
      ["0xc8c52ec416fe9d3b6e70a2e4ccde7cece3b8318d109a1aa1bbc7e0980c4fe985"],
    ]);
    // A pool whose currencies are not the grant's tokens is refused.
    const wrongPool = buildWizardSetup(
      form((f) => {
        f.grant.routeEncoding = "uniswap-v4-poolkey";
        f.grant.v4Pool = 1; // GOOGLc/USDC
      }),
      { nowSeconds: NOW, config: baseConfig },
    );
    expect(wrongPool.errors).toEqual(["Route: The v4 PoolKey currencies must be exactly the grant's two tokens."]);
  });
});
