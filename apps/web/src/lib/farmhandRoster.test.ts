import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { getChainConfig } from "@/config/chains";
import { BYO_RELEASE_SIGNED, isSignedByoRelease, type ByoManifestReleaseShape } from "@/config/repo";
import type { ActivityItem, GrantView, VaultState } from "./chainReads";
import {
  BLUE_CHIP_AVAILABILITY,
  BYO_AVAILABILITY,
  byoAvailabilitySummary,
  byoChainAvailability,
  describeLiveVaultPanel,
  deriveChainPerformance,
  deriveFarmhandStatus,
  farmhandAvailabilityStatus,
  HOSTED_FARMHAND_AVAILABILITY,
  hostedAvailabilityForChain,
  latestJournalEntry,
  routeUnavailableNotice,
  STRATEGY_ROSTER,
  WEATHERVANE_STEPS,
} from "./farmhandRoster";
import { describeVaultOperators, farmUsd, vaultHasFunds } from "@/screens/FarmMapScreen";
import { vaultUsdSummary } from "@/screens/VaultScreen";

const OWNER = "0x53aa6424FBDc2AB89A00A39fbdBeDaCb6dcb92c9" as Address;
const VAULT = "0xc9Ba16C1BE988E2D541948dcc09f68B096872E25" as Address;
const ADAPTER = "0xcfe85927E3A426608A8a69B5e907aF6349E172Ee" as Address;
const TUSDC = "0x600d1F5c7116E9B9001FD8d633446f902C8bE5fb" as Address;
const TWBTC = "0x9a65DcB03d3E1FBf2d4608F35Fb126D8D98171E1" as Address;
const OPERATOR = "0x8959eCE1CC5B6B330598141D82258E96c45Fd05b" as Address;
const CUSTOM_OP = "0x000000000000000000000000000000000000beef" as Address;

const hedera = getChainConfig(296)!;
const baseSepolia = getChainConfig(84532)!;
const baseMainnet = getChainConfig(8453)!;

const NOW = 1_800_000_000n;

function makeGrant(patch: Partial<GrantView> = {}): GrantView {
  return {
    id: 1n,
    operator: OPERATOR,
    adapter: ADAPTER,
    tokenIn: TUSDC,
    tokenOut: TWBTC,
    maxAmountPerTrade: 100_000_000n,
    totalBudget: 500_000_000n,
    spent: 0n,
    expiry: NOW + 86_400n,
    revoked: false,
    maxExecutionsPerWindow: 4,
    windowSeconds: 21_600,
    windowStart: 0n,
    executionsInWindow: 0,
    remaining: 4n,
    windowResetsAt: 0n,
    ...patch,
  };
}

function makeState(patch: Partial<VaultState> = {}): VaultState {
  return {
    address: VAULT,
    owner: OWNER,
    nowSeconds: NOW,
    nextGrantId: 2n,
    omittedGrants: 0n,
    nativeBalance: 0n,
    adapters: [{ address: ADAPTER, enabled: true }],
    tokens: [
      {
        address: TUSDC,
        symbol: "tUSDC",
        decimals: 6,
        balance: 10_000_000n,
        usdValue: 10,
        config: { allowed: true, oracleCheckDisabled: false, maxSpreadBps: 100, maxStaleness: 90_000, feed: OWNER },
      },
      {
        address: TWBTC,
        symbol: "tWBTC",
        decimals: 8,
        balance: 9_587n,
        usdValue: 5.7522,
        config: { allowed: true, oracleCheckDisabled: false, maxSpreadBps: 100, maxStaleness: 90_000, feed: OWNER },
      },
    ],
    grants: [makeGrant()],
    ...patch,
  };
}

