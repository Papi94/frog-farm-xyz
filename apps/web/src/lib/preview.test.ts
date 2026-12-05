import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { buildStockTraderGrants } from "@/farmhands/stockTrader";
import { formatBps, formatDuration, formatRawAmount, formatTimestamp, parseAmount } from "./format";
import { defaultFarmhandEligibility, grantStatus } from "./policy";
import {
  buildSetupPreview,
  overlappingActiveGrants,
  previewToText,
  type ExistingGrant,
  type PreviewContext,
} from "./preview";
import type { SetupInput } from "./vaultCalls";

const VAULT: Address = "0x4444444444444444444444444444444444444444";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NVDAC: Address = "0xb20000000000000000000078ee7ce2fE4908108C";
const USDC_FEED: Address = "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B";
const NVDA_FEED: Address = "0x04689a41629776563E6822F76f2e57D148d28513";
const OPERATOR: Address = "0x1111111111111111111111111111111111111111";
const ADAPTER: Address = "0x2222222222222222222222222222222222222222";

const built = buildStockTraderGrants({
  operator: OPERATOR,
  adapter: ADAPTER,
  stableToken: USDC,
  stockToken: NVDAC,
  route: { encoding: "uniswap-v3-path", fee: 3000 },
  expiry: 1_767_225_600n,
  buy: { enabled: true, maxAmountPerTrade: 100_000_000n, totalBudget: 300_000_000n, maxExecutionsPerWindow: 4, windowSeconds: 21_600 },
  sell: { enabled: true, maxAmountPerTrade: 100_000_000n, totalBudget: 100_000_000n, maxExecutionsPerWindow: 8, windowSeconds: 3_600 },
});

const setup: SetupInput = {
  adapter: ADAPTER,
  adapterEnabled: true,
  tokens: [
    {
      token: USDC,
      config: { allowed: true, oracleCheckDisabled: false, feed: USDC_FEED, maxSpreadBps: 100, maxStaleness: 90_000 },
    },
    {
      token: NVDAC,
      config: { allowed: true, oracleCheckDisabled: false, feed: NVDA_FEED, maxSpreadBps: 100, maxStaleness: 90_000 },
    },
  ],
  grants: built.map((b) => b.params),
};

const meta: Record<string, { symbol: string; decimals: number }> = {
  [USDC.toLowerCase()]: { symbol: "USDC", decimals: 6 },
  [NVDAC.toLowerCase()]: { symbol: "NVDAc", decimals: 8 },
};
const feeds: Record<string, string> = {
  [USDC_FEED.toLowerCase()]: "Chainlink USDC / USD",
  [NVDA_FEED.toLowerCase()]: "Chainlink NVDA",
};

const ctx: PreviewContext = {
  chainId: 8453,
  chainName: "Base",
  vault: VAULT,
  nowSeconds: 1_767_139_200n, // one day before expiry
  tokenMeta: (t) => meta[t.toLowerCase()],
  feedLabel: (f) => feeds[f.toLowerCase()],
  adapterLabel: (a) => (a === ADAPTER ? "Uniswap v3 adapter" : undefined),
  routesByHash: new Map<string, Hex>(built.map((b) => [b.params.routeHashes[0].toLowerCase(), b.route])),
  firstGrantId: 1n,
  floors: [{ oracleChecked: true, floor: 54_210_000n }, { error: "StalePrice(0x0468…8513)" }],
};

