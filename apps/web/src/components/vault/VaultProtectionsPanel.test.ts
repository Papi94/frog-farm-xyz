import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { baseConfig, baseSepoliaConfig, hederaTestnetConfig } from "@/config/chains";
import type { VaultState } from "@/lib/chainReads";
import { DEFAULT_GUARD_CONFIG } from "@/lib/guardSettings";
import {
  ALWAYS_ON_PROTECTIONS,
  CHAINLINK_OFF_GUARDED_LINE,
  CHAINLINK_OFF_PLAIN_MAINNET_LINE,
  CHAINLINK_OFF_PLAIN_TESTNET_LINE,
  POOL_SAFETY_UNAVAILABLE_LINE,
  applyProtectionPreset,
  buildProtectionsPlan,
  createProtectionsDraft,
  decodeProtectionsTransaction,
  detectProtectionChoice,
  type GuardProbeState,
} from "@/lib/protections";
import { TakeProfitBar } from "@/components/plan/TakeProfitBar";
import { VaultProtectionsView, type VaultProtectionsViewProps } from "./VaultProtectionsPanel";

const VAULT = "0x4444444444444444444444444444444444444444" as Address;
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const GUARDED_ADAPTER = "0x9999999999999999999999999999999999999999" as Address;

const baseVault: VaultState = {
  address: VAULT,
  owner: OWNER,
  nextGrantId: 2n,
  grants: [],
  omittedGrants: 0n,
  nowSeconds: 1_767_000_000n,
  adapters: [{ address: GUARDED_ADAPTER, enabled: true }],
  tokens: [
    {
      address: baseConfig.tokens[0].address,
      symbol: "USDC",
      decimals: 6,
      balance: 1_000_000_000n,
      config: {
        allowed: true,
        oracleCheckDisabled: false,
        feed: baseConfig.tokens[0].feed!.address,
        maxSpreadBps: 100,
        maxStaleness: 90_000,
      },
    },
    {
      address: baseConfig.tokens[1].address,
      symbol: "NVDAc",
      decimals: 8,
      balance: 500_000_000n,
      config: {
        allowed: true,
        oracleCheckDisabled: false,
        feed: baseConfig.tokens[1].feed!.address,
        maxSpreadBps: 100,
        maxStaleness: 90_000,
      },
    },
  ],
};

const hederaVault: VaultState = {
  address: VAULT,
  owner: OWNER,
  nextGrantId: 2n,
  grants: [],
  omittedGrants: 0n,
  nowSeconds: 1_767_000_000n,
  adapters: [{ address: hederaTestnetConfig.adapters[0].address, enabled: true }],
  tokens: [
    {
      address: hederaTestnetConfig.tokens[0].address,
      symbol: "tUSDC",
      decimals: 6,
      balance: 1_000_000_000n,
      config: {
        allowed: true,
        oracleCheckDisabled: false,
        feed: hederaTestnetConfig.tokens[0].feed!.address,
        maxSpreadBps: 100,
        maxStaleness: 90_000,
      },
    },
    {
      address: hederaTestnetConfig.tokens[1].address,
      symbol: "tWBTC",
      decimals: 8,
      balance: 25_000_000n,
      config: {
        allowed: true,
        oracleCheckDisabled: false,
        feed: hederaTestnetConfig.tokens[1].feed!.address,
        maxSpreadBps: 100,
        maxStaleness: 90_000,
      },
    },
  ],
};

const activeGuard: GuardProbeState = {
  status: "active",
  adapter: GUARDED_ADAPTER,
  label: "Guarded Uniswap v3 adapter",
  settings: { config: { ...DEFAULT_GUARD_CONFIG }, isDefault: true },
};

const comingGuard: GuardProbeState = {
  status: "coming",
  plainAdapterLabel: "OracleSwapAdapter · testnet",
  detail: `${POOL_SAFETY_UNAVAILABLE_LINE}. Your vault currently uses OracleSwapAdapter · testnet.`,
};

const noop = () => {};

