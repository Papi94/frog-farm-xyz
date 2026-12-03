/**
 * Demo farm for NEXT_PUBLIC_DEMO_MODE=true: the staged prototype's sample fields (Clover Field, Oat Meadow, Reed
 * Patch, South Acre) mapped onto the real data shapes, with the configured Base tokens (USDC and NVDAc) instead of
 * the prototype's USDC/WETH. Every identity below is an obviously fake `0xde30…` address. Nothing here is read from or
 * sent to a chain, and the UI labels all of it as demo data.
 */
import { getAddress, type Address, type Hex } from "viem";
import type { ActivityItem, GrantView, ScanResult, TokenView, VaultState } from "@/lib/chainReads";

const demoAddress = (tag: string): Address => getAddress(`0xde30${tag.padStart(36, "0")}`);
const demoHash = (n: number): Hex => `0xde30${n.toString(16).padStart(60, "0")}`;

export const DEMO_NOW = 1_796_381_400n; // 2026-12-04T10:50:00Z
export const DEMO_OWNER = demoAddress("0ae7");
export const DEMO_OPERATOR = demoAddress("0be7a70e01");
export const DEMO_V3_ADAPTER = demoAddress("ada97e7303");
export const DEMO_FACTORY = demoAddress("fac7");

const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NVDAC: Address = "0xb20000000000000000000078ee7ce2fE4908108C";
const USDC_FEED: Address = "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B";
const NVDA_FEED: Address = "0x04689a41629776563E6822F76f2e57D148d28513";
const NVDA_PRICE = 182.42; // illustrative only

const LATER = 1_798_761_540n; // 2026-12-31T23:59:00Z
const EXPIRED = 1_796_255_940n; // 2026-12-02T23:59:00Z
const BUY_ROUTE = "0x4a29a25ebc74f875f8856c43ab1f7cf6f022c7fea822b95e11a632e373ff3817" as const;
const SELL_ROUTE = "0x635a84f3e80d343336b637f6d2192d9e4b25696039edbfe1744692f40cd6ae61" as const;

export interface DemoField {
  key: "clover" | "oat" | "reed" | "south";
  name: string;
  address: Address;
}

export const DEMO_FIELDS: DemoField[] = [
  { key: "clover", name: "Clover Field", address: demoAddress("c10fe7") },
  { key: "oat", name: "Oat Meadow", address: demoAddress("0a7") },
  { key: "reed", name: "Reed Patch", address: demoAddress("5eed") },
  { key: "south", name: "South Acre", address: demoAddress("50a7c") },
];

/** The two Stock Trader grants (buy and sell) with per-field spend, revocation, expiry, and rate-limit state. */
function grants(key: DemoField["key"]): GrantView[] {
  const revoked = key === "reed";
  const expiry = key === "south" ? EXPIRED : LATER;
  const oat = key === "oat";
  const common = { operator: DEMO_OPERATOR, adapter: DEMO_V3_ADAPTER, expiry, revoked, maxExecutionsPerWindow: 4, windowSeconds: 21_600 };
  const resets = 1_796_395_320n;
  const oatWindow = { windowStart: resets - 21_600n, executionsInWindow: 4, remaining: 0n, windowResetsAt: resets };
  const clover = key === "clover";
  return [
    {
      id: 2n,
      ...common,
      tokenIn: NVDAC,
      tokenOut: USDC,
      maxAmountPerTrade: 150_000_000n,
      totalBudget: 600_000_000n,
      spent: clover ? 150_000_000n : 0n,
      windowStart: 0n,
      executionsInWindow: 0,
      remaining: 4n,
      windowResetsAt: 0n,
      ...(oat ? { ...oatWindow, spent: 400_000_000n } : {}),
    },
    {
      id: 1n,
      ...common,
      tokenIn: USDC,
      tokenOut: NVDAC,
      maxAmountPerTrade: 250_000_000n,
      totalBudget: 1_000_000_000n,
      spent: clover ? 250_000_000n : key === "reed" ? 125_000_000n : 0n,
      // Clover Field executed once in the window that opened at 08:42 UTC; it resets at 14:42 UTC.
      windowStart: clover ? 1_796_373_720n : 0n,
      executionsInWindow: clover ? 1 : 0,
      remaining: clover ? 3n : 4n,
      windowResetsAt: clover ? resets : 0n,
      ...(oat ? { ...oatWindow, spent: 400_000_000n } : {}),
    },
  ];
}

const BALANCES: Record<DemoField["key"], [bigint, bigint]> = {
  clover: [12_000_000_000n, 3_450_000_000n],
  oat: [0n, 3_520_000_000n],
  reed: [5_000_000_000n, 0n],
  south: [0n, 1_760_000_000n],
};

function tokens(key: DemoField["key"]): TokenView[] {
  const [usdc, nvda] = BALANCES[key];
  const cfg = (feed: Address) => ({ allowed: true, oracleCheckDisabled: false, feed, maxSpreadBps: 100, maxStaleness: 90_000 });
  return [
    { address: USDC, symbol: "USDC", decimals: 6, balance: usdc, config: cfg(USDC_FEED), usdValue: Number(usdc) / 1e6, priceUpdatedAt: DEMO_NOW - 600n },
    {
      address: NVDAC,
      symbol: "NVDAc",
      decimals: 8,
      balance: nvda,
      config: cfg(NVDA_FEED),
      usdValue: Math.round((Number(nvda) / 1e8) * NVDA_PRICE * 100) / 100,
      priceUpdatedAt: DEMO_NOW - 1_800n,
    },
  ];
}