describe("format helpers", () => {
  it("formats bigint durations without losing seconds", () => {
    expect(formatDuration(90_061n)).toBe("25h 1m 1s");
    expect(formatDuration(86_400_000_000_000_061n)).toBe("1000000000000d 1m 1s");
    expect(formatDuration(0n)).toBe("0s");
    expect(formatDuration(61.5)).toBe("1m 1.5s");
  });

  it("formats amounts, bps, durations, and timestamps", () => {
    expect(formatRawAmount(100_000_000n, 6, "USDC")).toBe("100000000 (100 USDC)");
    expect(formatRawAmount(150_000_000n, 8, "NVDAc")).toBe("150000000 (1.5 NVDAc)");
    expect(formatRawAmount(5n, undefined)).toBe("5 (decimals unknown)");
    expect(formatBps(100)).toBe("100 bps (1.00%)");
    expect(formatBps(2500)).toBe("2500 bps (25.00%)");
    expect(formatDuration(90_000)).toBe("25h");
    expect(formatDuration(5_400)).toBe("1h 30m");
    expect(formatDuration(7 * 86_400)).toBe("7d");
    expect(formatDuration(0)).toBe("0s");
    expect(formatTimestamp(1_767_225_600n)).toBe("1767225600 (2026-01-01T00:00:00Z)");
  });

  it("parses decimal amounts strictly", () => {
    expect(parseAmount("100", 6)).toBe(100_000_000n);
    expect(parseAmount("0.5", 8)).toBe(50_000_000n);
    expect(parseAmount("0.0000001", 6)).toBeUndefined();
    expect(parseAmount("-1", 6)).toBeUndefined();
    expect(parseAmount("1e6", 6)).toBeUndefined();
    expect(parseAmount("", 6)).toBeUndefined();
  });
});

