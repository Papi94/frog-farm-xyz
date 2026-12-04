import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { getChainConfig } from "@/config/chains";
import type { ActivityItem, GrantView, VaultState } from "./chainReads";
import {
  deriveChainPerformance,
  deriveFarmhandStatus,
  latestJournalEntry,
  STRATEGY_ROSTER,
  WEATHERVANE_STEPS,
} from "./farmhandRoster";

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

  it("reports parked when all grants are revoked or adapter is disabled", () => {
    expect(deriveFarmhandStatus({ config: hedera, state: makeState({ grants: [makeGrant({ revoked: true })] }) }).code).toBe("parked");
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

  it("reports blocked-price on chains with routeUnavailable", () => {
    const res = deriveFarmhandStatus({ config: baseSepolia, state: makeState() });
    expect(res.code).toBe("blocked-price");
  });

  it("honestly reports not-running on testnet for the hosted operator", () => {
    const res = deriveFarmhandStatus({ config: hedera, state: makeState() });
    expect(res.code).toBe("not-running");
    expect(res.label).toBe("Not working yet");
    expect(res.pose).toBe("resting");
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
  });

  it("returns an honest empty activity summary when no events exist", () => {
    expect(latestJournalEntry({ config: hedera, state: makeState(), activity: [] }).title).toBe("No activity entries yet");
  });
});