function baseViewProps(
  overrides: Partial<VaultProtectionsViewProps> = {},
): VaultProtectionsViewProps {
  const config = overrides.config ?? baseConfig;
  const state = overrides.state ?? baseVault;
  const guardProbe = overrides.guardProbe ?? activeGuard;
  const draft = overrides.draft ?? createProtectionsDraft(config, state, guardProbe);
  const built = buildProtectionsPlan({ config, state, guardProbe, draft });
  const decoded = built.plan ? decodeProtectionsTransaction(built.plan, state.address) : undefined;
  return {
    config,
    state,
    guardProbe,
    draft,
    choice: detectProtectionChoice(draft, guardProbe.status === "active"),
    customExpanded: false,
    hasChanges: built.hasChanges,
    issues: built.issues,
    plan: built.plan,
    decodedMatches: Boolean(decoded?.matchesReview),
    simulation: { status: "idle" },
    canSign: true,
    ownerActions: true,
    txState: { status: "idle" },
    txBusy: false,
    walletCancelled: false,
    onSelectPreset: noop,
    onSelectCustom: noop,
    onUpdateToken: noop,
    onUpdateGuard: noop,
    onResetGuardToDefaults: noop,
    onDiscardChanges: noop,
    onSimulate: noop,
    onSign: noop,
    ...overrides,
  };
}

it("hides the token's oracle opt-out when the vault requires Chainlink", () => {
  const toggle = 'aria-label="Chainlink price check for USDC"';
  const legacy = renderToStaticMarkup(createElement(VaultProtectionsView, baseViewProps()));
  const required = renderToStaticMarkup(createElement(VaultProtectionsView,
    baseViewProps({ state: { ...baseVault, requireOracle: true } })));
  expect(legacy).toContain(toggle);
  expect(required).not.toContain(toggle);
});

