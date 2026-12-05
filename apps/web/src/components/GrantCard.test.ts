import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { baseConfig, hederaTestnetConfig, type ChainConfig } from "@/config/chains";
import type { GrantView, VaultState } from "@/lib/chainReads";
import { ORACLE_CHECK_REQUIRED_TEXT } from "@/lib/priceCheck";
import { GrantCard } from "./GrantCard";
import { worstCaseLine, worstCaseLossUsd } from "./GrantPermit";
import { grantPriceCheckText } from "@/lib/permit";

const VAULT = "0xc27e111111111111111111111111111111111272" as Address;
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const OPERATOR = "0x2222222222222222222222222222222222222222" as Address;
const ADAPTER = "0x00000000000000000000000000000000000ada01" as Address;
const ASSET_IN = "0x3333333333333333333333333333333333333333" as Address;
const ASSET_OUT = "0x4444444444444444444444444444444444444444" as Address;
const FEED_IN = "0x5555555555555555555555555555555555555555" as Address;
const FEED_OUT = "0x6666666666666666666666666666666666666666" as Address;
const NOW = 1_798_761_600n;

function makeGrant(): GrantView {
  return {
    id: 1n,
    operator: OPERATOR,
    adapter: ADAPTER,
    tokenIn: ASSET_IN,
    tokenOut: ASSET_OUT,
    maxAmountPerTrade: 10_000_000n,
    totalBudget: 200_000_000n,
    spent: 0n,
    expiry: NOW + 86_400n * 14n,
    revoked: false,
    maxExecutionsPerWindow: 4,
    windowSeconds: 21_600,
    windowStart: 0n,
    executionsInWindow: 0,
    remaining: 4n,
    windowResetsAt: 0n,
  };
}