export function demoVaultState(vault: Address): VaultState | undefined {
  const field = DEMO_FIELDS.find((f) => f.address.toLowerCase() === vault.toLowerCase());
  if (!field) return undefined;
  return {
    address: field.address,
    owner: DEMO_OWNER,
    nextGrantId: 3n,
    grants: grants(field.key),
    omittedGrants: 0n,
    tokens: tokens(field.key),
    adapters: [{ address: DEMO_V3_ADAPTER, enabled: true }],
    nowSeconds: DEMO_NOW,
  };
}

export function demoOwnedVaults(): ScanResult<{ vault: Address; blockNumber: bigint | null }> {
  return { items: DEMO_FIELDS.map((f, i) => ({ vault: f.address, blockNumber: 39_000_000n + BigInt(i) })), fromBlock: 38_900_000n, toBlock: 39_121_000n };
}

export function demoFieldName(vault: Address): string | undefined {
  return DEMO_FIELDS.find((f) => f.address.toLowerCase() === vault.toLowerCase())?.name;
}

let logIndex = 0;
function item(kind: ActivityItem["kind"], block: bigint, args: Record<string, unknown>): ActivityItem {
  logIndex += 1;
  return { kind, args, blockNumber: block, logIndex: logIndex % 7, transactionHash: demoHash(Number(block % 100_000n) * 10 + (logIndex % 7)) };
}

/** On-chain events for a demo field, newest first. */
export function demoActivity(vault: Address): ScanResult<ActivityItem> {
  const field = DEMO_FIELDS.find((f) => f.address.toLowerCase() === vault.toLowerCase());
  const items: ActivityItem[] = [];
  if (field) {
    const setup = 39_001_000n;
    if (field.key === "clover") {
      items.push(
        item("Executed", 39_120_480n, {
          grantId: 1n,
          operator: DEMO_OPERATOR,
          tokenIn: USDC,
          tokenOut: NVDAC,
          amountIn: 250_000_000n,
          amountOut: 136_390_000n,
          minAmountOut: 135_020_000n,
          routeHash: BUY_ROUTE,
        }),
        item("Executed", 39_080_200n, {
          grantId: 2n,
          operator: DEMO_OPERATOR,
          tokenIn: NVDAC,
          tokenOut: USDC,
          amountIn: 150_000_000n,
          amountOut: 272_910_000n,
          minAmountOut: 270_100_000n,
          routeHash: SELL_ROUTE,
        }),
        item("OwnerCallExecuted", 39_044_000n, {
          target: USDC,
          value: 0n,
          selector: "0x70a08231",
        }),
      );
    }
    if (field.key === "reed") {
      items.push(
        item("GrantRevoked", 39_098_000n, { grantId: 2n }),
        item("GrantRevoked", 39_098_000n, { grantId: 1n }),
        item("Executed", 39_090_000n, {
          grantId: 1n,
          operator: DEMO_OPERATOR,
          tokenIn: USDC,
          tokenOut: NVDAC,
          amountIn: 125_000_000n,
          amountOut: 68_180_000n,
          minAmountOut: 67_500_000n,
          routeHash: BUY_ROUTE,
        }),
      );
    }
    items.push(
      item("GrantRateLimitSet", setup, { grantId: 2n, maxExecutionsPerWindow: 4, windowSeconds: 21_600 }),
      item("GrantCreated", setup, {
        grantId: 2n,
        operator: DEMO_OPERATOR,
        adapter: DEMO_V3_ADAPTER,
        tokenIn: NVDAC,
        tokenOut: USDC,
        maxAmountPerTrade: 150_000_000n,
        totalBudget: 600_000_000n,
        expiry: field.key === "south" ? EXPIRED : LATER,
        routeHashes: [SELL_ROUTE],
      }),
      item("GrantRateLimitSet", setup, { grantId: 1n, maxExecutionsPerWindow: 4, windowSeconds: 21_600 }),
      item("GrantCreated", setup, {
        grantId: 1n,
        operator: DEMO_OPERATOR,
        adapter: DEMO_V3_ADAPTER,
        tokenIn: USDC,
        tokenOut: NVDAC,
        maxAmountPerTrade: 250_000_000n,
        totalBudget: 1_000_000_000n,
        expiry: field.key === "south" ? EXPIRED : LATER,
        routeHashes: [BUY_ROUTE],
      }),
      item("TokenSet", setup, { token: NVDAC, allowed: true, oracleCheckDisabled: false, feed: NVDA_FEED, maxSpreadBps: 100, maxStaleness: 90_000 }),
      item("TokenSet", setup, { token: USDC, allowed: true, oracleCheckDisabled: false, feed: USDC_FEED, maxSpreadBps: 100, maxStaleness: 90_000 }),
      item("AdapterSet", setup, { adapter: DEMO_V3_ADAPTER, enabled: true }),
    );
  }
  return { items, fromBlock: 38_900_000n, toBlock: 39_121_000n };
}