describe("VaultProtectionsView", () => {
  it("renders presets, Chainlink rules, Base sequencer line, guarded Uniswap max slippage, and all 5 always-on rules", () => {
    const html = renderToStaticMarkup(createElement(VaultProtectionsView, baseViewProps()));

    expect(html).toContain("Strict");
    expect(html).toContain("Standard");
    expect(html).toContain("Relaxed");
    expect(html).toContain("Custom");
    // One price check figure for the pair, from the same token settings the vault enforces.
    expect(html).toContain("It is not a guarantee: a price feed can be stale. Your limits apply either way.");
    expect(html).toContain("pair is the sum of both tokens, here up to 2% below Chainlink.");
    expect(html).toContain("An extra layer against bad fills. Your limits apply either way.");
    expect(html).toContain("Presets set how strict the price check is.");
    expect(html).not.toContain("Enforced on-chain by your vault before every swap.");
    expect(html).toContain("adds up to 1% to the price check.");
    expect(html).toContain("Refuse prices older than 25 hours.");
    expect(html).toContain("This feed updates at least once a day.");
    expect(html).toContain("Price check: up to 2% below Chainlink · 1% per token");
    expect(html).not.toContain("up to 25%");
    expect(html).not.toContain("Pair total");
    expect(html).not.toContain("Vault invariants");
    expect(html).not.toContain("Presets keep Chainlink");
    expect(html).toContain("Pause if the Base sequencer is down");
    expect(html).toContain("Max slippage");
    expect(html).toContain("Default is 0.5%, max is 5%.");
    expect(html).toContain("Pool manipulation guard");
    expect(html).toContain("Pool live price vs Chainlink");
    for (const line of ALWAYS_ON_PROTECTIONS) {
      expect(html).toContain(line);
    }
  });

  it("shows conditional honest Chainlink-off copy for guarded vs plain testnet vs plain mainnet adapters, with zero opt-out confirmation friction", () => {
    const initial = createProtectionsDraft(baseConfig, baseVault, activeGuard);
    const withOff = {
      ...initial,
      tokens: initial.tokens.map((t, i) => (i === 1 ? { ...t, chainlinkEnabled: false } : t)),
    };
    const guardedHtml = renderToStaticMarkup(createElement(VaultProtectionsView, baseViewProps({ draft: withOff })));

    expect(guardedHtml).toContain(CHAINLINK_OFF_GUARDED_LINE);
    expect(guardedHtml).toContain("Chainlink price check: Off");
    expect(guardedHtml).toContain("Valuation feed · Chainlink Coinbase NVDA token / USD");
    expect(guardedHtml).not.toContain("I understand");
    expect(guardedHtml).not.toContain("will not trade");
    // The off state never says an agent refuses to trade; the section intro's "refuses trades" is the vault's check.
    expect(guardedHtml).not.toMatch(/(Farmhands?|agents?) (will |would )?refuse/i);

    const hederaInitial = createProtectionsDraft(hederaTestnetConfig, hederaVault, comingGuard);
    const hederaWithOff = {
      ...hederaInitial,
      tokens: hederaInitial.tokens.map((t, i) => (i === 1 ? { ...t, chainlinkEnabled: false } : t)),
    };
    const plainTestnetHtml = renderToStaticMarkup(
      createElement(
        VaultProtectionsView,
        baseViewProps({
          config: hederaTestnetConfig,
          state: hederaVault,
          guardProbe: comingGuard,
          draft: hederaWithOff,
        }),
      ),
    );
    expect(plainTestnetHtml).toContain(CHAINLINK_OFF_PLAIN_TESTNET_LINE.replace("'", "&#x27;"));
    expect(plainTestnetHtml).not.toContain(CHAINLINK_OFF_GUARDED_LINE);

    const plainMainnetHtml = renderToStaticMarkup(
      createElement(
        VaultProtectionsView,
        baseViewProps({
          config: baseConfig,
          state: baseVault,
          guardProbe: comingGuard,
          draft: withOff,
        }),
      ),
    );
    expect(plainMainnetHtml).toContain(CHAINLINK_OFF_PLAIN_MAINNET_LINE.replace("'", "&#x27;"));
    expect(plainMainnetHtml).not.toContain(CHAINLINK_OFF_GUARDED_LINE);
  });

  it("keeps disallowed tokens read-only and never opens with unsaved re-whitelist changes, and warns on Relaxed above Farmhand limits", () => {
    const disallowedVault: VaultState = {
      ...hederaVault,
      tokens: hederaVault.tokens.map((token) => ({
        ...token,
        config: { ...token.config, allowed: false },
      })),
    };
    const htmlDisallowed = renderToStaticMarkup(
      createElement(
        VaultProtectionsView,
        baseViewProps({
          config: hederaTestnetConfig,
          state: disallowedVault,
          guardProbe: comingGuard,
        }),
      ),
    );
    expect(htmlDisallowed).toContain("No tokens are allowed in this vault yet.");
    expect(htmlDisallowed).toContain('data-testid="protections-disallowed-tokens"');
    expect(htmlDisallowed).toContain("Not allowed");
    expect(htmlDisallowed).toContain("Up to date");
    expect(htmlDisallowed).not.toContain('role="switch"');

    const relaxed = applyProtectionPreset(createProtectionsDraft(baseConfig, baseVault, activeGuard), "relaxed");
    const relaxedHtml = renderToStaticMarkup(createElement(VaultProtectionsView, baseViewProps({ draft: relaxed })));
    expect(relaxedHtml).toContain("Farmhands won&#x27;t trade");
    expect(relaxedHtml).not.toContain("Hosted Farmhands");
    expect(relaxedHtml).toContain("Hosted Farmhand limit warning");
  });

  it("shows an honest unavailable state on plain adapters with zero fake pool safety inputs or toggles", () => {
    const html = renderToStaticMarkup(
      createElement(
        VaultProtectionsView,
        baseViewProps({
          config: hederaTestnetConfig,
          state: hederaVault,
          guardProbe: comingGuard,
        }),
      ),
    );

    // Hedera has no Uniswap route: the tab names the demo swap venue and never implies a Uniswap plan.
    expect(html).toContain('data-testid="swap-venue"');
    // The demo venue fills below the oracle by its own spread; without the live read the copy names that spread.
    expect(html).toContain("Demo swap, not a DEX");
    expect(html).toContain("the Chainlink price less its set spread");
    expect(html).not.toContain("Fills at the Chainlink price.");
    const withSpread = renderToStaticMarkup(
      createElement(
        VaultProtectionsView,
        baseViewProps({ config: hederaTestnetConfig, state: hederaVault, guardProbe: comingGuard, venueSpreadBps: 50 }),
      ),
    );
    expect(withSpread).toContain("the Chainlink price less 50 bps");
    // The Custom card matches the per-token field range: 5% per token, 10% for the pair. Never 25%.
    expect(html).toContain("Price check: up to 10% below Chainlink · 5% per token");
    expect(html).toContain("0% to 5% for this token.");
    expect(html).not.toContain("up to 25%");
    expect(html).not.toContain('data-testid="pool-safety-coming"');
    expect(html).not.toContain("Max slippage · Uniswap");
    expect(html).not.toContain("Plain adapter");
    expect(html).not.toContain("Pause if the Base sequencer is down");
    expect(html).not.toContain("Check pool live price against recent average");
    expect(html).not.toContain("Max slippage quick choices");
  });

  it("says pool safety checks are not deployed yet on a Uniswap chain without the guarded adapter", () => {
    const html = renderToStaticMarkup(
      createElement(
        VaultProtectionsView,
        baseViewProps({ config: { ...baseSepoliaConfig, guardedAdapters: [] }, guardProbe: comingGuard }),
      ),
    );
    expect(html).toContain('data-testid="pool-safety-coming"');
    expect(html).toContain("Pool safety checks: not deployed yet.");
    expect(html).not.toContain('data-testid="swap-venue"');
    expect(html).not.toContain("Coming");
    expect(html).toContain("Always on");
    expect(html).toContain("5 vault rules");
  });

  it("says the guard is deployed but not turned on for a Base Sepolia vault that does not use it", () => {
    const html = renderToStaticMarkup(
      createElement(VaultProtectionsView, baseViewProps({ config: baseSepoliaConfig, guardProbe: comingGuard })),
    );
    expect(html).toContain('data-testid="pool-safety-coming"');
    expect(html).toContain("Pool safety checks: not turned on for this vault.");
    expect(html).toContain("The guarded Uniswap adapter is deployed on Base Sepolia");
    expect(html).toContain("applies only to trades through the guarded Uniswap adapter");
    expect(html).toContain("Turn on the guarded adapter in Adapters");
    expect(html).not.toContain("not deployed yet");
  });

  it("renders TakeProfitBar as Not priced and names the token when valuation is not-priced", () => {
    const html = renderToStaticMarkup(
      createElement(TakeProfitBar, {
        asset: {
          asset: { address: hederaTestnetConfig.tokens[1].address, symbol: "tWBTC", decimals: 8 },
          stable: { address: hederaTestnetConfig.tokens[0].address, symbol: "tUSDC", decimals: 6 },
          price: null,
          book: {
            fills: 1,
            fingerprint: "0x1111111111111111111111111111111111111111111111111111111111111111",
            units: "1000000",
            cost: "100000000",
            bought: "1000000",
            sold: "0",
            realized: "0",
            avgCostE8: "10000000000",
            basisE8: "10000000000",
            valueE8: null,
            upBps: null,
            resultSinceHireUsdE6: "0",
            vaultHoldsRaw: "1000000",
            oversell: false,
          },
          takeProfit: { upPct: 20, targetBps: "2000", reached: false, finished: false, sellAmountRaw: "500000" },
        },
        valuation: { kind: "not-priced", tokenSymbol: "tWBTC", reason: "no-feed" },
      }),
    );

    expect(html).toContain("Not priced");
    expect(html).toContain("Not priced · tWBTC");
    expect(html).not.toContain("Price unavailable right now");
  });

  it("renders WalletPreview, exact decoded fine print, and gates signing on verified simulation", () => {
    const strict = applyProtectionPreset(
      createProtectionsDraft(baseConfig, baseVault, activeGuard),
      "strict",
    );
    const built = buildProtectionsPlan({
      config: baseConfig,
      state: baseVault,
      guardProbe: activeGuard,
      draft: strict,
    });
    const dataKey = `${built.plan!.to.toLowerCase()}:${built.plan!.data}`;

    const readyHtml = renderToStaticMarkup(
      createElement(
        VaultProtectionsView,
        baseViewProps({
          draft: strict,
          simulation: { status: "ok", dataKey },
          estimatedFee: "0.0004 ETH",
        }),
      ),
    );
    expect(readyHtml).toContain("Before your wallet opens");
    expect(readyHtml).toContain("Read the fine print · exact decoded call");
    expect(readyHtml).toContain(built.plan!.data);
    expect(readyHtml).toContain("0.0004 ETH");
    expect(readyHtml).not.toMatch(/disabled=""[^>]*>[^<]*Sign protection update/);

    const mismatchHtml = renderToStaticMarkup(
      createElement(
        VaultProtectionsView,
        baseViewProps({
          draft: strict,
          decodedMatches: false,
          simulation: { status: "ok", dataKey },
        }),
      ),
    );
    expect(mismatchHtml).toContain("did not match the reviewed settings. Signing is blocked.");
  });
});