function makeState(oracleCheckDisabled: boolean): VaultState {
  return {
    address: VAULT,
    owner: OWNER,
    nextGrantId: 2n,
    grants: [makeGrant()],
    omittedGrants: 0n,
    tokens: [
      {
        address: ASSET_IN,
        symbol: "USDC",
        decimals: 6,
        balance: 500_000_000n,
        config: {
          allowed: true,
          oracleCheckDisabled: false,
          feed: FEED_IN,
          maxSpreadBps: 100,
          maxStaleness: 90_000,
        },
        usdValue: 500,
        unitUsd: 1,
      },
      {
        address: ASSET_OUT,
        symbol: "WBTC",
        decimals: 8,
        balance: 0n,
        config: {
          allowed: true,
          oracleCheckDisabled,
          feed: FEED_OUT,
          maxSpreadBps: 100,
          maxStaleness: 90_000,
        },
        usdValue: 0,
        unitUsd: 50_000,
      },
    ],
    adapters: [{ address: ADAPTER, enabled: true }],
    nowSeconds: NOW,
  };
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

describe("GrantCard check-off eligibility", () => {
  it("renders Eligible with no check-off warning when the Chainlink price check is on", () => {
    const html = renderToStaticMarkup(
      createElement(GrantCard, {
        grant: makeGrant(),
        state: makeState(false),
        config: { ...baseConfig, guardedAdapters: [] },
      }),
    );
    const text = stripTags(html);
    expect(html).not.toContain("data-check-off=");
    expect(text).toContain("Default Farmhand Eligible");
    expect(text).not.toContain("No on-chain price bound");
    expect(text).not.toContain("Price check required");
  });

  it("renders blocked danger badge on a mainnet plain adapter when price check is off", () => {
    const mainnetPlain: ChainConfig = { ...baseConfig, guardedAdapters: [] };
    const html = renderToStaticMarkup(
      createElement(GrantCard, {
        grant: makeGrant(),
        state: makeState(true),
        config: mainnetPlain,
      }),
    );
    const text = stripTags(html);
    expect(html).toContain('data-check-off="unbounded-price"');
    expect(html).toContain("badge-danger");
    expect(text).toContain("No on-chain price bound");
    expect(text).toContain("Blocked:");
  });

  it("renders a Testnet only warning badge and note on a testnet plain adapter", () => {
    const testnetPlain: ChainConfig = { ...hederaTestnetConfig, guardedAdapters: [] };
    const html = renderToStaticMarkup(
      createElement(GrantCard, {
        grant: makeGrant(),
        state: makeState(true),
        config: testnetPlain,
      }),
    );
    const text = stripTags(html);
    expect(html).toContain('data-check-off="unbounded-price"');
    expect(html).toContain("badge-warning");
    expect(text).toContain("Testnet only");
    expect(text).not.toContain("Blocked:");
  });

  it("renders a neutral Price check off badge for an oracle-optional guarded adapter on mainnet", () => {
    const mainnetOptionalGuard: ChainConfig = {
      ...baseConfig,
      guardedAdapters: [{ address: ADAPTER, oracleRequired: false }],
    };
    const html = renderToStaticMarkup(
      createElement(GrantCard, {
        grant: makeGrant(),
        state: makeState(true),
        config: mainnetOptionalGuard,
      }),
    );
    const text = stripTags(html);
    expect(html).toContain('data-check-off="guard-twap"');
    expect(html).not.toContain("badge-danger");
    expect(html).not.toContain("badge-warning");
    expect(text).toContain("Price check off");
    expect(text).toContain("Eligible ·");
  });

  it("renders a blocked Price check required danger badge for a production guard (oracleRequired: true)", () => {
    const productionGuard: ChainConfig = {
      ...hederaTestnetConfig,
      guardedAdapters: [{ address: ADAPTER, oracleRequired: true }],
    };
    const html = renderToStaticMarkup(
      createElement(GrantCard, {
        grant: makeGrant(),
        state: makeState(true),
        config: productionGuard,
      }),
    );
    const text = stripTags(html);
    expect(html).toContain('data-check-off="oracle-check-required"');
    expect(html).toContain("badge-danger");
    expect(text).toContain("Price check required");
    expect(text).toContain("Blocked:");
    expect(text).toContain(ORACLE_CHECK_REQUIRED_TEXT);
  });
});

describe("GrantCard on the vault Permissions tab (VP1)", () => {
  it("leads with the agent's name, plain limits, one pair price check source, and a worst case from the grant", () => {
    const html = renderToStaticMarkup(
      createElement(GrantCard, {
        grant: makeGrant(),
        state: makeState(false),
        config: { ...baseConfig, guardedAdapters: [] },
        owner: { name: "Weathervane", role: "sell" },
        venueNote: "Demo venue. Fills from our inventory at the oracle price less 50 bps. Not a DEX.",
      }),
    );
    const text = stripTags(html);
    expect(text.startsWith("Weathervane · sell limits")).toBe(true);
    expect(text).toContain("Up to 10 USDC per trade for WBTC. Up to 200 USDC in total.");
    expect(text).toContain("Up to 4 trades every 6 hours. Ends");
    // Buy: 200 USDC left at $1 and a 2% pair floor, so bad fills cost at most $4.00, paid in less WBTC.
    expect(text).toContain(
      "If this agent's key is stolen: at most 200 USDC more can be traded, at no worse than 2% under Chainlink, so bad fills can cost at most $4.00 at today's Chainlink price, as less WBTC received",
    );
    expect(text).toContain("It cannot withdraw or change its limits.");
    expect(text).toContain("Demo venue. Fills from our inventory at the oracle price less 50 bps. Not a DEX.");
    // Grant details are collapsed, with a one-row summary; the technical terms sit one click down.
    expect(html).toContain('<details class="read-permit-details">');
    expect(html).not.toContain('<details class="read-permit-details" open');
    expect(text).toContain("Grant details · #1 · operator 0x2222…2222");
    expect(text).toContain("Operator");
    expect(text).toContain("A window starts at the first trade after the last window ends, so up to 8 can land close together");
  });

  it("states a sell permission's worst case as the value of the proceeds, not in the token sold", () => {
    const sell: GrantView = { ...makeGrant(), tokenIn: ASSET_OUT, tokenOut: ASSET_IN, maxAmountPerTrade: 200_000n, totalBudget: 1_000_000n, spent: 250_000n };
    const text = stripTags(
      renderToStaticMarkup(
        createElement(GrantCard, {
          grant: sell,
          state: makeState(false),
          config: { ...baseConfig, guardedAdapters: [] },
          owner: { name: "Weathervane", role: "sell" },
        }),
      ),
    );
    // 0.0075 WBTC left at $50,000 is $375 of value; at a 2% floor, bad fills cost at most $7.50 of USDC proceeds.
    expect(text).toContain("at most 0.0075 WBTC more can be traded, at no worse than 2% under Chainlink");
    expect(text).toContain("so bad fills can cost at most $7.50 at today's Chainlink price, as less USDC received");
    expect(text).not.toMatch(/at most [0-9.]+ WBTC lost/);
  });

  it("states the floor as a share when the input token has no fresh price", () => {
    const state = makeState(false);
    const unpriced = { ...state, tokens: state.tokens.map((token) => ({ ...token, unitUsd: undefined })) };
    expect(worstCaseLine(makeGrant(), unpriced, baseConfig)).toContain(
      "so each trade can return at most 2% less WBTC than the Chainlink price",
    );
    expect(worstCaseLossUsd(1_000_000n, 8, 50_000, 200)).toBe("$10.00");
    expect(worstCaseLossUsd(1n, 6, 1, 200)).toBe("$0.01");
  });

  it("keeps the contract sentence for other screens", () => {
    const text = stripTags(
      renderToStaticMarkup(createElement(GrantCard, { grant: makeGrant(), state: makeState(false), config: baseConfig })),
    );
    expect(text).toContain("Grant #1");
    expect(text).toContain("The operator may");
  });
});

describe("permission card price check (pair figure)", () => {
  it("states the pair figure and each token's spread, matching the Protections tab", () => {
    const state = makeState(false);
    expect(grantPriceCheckText(makeGrant(), state, baseConfig)).toBe("Price check: up to 2% below Chainlink · 1% per token");
    const uneven = {
      ...state,
      tokens: state.tokens.map((token) =>
        token.symbol === "WBTC" ? { ...token, config: { ...token.config!, maxSpreadBps: 150 } } : token,
      ),
    };
    expect(grantPriceCheckText(makeGrant(), uneven, baseConfig)).toBe(
      "Price check: up to 2.5% below Chainlink · 1% for USDC · 1.5% for WBTC",
    );
    const html = renderToStaticMarkup(
      createElement(GrantCard, { grant: makeGrant(), state, config: baseConfig, owner: { name: "Weathervane", role: "buy" } }),
    );
    expect(stripTags(html)).toContain("Price check: up to 2% below Chainlink · 1% per token");
    expect(stripTags(html)).not.toContain("price floor");
  });

  it("names the token whose price check is off", () => {
    expect(grantPriceCheckText(makeGrant(), makeState(true), baseConfig)).toBe(
      "Price check off for WBTC. The vault does not compare these trades with Chainlink, so Farmhands bound each trade by a fresh venue quote less your slippage limit.",
    );
  });
});