describe("setup preview", () => {
  it("describes every call and field exactly", () => {
    const preview = buildSetupPreview(setup, ctx);
    expect(preview.selector).toBe("0xac9650d8");
    expect(preview.calls.map((c) => c.signature)).toEqual([
      "setAdapter(address,bool)",
      "setTokens((address,(bool,bool,address,uint16,uint32))[])",
      "grant((address,address,address,address,uint256,uint256,uint64,uint32,uint32,bytes32[])[])",
    ]);
    const text = previewToText(preview);
    expect(text.split("\n").filter((l) => !l.includes("calldata:"))).toEqual([
      "Owner transaction on Base (chain 8453)",
      "to: 0x4444444444444444444444444444444444444444",
      "function: multicall(bytes[]) [0xac9650d8] with 3 calls",
      "",
      "Call 1 of 3: setAdapter(address,bool) [0x332f6465]",
      "  arguments",
      "    adapter: 0x2222222222222222222222222222222222222222 (Uniswap v3 adapter)",
      "    enabled: true",
      "",
      "Call 2 of 3: setTokens((address,(bool,bool,address,uint16,uint32))[]) [0x98760ad4]",
      "  settings[0]",
      `    token: ${USDC} (USDC, 6 decimals)`,
      "    allowed: true",
      "    oracleCheckDisabled: false",
      `    feed: ${USDC_FEED} (Chainlink USDC / USD)`,
      "    maxSpreadBps: 100 bps (1.00%)",
      "    maxStaleness: 90000 s (25h)",
      "  settings[1]",
      `    token: ${NVDAC} (NVDAc, 8 decimals)`,
      "    allowed: true",
      "    oracleCheckDisabled: false",
      `    feed: ${NVDA_FEED} (Chainlink NVDA)`,
      "    maxSpreadBps: 100 bps (1.00%)",
      "    maxStaleness: 90000 s (25h)",
      "",
      "Call 3 of 3: grant((address,address,address,address,uint256,uint256,uint64,uint32,uint32,bytes32[])[]) [0x494d0441]",
      "  params[0] (grant #1)",
      "    operator: 0x1111111111111111111111111111111111111111",
      "    adapter: 0x2222222222222222222222222222222222222222 (Uniswap v3 adapter)",
      `    tokenIn: ${USDC} (USDC, 6 decimals)`,
      `    tokenOut: ${NVDAC} (NVDAc, 8 decimals)`,
      "    maxAmountPerTrade: 100000000 (100 USDC)",
      "    totalBudget: 300000000 (300 USDC)",
      "    expiry: 1767225600 (2026-01-01T00:00:00Z), in 24h",
      "    maxExecutionsPerWindow: 4",
      "    windowSeconds: 21600 s (6h)",
      "    routeHashes[0]: 0x4a29a25ebc74f875f8856c43ab1f7cf6f022c7fea822b95e11a632e373ff3817 (v3 path USDC | 3000 | NVDAc = 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913000bb8b20000000000000000000078ee7ce2fe4908108c)",
      "    rate limit (GrantRateLimitSet): emits GrantRateLimitSet(1, 4, 21600): at most 4 successful executions per 6h window, up to 8 around a window boundary; reverted executions do not count",
      "    oracle floor (one max trade, now): 54210000 (0.5421 NVDAc) for 100000000 (100 USDC) in",
      "    default Farmhand: eligible",
      "  params[1] (grant #2)",
      "    operator: 0x1111111111111111111111111111111111111111",
      "    adapter: 0x2222222222222222222222222222222222222222 (Uniswap v3 adapter)",
      `    tokenIn: ${NVDAC} (NVDAc, 8 decimals)`,
      `    tokenOut: ${USDC} (USDC, 6 decimals)`,
      "    maxAmountPerTrade: 100000000 (1 NVDAc)",
      "    totalBudget: 100000000 (1 NVDAc)",
      "    expiry: 1767225600 (2026-01-01T00:00:00Z), in 24h",
      "    maxExecutionsPerWindow: 8",
      "    windowSeconds: 3600 s (1h)",
      "    routeHashes[0]: 0x635a84f3e80d343336b637f6d2192d9e4b25696039edbfe1744692f40cd6ae61 (v3 path NVDAc | 3000 | USDC = 0xb20000000000000000000078ee7ce2fe4908108c000bb8833589fcd6edb6e08f4c7c32d4f71b54bda02913)",
      "    rate limit (GrantRateLimitSet): emits GrantRateLimitSet(2, 8, 3600): at most 8 successful executions per 1h window, up to 16 around a window boundary; reverted executions do not count",
      "      ! Above the recommended 4 executions per 6h.",
      "    oracle floor (one max trade, now): unavailable: StalePrice(0x0468…8513)",
      "    default Farmhand: eligible",
      "",
    ]);
    // Every call's raw calldata and the outer multicall calldata are included.
    expect(text).toContain(`multicall calldata: ${preview.data}`);
    for (const call of preview.calls) expect(text).toContain(`  calldata: ${call.data}`);
  });

  it("notes a price check that is off, and still flags wide spreads on checked tokens", () => {
    const risky: SetupInput = {
      ...setup,
      tokens: [
        setup.tokens[0],
        { token: NVDAC, config: { ...setup.tokens[1].config, oracleCheckDisabled: true, maxSpreadBps: 300 } },
      ],
    };
    const preview = buildSetupPreview(risky, { ...ctx, floors: [{ oracleChecked: false, floor: 0n }] });
    const text = previewToText(preview);
    const note = "NVDAc: price check off. Swaps have no on-chain oracle floor; Farmhands use your slippage limit below a fresh venue quote.";
    expect(preview.warnings).toEqual([note]);
    expect(text).toContain(`WARNING: ${note}`);
    expect(text).toContain("    oracleCheckDisabled: true\n      ! Price check off: the vault sets no Chainlink floor for this token. Farmhands bound each trade by a fresh venue quote less your slippage limit.");
    // The spread only configures the on-chain check, so a token with the check off is not refused for it.
    expect(text).toContain("    maxSpreadBps: 300 bps (3.00%)\n");
    expect(text).not.toContain("maxSpreadBps: 300 bps (3.00%)\n      !");
    expect(text).toContain("    oracle floor (one max trade, now): none (price check off for a token in this grant)");
    // On Base (a mainnet) the grant's adapter is a plain one, so nothing on-chain would bound the price.
    expect(text).toContain("    default Farmhand: will refuse this grant\n      ! Blocked on mainnet: the price check is off");
    // Through an oracle-optional guarded adapter, the same grant is eligible with the slippage line.
    const adapter = risky.grants[0].adapter;
    const guarded = previewToText(buildSetupPreview(risky, { ...ctx, floors: [{ oracleChecked: false, floor: 0n }],
      guardedAdapters: [{ address: adapter, oracleRequired: false }] }));
    expect(guarded).toContain("    default Farmhand: eligible. Price check off for NVDAc; using your slippage limit of 0.5%.\n");
    expect(guarded).not.toContain("will refuse this grant");
    // Through a production-profile guard it is refused on any chain.
    const production = previewToText(buildSetupPreview(risky, { ...ctx, floors: [{ oracleChecked: false, floor: 0n }],
      guardedAdapters: [{ address: adapter, oracleRequired: true }] }));
    expect(production).toContain("    default Farmhand: will refuse this grant\n      ! This route's guarded adapter requires the Chainlink price check");
    // On a testnet the plain adapter is eligible, with the plain warning.
    const testnet = previewToText(buildSetupPreview(risky, { ...ctx, chainId: 296, floors: [{ oracleChecked: false, floor: 0n }] }));
    expect(testnet).toContain("    default Farmhand: eligible. Price check off for NVDAc; using your slippage limit of 0.5%. Testnet only:");
  });

  it("marks unknown adapters, feeds, and routes", () => {
    const text = previewToText(
      buildSetupPreview(setup, {
        ...ctx,
        adapterLabel: () => undefined,
        feedLabel: () => undefined,
        routesByHash: new Map(),
        floors: undefined,
      }),
    );
    expect(text).toContain("! Adapter is not in this chain's configuration. Verify the deployment.");
    expect(text).toContain("! Feed is not in this chain's configuration. Verify it quotes this token in USD.");
    expect(text).toContain("(route bytes not known to this UI)");
    expect(text).toContain("oracle floor (one max trade, now): not simulated");
  });

  it("names the GrantRateLimitSet event without a known grant id", () => {
    const text = previewToText(buildSetupPreview(setup, { ...ctx, firstGrantId: undefined }));
    expect(text).toContain("emits GrantRateLimitSet(<new grant id>, 4, 21600)");
  });
});