describe("farmhandRoster copy and pure status derivation", () => {
  it("contains zero parentheses or em dashes in roster and decision-step copy", () => {
    for (const s of STRATEGY_ROSTER) {
      expect(s.riskLine.length).toBeGreaterThan(20);
      const joined = `${s.name} ${s.badge} ${s.tagline} ${s.howItDecides} ${s.riskLine} ${s.markets} ${s.availability}`;
      expect(joined).not.toContain("(");
      expect(joined).not.toContain(")");
      expect(joined).not.toContain("—");
    }
    for (const step of WEATHERVANE_STEPS) {
      expect(`${step.title} ${step.body}`).not.toMatch(/[()—]/);
    }
  });

  it("reports unhired when no grants exist", () => {
    expect(deriveFarmhandStatus({ config: hedera, state: makeState({ grants: [] }) }).code).toBe("unhired");
  });

  it("reports stopped when all grants are revoked, Plan ended on <date> when expired, and parked when adapter is disabled", () => {
    const revoked = deriveFarmhandStatus({ config: hedera, state: makeState({ grants: [makeGrant({ revoked: true })] }) });
    expect(revoked.code).toBe("parked");
    expect(revoked.label).toBe("Stopped");
    expect(revoked.kind).toBe("danger");

    const expiredAt = 1_799_107_200n; // 2027-01-05T00:00:00Z
    const expired = deriveFarmhandStatus({
      config: hedera,
      state: makeState({ nowSeconds: expiredAt + 60n, grants: [makeGrant({ expiry: expiredAt, revoked: false })] }),
    });
    expect(expired.code).toBe("parked");
    expect(expired.label).toBe("Plan ended on Jan 5, 2027");
    expect(expired.label).not.toContain("Stopped");
    expect(expired.kind).toBe("warning");

    expect(deriveFarmhandStatus({ config: hedera, state: makeState({ adapters: [{ address: ADAPTER, enabled: false }] }) }).code).toBe("parked");
  });

  it("reports waiting-window when executions in current window are exhausted", () => {
    const res = deriveFarmhandStatus({
      config: hedera,
      state: makeState({ grants: [makeGrant({ remaining: 0n, windowResetsAt: NOW + 3600n })] }),
    });
    expect(res.code).toBe("waiting-window");
    expect(res.pose).toBe("resting");
  });

  it("reports can't trade here on chains with routeUnavailable and never mentions Hedera on Base", () => {
    // Base Sepolia trades through UniswapV3Adapter and Frog Farm's own pool at the Chainlink price now, so the
    // blocked-route path is exercised with an override.
    const blocked = { ...baseSepolia, routeUnavailable: "Test pool prices sit below the oracle floor." };
    const res = deriveFarmhandStatus({ config: blocked, state: makeState() });
    expect(res.code).toBe("blocked-price");
    expect(res.label).toBe("Can't trade here");
    expect(routeUnavailableNotice(blocked)).toContain("Base Sepolia");
    expect(routeUnavailableNotice(baseSepolia)).toBeUndefined();
    expect(routeUnavailableNotice(hedera)).toBeUndefined();
    expect(hostedAvailabilityForChain(blocked)).not.toContain("Hedera");
    // frogfarm-fleet@84532 is live, so Base Sepolia never says the runner is still to come.
    expect(hostedAvailabilityForChain(baseSepolia)).toBe(
      "Farmhands are live on Base Sepolia. Frog Farm checks each hired vault every 5 minutes.",
    );
    expect(hostedAvailabilityForChain(baseSepolia)).not.toContain("once the runner is live");
    expect(hostedAvailabilityForChain(hedera)).toBe(
      "Farmhands are live on Hedera testnet. Frog Farm checks each hired vault every 5 minutes.",
    );
    // A testnet without a live runner still says so.
    expect(hostedAvailabilityForChain({ ...baseSepolia, hostedRunnerLive: false })).toBe(
      "Permissions work on Base Sepolia. Farmhands start trading once Frog Farm runs them here.",
    );
  });

  it("reports watching when no swaps exist and working as soon as a hosted testnet swap executes", () => {
    const idle = deriveFarmhandStatus({ config: hedera, state: makeState() });
    expect(idle.code).toBe("resting");
    expect(idle.label).toBe("Watching");
    expect(idle.sentence).not.toMatch(/runner is live/i);
    expect(idle.pose).toBe("resting");

    const swap: ActivityItem = {
      kind: "Executed",
      blockNumber: 42n,
      logIndex: 0,
      transactionHash: null,
      args: { tokenIn: TUSDC, tokenOut: TWBTC, amountIn: 50_000_000n, amountOut: 100_173n },
    };
    const activeHosted = deriveFarmhandStatus({
      config: hedera,
      state: makeState(),
      activity: [swap],
    });
    expect(activeHosted.code).toBe("working");
    expect(activeHosted.label).toBe("Working");
    expect(activeHosted.pose).toBe("active");

    const trench = STRATEGY_ROSTER.find((s) => s.id === "trench-digger")!;
    expect(`${trench.tagline} ${trench.howItDecides} ${trench.riskLine}`.toLowerCase()).not.toContain("never sells");
  });

  it("honestly reports waiting to start on a testnet whose hosted runner is not live", () => {
    const res = deriveFarmhandStatus({ config: { ...hedera, hostedRunnerLive: false }, state: makeState() });
    expect(res.code).toBe("not-running");
    expect(res.label).toBe("Waiting to start");
    expect(res.pose).toBe("resting");
  });

  it("never says waiting to start where the hosted runner is live", () => {
    for (const config of [hedera, baseSepolia]) {
      const res = deriveFarmhandStatus({ config, state: makeState() });
      expect(config.hostedRunnerLive).toBe(true);
      expect(res.code).not.toBe("not-running");
      expect(res.sentence).not.toContain("once the runner is live");
    }
  });

  it("reports working only when a non-hosted operator has executed real swaps", () => {
    const swap: ActivityItem = {
      kind: "Executed",
      blockNumber: 42n,
      logIndex: 0,
      transactionHash: null,
      args: { tokenIn: TUSDC, tokenOut: TWBTC, amountIn: 5_000_000n, amountOut: 9_587n },
    };
    const res = deriveFarmhandStatus({
      config: baseMainnet,
      state: makeState({ grants: [makeGrant({ operator: CUSTOM_OP })] }),
      activity: [swap],
    });
    expect(res.code).toBe("working");
    expect(res.pose).toBe("active");
  });

  it("calculates real chain performance vs holding from Executed events", () => {
    expect(deriveChainPerformance({ config: hedera, state: makeState(), activity: [] }).headline).toBe("No trades yet");
    const swap: ActivityItem = {
      kind: "Executed",
      blockNumber: 42n,
      logIndex: 0,
      transactionHash: null,
      args: { tokenIn: TUSDC, tokenOut: TWBTC, amountIn: 5_000_000n, amountOut: 9_587n },
    };
    // 5 tUSDC ($5.00) -> 0.00009587 tWBTC @ $60,000 = $5.7522 (+$0.75 vs holding)
    const perf = deriveChainPerformance({ config: hedera, state: makeState(), activity: [swap] });
    expect(perf.tradeCount).toBe(1);
    expect(perf.headline).toBe("+$0.75 vs holding");
    expect(perf.deltaUsd).toBeGreaterThan(0.74);

    // Still computes vs holding when the spent token's balance is 0n using Chainlink unitUsd directly
    const fullySpent = makeState({
      tokens: [
        {
          address: TUSDC,
          symbol: "tUSDC",
          decimals: 6,
          balance: 0n,
          usdValue: 0,
          unitUsd: 1,
          config: { allowed: true, oracleCheckDisabled: false, maxSpreadBps: 100, maxStaleness: 90_000, feed: OWNER },
        },
        {
          address: TWBTC,
          symbol: "tWBTC",
          decimals: 8,
          balance: 9_587n,
          usdValue: 5.7522,
          unitUsd: 60_000,
          config: { allowed: true, oracleCheckDisabled: false, maxSpreadBps: 100, maxStaleness: 90_000, feed: OWNER },
        },
      ],
    });
    const perfZeroBal = deriveChainPerformance({ config: hedera, state: fullySpent, activity: [swap] });
    expect(perfZeroBal.headline).toBe("+$0.75 vs holding");
  });

  it("returns an honest empty activity summary when no events exist", () => {
    expect(latestJournalEntry({ config: hedera, state: makeState(), activity: [] }).title).toBe("No activity entries yet");
  });

  it("uses single-source availability copy and per-Farmhand status labels", () => {
    const byId = new Map(STRATEGY_ROSTER.map((p) => [p.id, p]));
    expect(byId.get("weathervane")?.availability).toBe(HOSTED_FARMHAND_AVAILABILITY);
    expect(byId.get("trench-digger")?.availability).toBe(HOSTED_FARMHAND_AVAILABILITY);
    expect(HOSTED_FARMHAND_AVAILABILITY).toContain("Hedera testnet and Base Sepolia");
    expect(HOSTED_FARMHAND_AVAILABILITY).toContain("every 5 minutes");
    expect(HOSTED_FARMHAND_AVAILABILITY).not.toContain("once the runner is live");
    expect(byId.get("blue-chip")?.availability).toBe(BLUE_CHIP_AVAILABILITY);
    expect(byId.get("custom")?.availability).toBe(BYO_AVAILABILITY);

    // Real served manifest.json is signed (exact lowercase per SKILL.md §6.6) with a pinned build commit.
    const realManifest = JSON.parse(
      readFileSync(path.resolve(__dirname, "../../public/agents/v1/manifest.json"), "utf8"),
    ) as ByoManifestReleaseShape;
    expect(realManifest.signatureStatus).toBe("signed");
    expect(isSignedByoRelease(realManifest)).toBe(true);
    expect(BYO_RELEASE_SIGNED).toBe(true);
    expect(isSignedByoRelease()).toBe(true);
    // Rejects uppercase "SIGNED", missing commit, or "UNSIGNED" manifests so unsigned builds stay on practice copy.
    expect(isSignedByoRelease({ signatureStatus: "SIGNED", binary: { source: { commit: "abc1234" } } })).toBe(false);
    expect(isSignedByoRelease({ signatureStatus: "signed", binary: { source: { commit: null } } })).toBe(false);
    expect(isSignedByoRelease({ signatureStatus: "UNSIGNED", binary: { source: { commit: "abc1234" } } })).toBe(false);
    expect(isSignedByoRelease({ signatureStatus: "UNSIGNED", binary: { source: { commit: null } } })).toBe(false);

    expect(BYO_AVAILABILITY).toBe(
      "Live on Hedera testnet and Base Sepolia. Your agent trades only inside the limits you sign.",
    );
    expect(byoAvailabilitySummary(false)).toBe(
      "Pairing and practice live on Hedera testnet and Base Sepolia. Live trading opens with the signed release.",
    );

    const byoStatus = farmhandAvailabilityStatus(byId.get("custom")!, "available", "Hedera testnet", 296);
    expect(byoStatus.stageLabel).toBe("Pair on Hedera testnet");
    expect(byoStatus.shortLabel).toBe("Ready on Hedera testnet");
    expect(byoStatus.ctaLabel).toBe("Connect your agent");
    expect(byoStatus.badgeLabel).toBe("Your own agent");
    expect(byoStatus.hireable).toBe(false);

    // Base Sepolia is live with the signed release; mainnets remain Not deployed yet.
    const byoBaseSepolia = farmhandAvailabilityStatus(byId.get("custom")!, "available", "Base Sepolia", 84532);
    expect(byoBaseSepolia.stageLabel).toBe("Pair on Base Sepolia");
    expect(byoBaseSepolia.ctaLabel).toBe("Connect your agent");
    expect(byoBaseSepolia.badgeLabel).toBe("Your own agent");

    const byoMainnet = farmhandAvailabilityStatus(byId.get("custom")!, "available", "Base", 8453);
    expect(byoMainnet.stageLabel).toBe("Not deployed yet");
    expect(byoMainnet.shortLabel).toBe("Not deployed yet");
    expect(byoMainnet.badgeLabel).toBe("Not deployed yet");

    expect(byoChainAvailability(296, "Hedera testnet")).toMatchObject({
      status: "live",
      canPair: true,
      liveTrading: true,
      badgeLabel: "Live on Hedera testnet",
      detail: "Pairing, trading and signed reports are live on Hedera testnet.",
    });
    expect(byoChainAvailability(84532, "Base Sepolia")).toMatchObject({
      status: "live",
      canPair: true,
      liveTrading: true,
      badgeLabel: "Live on Base Sepolia",
      detail: "Pairing, trading and signed reports are live on Base Sepolia.",
    });
    // An unsigned manifest yields honest practice-only copy.
    expect(byoChainAvailability(84532, "Base Sepolia", false)).toMatchObject({
      status: "live",
      canPair: true,
      liveTrading: false,
      badgeLabel: "Practice on Base Sepolia",
      detail: "Pairing and practice live on Base Sepolia. Live trading opens with the signed release.",
    });
    expect(byoChainAvailability(8453, "Base")).toMatchObject({
      status: "not-deployed",
      canPair: false,
      liveTrading: false,
      badgeLabel: "Not deployed yet",
    });
    expect(byoChainAvailability(295, "Hedera Mainnet")).toMatchObject({
      status: "not-deployed",
      canPair: false,
      liveTrading: false,
      badgeLabel: "Not deployed yet",
    });

    // Weathervane's decision model is optional and off by default. It only vetoes buys and never blocks a sell.
    expect(WEATHERVANE_STEPS[2].title).toBe("Optional decision model");
    expect(WEATHERVANE_STEPS[2].body).toBe(
      "A decision model can veto a buy. Off by default. It never starts a trade or blocks a sell.",
    );
    // No overclaims: there is no signal score, and only test Bitcoin is live today.
    const stepsText = WEATHERVANE_STEPS.map((step) => `${step.title} ${step.body}`).join(" ");
    expect(stepsText).not.toMatch(/signal score|double-check|ETH|stocks/i);
    expect(byId.get("weathervane")!.markets).toBe("Today: test Bitcoin on Hedera testnet and Base Sepolia.");

    const blueChipStatus = farmhandAvailabilityStatus(byId.get("blue-chip")!, "unavailable", "Hedera testnet");
    expect(blueChipStatus.stageLabel).toBe(BLUE_CHIP_AVAILABILITY);
    expect(blueChipStatus.shortLabel).toBe("Not built yet");
    expect(blueChipStatus.hireable).toBe(false);

    const wvReady = farmhandAvailabilityStatus(byId.get("weathervane")!, "available", "Hedera testnet");
    expect(wvReady.stageLabel).toBe("Live on Hedera testnet");
    expect(wvReady.hireable).toBe(true);

    const wvUndeployed = farmhandAvailabilityStatus(byId.get("weathervane")!, "not-deployed", "Base");
    expect(wvUndeployed.stageLabel).toBe("Not deployed on Base");
    expect(wvUndeployed.hireable).toBe(false);
  });

  it("shows honest loading, error, and no-vault states in the Farmhands live vault panel", () => {
    expect(
      describeLiveVaultPanel({
        config: hedera,
        vault: undefined,
        statePending: false,
        activityPending: false,
      }),
    ).toEqual({ kind: "no-vault" });

    expect(
      describeLiveVaultPanel({
        config: hedera,
        vault: VAULT,
        statePending: true,
        activityPending: true,
      }),
    ).toEqual({ kind: "loading" });

    expect(
      describeLiveVaultPanel({
        config: hedera,
        vault: VAULT,
        statePending: false,
        stateError: "RPC timeout",
        activityPending: false,
      }),
    ).toEqual({ kind: "error", message: "RPC timeout" });

    // Vault state loaded, activity still loading: never claims "No trades yet" or "No activity entries yet"
    const activityLoading = describeLiveVaultPanel({
      config: baseMainnet,
      vault: VAULT,
      state: makeState({ grants: [makeGrant({ operator: CUSTOM_OP })] }),
      statePending: false,
      activity: undefined,
      activityPending: true,
    });
    expect(activityLoading.kind).toBe("ready");
    if (activityLoading.kind === "ready") {
      expect(activityLoading.latestActivity.title).toBe("Loading activity…");
      expect(activityLoading.perf.headline).toBe("Loading trade history…");
      expect(activityLoading.liveStatus.label).toBe("Active permissions");
    }

    // Vault state loaded, activity failed: reports activity error honestly
    const activityErr = describeLiveVaultPanel({
      config: baseMainnet,
      vault: VAULT,
      state: makeState({ grants: [makeGrant({ operator: CUSTOM_OP })] }),
      statePending: false,
      activity: undefined,
      activityPending: false,
      activityError: "Log scan failed",
    });
    expect(activityErr.kind).toBe("ready");
    if (activityErr.kind === "ready") {
      expect(activityErr.latestActivity.title).toBe("Could not read activity");
      expect(activityErr.latestActivity.error).toBe(true);
      expect(activityErr.perf.headline).toBe("Activity unavailable");
    }
  });

  it("distinguishes hosted operators from custom operators in vault summaries", () => {
    const hosted = describeVaultOperators(hedera, [OPERATOR]);
    expect(hosted.isHosted).toBe(true);
    expect(hosted.label).toBe("Hosted Farmhand");
    expect(hosted.detail).toContain("Running");
    expect(hosted.detail).not.toContain("Not running yet");
    const notLive = describeVaultOperators({ ...hedera, hostedRunnerLive: false }, [OPERATOR]);
    expect(notLive.detail).toContain("Not running yet");

    const baseHosted = describeVaultOperators(baseSepolia, [OPERATOR]);
    expect(baseHosted.isHosted).toBe(true);
    expect(baseHosted.detail).toContain("Running");
    expect(baseHosted.detail).not.toContain("Not running yet");
    const baseBlocked = describeVaultOperators({ ...baseSepolia, routeUnavailable: "Test pool prices are off." }, [OPERATOR]);
    expect(baseBlocked.detail).toContain("Can't trade on Base Sepolia");

    const custom = describeVaultOperators(hedera, [CUSTOM_OP]);
    expect(custom.isHosted).toBe(false);
    expect(custom.label).toBe("Your own agent");
    expect(custom.detail).not.toContain("Not running yet");

    const multiCustom = describeVaultOperators(hedera, [CUSTOM_OP, OWNER]);
    expect(multiCustom.isHosted).toBe(false);
    expect(multiCustom.label).toBe("Your own agents");

    const mixed = describeVaultOperators(hedera, [OPERATOR, CUSTOM_OP]);
    expect(mixed.isHosted).toBe(true);
    expect(mixed.label).toContain("your own agent");
  });

  it("treats native-only vaults as funded and non-empty in FarmMapScreen and VaultScreen summaries", () => {
    const nativeOnly = makeState({
      nativeBalance: 5_000_000_000_000_000_000n,
      tokens: [
        {
          address: TUSDC,
          symbol: "tUSDC",
          decimals: 6,
          balance: 0n,
          usdValue: 0,
          unitUsd: 1,
          config: { allowed: true, oracleCheckDisabled: false, maxSpreadBps: 100, maxStaleness: 90_000, feed: OWNER },
        },
      ],
    });
    expect(vaultHasFunds(nativeOnly)).toBe(true);
    expect(farmUsd(nativeOnly)).toMatchObject({ empty: false, partial: true });
    expect(vaultUsdSummary(nativeOnly)).toMatchObject({ empty: false, partial: true });

    const trulyEmpty = makeState({
      nativeBalance: 0n,
      tokens: [
        {
          address: TUSDC,
          symbol: "tUSDC",
          decimals: 6,
          balance: 0n,
          usdValue: 0,
          unitUsd: 1,
          config: { allowed: true, oracleCheckDisabled: false, maxSpreadBps: 100, maxStaleness: 90_000, feed: OWNER },
        },
      ],
    });
    expect(vaultHasFunds(trulyEmpty)).toBe(false);
    expect(farmUsd(trulyEmpty)).toMatchObject({ empty: true, partial: false });
    expect(vaultUsdSummary(trulyEmpty)).toMatchObject({ empty: true, partial: false });
  });
});
