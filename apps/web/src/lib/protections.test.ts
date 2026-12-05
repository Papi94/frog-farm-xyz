import type { Address, PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import { baseConfig, hederaTestnetConfig } from "@/config/chains";
import type { VaultState } from "./chainReads";
import { DEFAULT_GUARD_CONFIG, GUARD_BOUNDS, validateGuardConfig } from "./guardSettings";
import { ORACLE_CHECK_REQUIRED_TEXT } from "./priceCheck";
import {
  ALWAYS_ON_PROTECTIONS,
  CHAINLINK_OFF_GUARDED_LINE,
  CHAINLINK_OFF_LINE,
  CHAINLINK_OFF_PLAIN_MAINNET_LINE,
  CHAINLINK_OFF_PLAIN_TESTNET_LINE,
  PROTECTION_PRESETS,
  applyProtectionPreset,
  bpsToPercentInput,
  buildProtectionsPlan,
  chainlinkOffLine,
  createProtectionsDraft,
  decodeProtectionsTransaction,
  detectProtectionChoice,
  formatBpsPercent,
  parsePercentToBps,
  probeVaultGuardSettings,
  tokensExceedingHostedFarmhandLimits,
  type GuardProbeState,
} from "./protections";

const VAULT = "0x4444444444444444444444444444444444444444" as Address;
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const GUARDED_ADAPTER = "0x9999999999999999999999999999999999999999" as Address;

const baseVaultState: VaultState = {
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

const activeGuardProbe: GuardProbeState = {
  status: "active",
  adapter: GUARDED_ADAPTER,
  label: "Guarded Uniswap v3 adapter",
  settings: { config: { ...DEFAULT_GUARD_CONFIG }, isDefault: true },
};

const comingGuardProbe: GuardProbeState = {
  status: "coming",
  plainAdapterLabel: "OracleSwapAdapter · testnet",
  detail: "Pool safety checks are coming for Hedera testnet. Your vault currently uses OracleSwapAdapter · testnet.",
};

describe("protections formatting and parsing", () => {
  it("formats and parses basis points cleanly without false precision", () => {
    expect(formatBpsPercent(50)).toBe("0.5%");
    expect(formatBpsPercent(100)).toBe("1%");
    expect(formatBpsPercent(25)).toBe("0.25%");
    expect(formatBpsPercent(500)).toBe("5%");
    expect(bpsToPercentInput(50)).toBe("0.5");
    expect(bpsToPercentInput(100)).toBe("1");

    expect(parsePercentToBps("0.5")).toBe(50);
    expect(parsePercentToBps("0.5%")).toBe(50);
    expect(parsePercentToBps("5")).toBe(500);
    expect(parsePercentToBps("0.25")).toBe(25);
    expect(parsePercentToBps("0.123")).toBeUndefined();
    expect(parsePercentToBps("-1")).toBeUndefined();
    expect(parsePercentToBps("")).toBeUndefined();
  });

  it("keeps all presets inside contract hard bounds with every protection check enabled", () => {
    for (const preset of PROTECTION_PRESETS) {
      expect(preset.guard.twapCheckDisabled).toBe(false);
      expect(preset.guard.oracleCheckDisabled).toBe(false);
      expect(validateGuardConfig(preset.guard)).toEqual({});
      expect(preset.guard.maxSlippageBps).toBeGreaterThanOrEqual(GUARD_BOUNDS.maxSlippageBps.min);
      expect(preset.guard.maxSlippageBps).toBeLessThanOrEqual(GUARD_BOUNDS.maxSlippageBps.max);
      expect(preset.maxSpreadBps).toBeLessThanOrEqual(200);
    }
    expect(ALWAYS_ON_PROTECTIONS).toHaveLength(5);
    expect(CHAINLINK_OFF_LINE).toBe(CHAINLINK_OFF_GUARDED_LINE);
    expect(chainlinkOffLine({ guardActive: true, testnet: false })).toBe(CHAINLINK_OFF_GUARDED_LINE);
    expect(chainlinkOffLine({ guardActive: true, testnet: false, oracleRequired: true })).toBe(ORACLE_CHECK_REQUIRED_TEXT);
    expect(chainlinkOffLine({ guardActive: false, testnet: true })).toBe(CHAINLINK_OFF_PLAIN_TESTNET_LINE);
    expect(chainlinkOffLine({ guardActive: false, testnet: true })).not.toContain("and the pool safety checks");
    expect(chainlinkOffLine({ guardActive: false, testnet: false })).toBe(CHAINLINK_OFF_PLAIN_MAINNET_LINE);
    expect(chainlinkOffLine({ guardActive: false, testnet: false })).toContain("mainnet plans block");
  });
});

describe("protections presets and transaction plans", () => {
  it("recognizes Standard initially, switches cleanly across Strict / Relaxed / Custom, and produces one multicall tx", () => {
    const initial = createProtectionsDraft(baseConfig, baseVaultState, activeGuardProbe);
    expect(detectProtectionChoice(initial, true)).toBe("standard");
    expect(
      buildProtectionsPlan({
        config: baseConfig,
        state: baseVaultState,
        guardProbe: activeGuardProbe,
        draft: initial,
      }),
    ).toEqual({ issues: [], hasChanges: false });

    const strict = applyProtectionPreset(initial, "strict");
    expect(detectProtectionChoice(strict, true)).toBe("strict");
    const strictBuilt = buildProtectionsPlan({
      config: baseConfig,
      state: baseVaultState,
      guardProbe: activeGuardProbe,
      draft: strict,
    });
    expect(strictBuilt.issues).toEqual([]);
    expect(strictBuilt.hasChanges).toBe(true);
    expect(strictBuilt.plan?.kind).toBe("multicall");
    expect(strictBuilt.plan?.to).toBe(VAULT);
    expect(strictBuilt.plan?.changedTokens).toHaveLength(2);
    expect(strictBuilt.plan?.guardUpdate?.config.maxSlippageBps).toBe(25);

    const decoded = decodeProtectionsTransaction(strictBuilt.plan!, VAULT);
    expect(decoded?.matchesReview).toBe(true);
    expect(decoded?.kind).toBe("multicall");
    expect(decoded?.tokenSettings.map((t) => t.config.maxSpreadBps)).toEqual([50, 50]);
    expect(decoded?.guardUpdate?.config?.maxSlippageBps).toBe(25);
    expect(decoded?.guardUpdate?.config?.twapWindow).toBe(600);

    const relaxed = applyProtectionPreset(initial, "relaxed");
    expect(detectProtectionChoice(relaxed, true)).toBe("relaxed");
    expect(tokensExceedingHostedFarmhandLimits(baseConfig, initial)).toEqual([]);
    expect(tokensExceedingHostedFarmhandLimits(baseConfig, strict)).toEqual([]);
    expect(tokensExceedingHostedFarmhandLimits(baseConfig, relaxed)).toEqual(["USDC", "NVDAc"]);
  });

  it("never changes allowed from Protections when a vault has disallowed tokens", () => {
    const allDisallowedState: VaultState = {
      ...baseVaultState,
      tokens: baseVaultState.tokens.map((token) => ({
        ...token,
        config: { ...token.config, allowed: false },
      })),
    };
    const initial = createProtectionsDraft(baseConfig, allDisallowedState, comingGuardProbe);
    expect(initial.tokens.every((t) => !t.allowed && !t.onChainAllowed)).toBe(true);
    expect(
      buildProtectionsPlan({
        config: baseConfig,
        state: allDisallowedState,
        guardProbe: comingGuardProbe,
        draft: initial,
      }),
    ).toEqual({ issues: [], hasChanges: false });

    // Even if a draft mutates allowed=true on disallowed tokens or edits their fields, Protections never re-whitelists them.
    const mutated = {
      ...initial,
      tokens: initial.tokens.map((t) => ({ ...t, allowed: true, maxSpreadPct: "0.5" })),
    };
    expect(
      buildProtectionsPlan({
        config: baseConfig,
        state: allDisallowedState,
        guardProbe: comingGuardProbe,
        draft: mutated,
      }),
    ).toEqual({ issues: [], hasChanges: false });

    // On a mixed vault, only allowed tokens can be edited and allowed stays strictly true.
    const mixedState: VaultState = {
      ...baseVaultState,
      tokens: baseVaultState.tokens.map((token, idx) =>
        idx === 1 ? { ...token, config: { ...token.config, allowed: false } } : token,
      ),
    };
    const mixedDraft = createProtectionsDraft(baseConfig, mixedState, comingGuardProbe);
    expect(mixedDraft.tokens.map((t) => t.allowed)).toEqual([true, false]);
    const editedMixed = {
      ...mixedDraft,
      tokens: mixedDraft.tokens.map((t, idx) =>
        idx === 0 ? { ...t, maxSpreadPct: "0.5", allowed: false } : { ...t, allowed: true, maxSpreadPct: "0.5" },
      ),
    };
    const mixedPlan = buildProtectionsPlan({
      config: baseConfig,
      state: mixedState,
      guardProbe: comingGuardProbe,
      draft: editedMixed,
    });
    expect(mixedPlan.issues).toEqual([]);
    expect(mixedPlan.plan?.changedTokens).toHaveLength(1);
    expect(mixedPlan.plan?.changedTokens[0].token.toLowerCase()).toBe(baseConfig.tokens[0].address.toLowerCase());
    expect(mixedPlan.plan?.changedTokens[0].config.allowed).toBe(true);
    expect(mixedPlan.plan?.changedTokens[0].config.maxSpreadBps).toBe(50);
  });

  it("toggles Chainlink off per token with no double-confirmation friction and produces one setTokens tx", () => {
    const initial = createProtectionsDraft(baseConfig, baseVaultState, comingGuardProbe);
    const toggled = {
      ...initial,
      tokens: initial.tokens.map((row, idx) =>
        idx === 1 ? { ...row, chainlinkEnabled: false } : row,
      ),
    };
    expect(detectProtectionChoice(toggled, false)).toBe("custom");

    const built = buildProtectionsPlan({
      config: baseConfig,
      state: baseVaultState,
      guardProbe: comingGuardProbe,
      draft: toggled,
    });
    expect(built.issues).toEqual([]);
    expect(built.plan?.kind).toBe("setTokens");
    expect(built.plan?.to).toBe(VAULT);
    expect(built.plan?.changedTokens).toHaveLength(1);
    expect(built.plan?.changedTokens[0].config.oracleCheckDisabled).toBe(true);
    // Plain mainnet adapter decoded row must honestly state no pool safety checks and mainnet blocking.
    expect(built.plan?.decodedRows.some(([, value]) => value.includes(CHAINLINK_OFF_PLAIN_MAINNET_LINE))).toBe(true);
    expect(built.plan?.decodedRows.some(([, value]) => value.includes(CHAINLINK_OFF_GUARDED_LINE))).toBe(false);
    // Preserves the token's feed so toggling back on later restores it seamlessly.
    expect(built.plan?.changedTokens[0].config.feed).toBe(baseConfig.tokens[1].feed!.address);

    const guardedBuilt = buildProtectionsPlan({
      config: baseConfig,
      state: baseVaultState,
      guardProbe: activeGuardProbe,
      draft: toggled,
    });
    expect(guardedBuilt.plan?.decodedRows.some(([, value]) => value.includes(CHAINLINK_OFF_GUARDED_LINE))).toBe(true);

    const decoded = decodeProtectionsTransaction(built.plan!, VAULT);
    expect(decoded?.matchesReview).toBe(true);
    expect(decoded?.tokenSettings[0].config.oracleCheckDisabled).toBe(true);
  });

  it("validates max slippage bounds (0.01% to 5%) and builds a direct setGuardConfig tx when only guard settings change", () => {
    const initial = createProtectionsDraft(baseConfig, baseVaultState, activeGuardProbe);
    const tooHigh = {
      ...initial,
      guard: { ...initial.guard, maxSlippagePct: "5.5" },
    };
    const rejected = buildProtectionsPlan({
      config: baseConfig,
      state: baseVaultState,
      guardProbe: activeGuardProbe,
      draft: tooHigh,
    });
    expect(rejected.plan).toBeUndefined();
    expect(rejected.issues.some((i) => i.field === "maxSlippagePct")).toBe(true);

    const updated = {
      ...initial,
      guard: { ...initial.guard, maxSlippagePct: "1.25" },
    };
    const built = buildProtectionsPlan({
      config: baseConfig,
      state: baseVaultState,
      guardProbe: activeGuardProbe,
      draft: updated,
    });
    expect(built.issues).toEqual([]);
    expect(built.plan?.kind).toBe("setGuardConfig");
    expect(built.plan?.to).toBe(GUARDED_ADAPTER);
    const decoded = decodeProtectionsTransaction(built.plan!, VAULT);
    expect(decoded?.matchesReview).toBe(true);
    expect(decoded?.guardUpdate?.config?.maxSlippageBps).toBe(125);
  });

  it("refuses mismatched calldata in decodeProtectionsTransaction", () => {
    const initial = createProtectionsDraft(baseConfig, baseVaultState, activeGuardProbe);
    const strict = applyProtectionPreset(initial, "strict");
    const built = buildProtectionsPlan({
      config: baseConfig,
      state: baseVaultState,
      guardProbe: activeGuardProbe,
      draft: strict,
    });
    const tampered = {
      ...built.plan!,
      guardUpdate: {
        ...built.plan!.guardUpdate!,
        config: { ...built.plan!.guardUpdate!.config, maxSlippageBps: 499 },
      },
    };
    expect(decodeProtectionsTransaction(tampered, VAULT)?.matchesReview).toBe(false);
  });
});

describe("probeVaultGuardSettings", () => {
  it("returns coming with zero RPC calls for Hedera OracleSwapAdapter vaults", async () => {
    const readContract = vi.fn();
    const hederaVault: VaultState = {
      ...baseVaultState,
      adapters: [{ address: hederaTestnetConfig.adapters[0].address, enabled: true }],
    };
    const probe = await probeVaultGuardSettings(
      { readContract } as unknown as Pick<PublicClient, "readContract">,
      hederaTestnetConfig,
      hederaVault,
    );
    expect(readContract).not.toHaveBeenCalled();
    expect(probe.status).toBe("coming");
  });

  it("returns active when an enabled adapter responds to guardSettings", async () => {
    const readContract = vi.fn(({ functionName }: { functionName: string }) =>
      functionName === "oracleRequired"
        ? Promise.resolve(false)
        : Promise.resolve([DEFAULT_GUARD_CONFIG, true]),
    );
    const probe = await probeVaultGuardSettings(
      { readContract } as unknown as Pick<PublicClient, "readContract">,
      baseConfig,
      baseVaultState,
    );
    expect(readContract).toHaveBeenCalledTimes(2);
    expect(probe).toEqual({
      status: "active",
      adapter: GUARDED_ADAPTER,
      label: "Adapter not in this chain's config",
      settings: { config: DEFAULT_GUARD_CONFIG, isDefault: true },
      profile: { oracleRequired: false },
    });
  });

  it("returns coming when a plain UniswapV3Adapter reverts on guardSettings", async () => {
    const readContract = vi.fn().mockRejectedValue(new Error("execution reverted"));
    const probe = await probeVaultGuardSettings(
      { readContract } as unknown as Pick<PublicClient, "readContract">,
      baseConfig,
      baseVaultState,
    );
    expect(probe.status).toBe("coming");
  });
});