describe("duplicate grants", () => {
  const existing = (id: bigint, patch: Partial<ExistingGrant> = {}): ExistingGrant => ({
    id,
    operator: OPERATOR,
    adapter: ADAPTER,
    tokenIn: USDC,
    tokenOut: NVDAC,
    expiry: ctx.nowSeconds + 3600n,
    revoked: false,
    ...patch,
  });

  it("flags a new grant that repeats an active grant for the same operator and pair", () => {
    const preview = buildSetupPreview(setup, { ...ctx, existingGrants: [existing(7n)] });
    const text = previewToText(preview);
    expect(preview.warnings).toEqual([
      "params[0] duplicates active grant #7: the operator's total budget for USDC -> NVDAc would add up.",
    ]);
    expect(text).toContain(
      "    existing active grants: #7 (same operator, adapter, tokenIn and tokenOut)\n      ! This adds a second, independent per-trade cap and budget for the same operator and pair.",
    );
  });

  it("ignores revoked, expired, and different grants", () => {
    const others = [
      existing(2n, { revoked: true }),
      existing(3n, { expiry: ctx.nowSeconds - 1n }),
      existing(4n, { operator: "0x3333333333333333333333333333333333333333" }),
      existing(5n, { tokenIn: NVDAC, tokenOut: USDC, adapter: "0x5555555555555555555555555555555555555555" }),
    ];
    const preview = buildSetupPreview(setup, { ...ctx, existingGrants: others });
    expect(preview.warnings).toEqual([]);
    expect(previewToText(preview)).not.toContain("existing active grants");
    // A grant at exactly its expiry can still execute, so it still counts as active.
    expect(overlappingActiveGrants(setup.grants[0], [existing(6n, { expiry: ctx.nowSeconds })], ctx.nowSeconds)).toHaveLength(1);
  });
});

describe("grant status and default Farmhand eligibility", () => {
  const now = 1_000n;
  it("reports active, expired, and revoked grants like FrogVault.execute", () => {
    expect(grantStatus({ revoked: false, expiry: now }, now)).toBe("active");
    expect(grantStatus({ revoked: false, expiry: now - 1n }, now)).toBe("expired");
    expect(grantStatus({ revoked: true, expiry: now + 100n }, now)).toBe("revoked");
  });

  it("accepts whitelisted tokens, with checked ones at or below the default spread and unchecked ones noted", () => {
    const ok = { allowed: true, oracleCheckDisabled: false, maxSpreadBps: 100 };
    expect(defaultFarmhandEligibility([{ label: "USDC", config: ok }, { label: "NVDAc", config: ok }])).toEqual({
      eligible: true,
      reasons: [],
      notes: [],
    });
    expect(
      defaultFarmhandEligibility([
        { label: "USDC", config: undefined },
        { label: "NVDAc", config: { ...ok, allowed: false } },
      ]).reasons,
    ).toEqual(["USDC is not whitelisted.", "NVDAc is not whitelisted."]);
    expect(defaultFarmhandEligibility([{ label: "NVDAc", config: { ...ok, maxSpreadBps: 101 } }]).eligible).toBe(false);
    // Price check off: eligible, with the slippage line; its spread no longer matters.
    expect(defaultFarmhandEligibility([{ label: "NVDAc", config: { ...ok, oracleCheckDisabled: true, maxSpreadBps: 2500 } }], 120)).toEqual({
      eligible: true,
      reasons: [],
      notes: ["Price check off for NVDAc; using your slippage limit of 1.2%."],
    });
  });

  it("applies the price-bound rule to a price-check-off grant when its route is given", () => {
    const off = { allowed: true, oracleCheckDisabled: true, maxSpreadBps: 100 };
    const ok = { ...off, oracleCheckDisabled: false };
    const adapter = "0x00000000000000000000000000000000000ada01";
    const tokens = [{ label: "USDC", config: ok }, { label: "NVDAc", config: off }];
    const slippage = "Price check off for NVDAc; using your slippage limit of 0.5%.";
    // Mainnet, plain adapter: not eligible, unbounded-price.
    expect(defaultFarmhandEligibility(tokens, undefined, { chainId: 8453, adapter, guardedAdapters: [] })).toMatchObject({
      eligible: false, checkOff: "unbounded-price", reasons: [expect.stringMatching(/^Blocked on mainnet/)],
    });
    // Testnet, plain adapter: eligible with the plain warning.
    expect(defaultFarmhandEligibility(tokens, undefined, { chainId: 296, adapter, guardedAdapters: [] })).toMatchObject({
      eligible: true, checkOff: "unbounded-price", notes: [slippage, expect.stringMatching(/^Testnet only/)],
    });
    // Production-profile guard: not eligible on any chain.
    for (const chainId of [8453, 296]) {
      expect(defaultFarmhandEligibility(tokens, undefined, { chainId, adapter, guardedAdapters: [{ address: adapter, oracleRequired: true }] }))
        .toMatchObject({ eligible: false, checkOff: "oracle-check-required",
          reasons: ["This route's guarded adapter requires the Chainlink price check; turn the check on for this token."] });
    }
    // Oracle-optional guard: eligible with the slippage line only.
    expect(defaultFarmhandEligibility(tokens, undefined, { chainId: 8453, adapter, guardedAdapters: [{ address: adapter, oracleRequired: false }] }))
      .toEqual({ eligible: true, reasons: [], notes: [slippage], checkOff: "guard-twap" });
    // Checks on: the route does not matter.
    expect(defaultFarmhandEligibility([{ label: "USDC", config: ok }], undefined, { chainId: 8453, adapter, guardedAdapters: [] }))
      .toEqual({ eligible: true, reasons: [], notes: [] });
  });
});
